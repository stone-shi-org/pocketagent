use crate::buffer::RingBuffer;
use crate::log::{safe_exe_name, Logger};
use crate::protocol::{
    parse_signal, signal_name, EventPayload, OutputStream, ProcessSummary, ServerFrame, SpawnMode,
};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde_json::json;
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const READ_CHUNK_SIZE: usize = 16 * 1024;
const PIPE_DRAIN_WAIT: Duration = Duration::from_millis(500);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug)]
pub struct ManagerError {
    pub code: &'static str,
    pub message: String,
}

impl ManagerError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

struct ActiveSubscriber {
    attach_id: u64,
    tx: mpsc::Sender<ServerFrame>,
}

struct ProcessState {
    buffer: RingBuffer,
    subscriber: Option<ActiveSubscriber>,
    exited: bool,
    exit_code: Option<i32>,
    signal: Option<String>,
    exited_at: Option<Instant>,
    exited_at_ms: Option<u64>,
}

struct ManagedProcess {
    id: String,
    label: Option<String>,
    pid: u32,
    started_at_ms: u64,
    stdin: Mutex<Option<ChildStdin>>,
    state: Mutex<ProcessState>,
}

pub struct SpawnOutcome {
    pub id: String,
    pub pid: u32,
    pub label: Option<String>,
    pub seq: u64,
}

pub struct ProcessManager {
    processes: Mutex<HashMap<String, Arc<ManagedProcess>>>,
    next_proc_seq: AtomicU64,
    next_attach_id: AtomicU64,
    run_nonce: u64,
    buffer_bytes: usize,
    exit_retention: Duration,
    max_processes: usize,
    logger: Logger,
}

impl ProcessManager {
    pub fn new(
        buffer_bytes: usize,
        exit_retention: Duration,
        max_processes: usize,
        logger: Logger,
    ) -> Self {
        Self {
            processes: Mutex::new(HashMap::new()),
            next_proc_seq: AtomicU64::new(1),
            next_attach_id: AtomicU64::new(1),
            run_nonce: now_ms() ^ (std::process::id() as u64),
            buffer_bytes,
            exit_retention,
            max_processes,
            logger,
        }
    }

    pub fn buffer_bytes(&self) -> usize {
        self.buffer_bytes
    }

    pub fn exit_retention_secs(&self) -> u64 {
        self.exit_retention.as_secs()
    }

    pub fn max_processes(&self) -> usize {
        self.max_processes
    }

    pub fn live_process_count(&self) -> usize {
        self.prune_expired();
        let map = self.processes.lock().unwrap();
        map.values()
            .filter(|p| !p.state.lock().unwrap().exited)
            .count()
    }

    pub fn prune_expired(&self) {
        let now = Instant::now();
        let mut map = self.processes.lock().unwrap();
        let retention = self.exit_retention;
        let mut removed_ids = Vec::new();
        map.retain(|id, proc| {
            let state = proc.state.lock().unwrap();
            if let Some(exited_at) = state.exited_at {
                if now.duration_since(exited_at) >= retention {
                    removed_ids.push(id.clone());
                    return false;
                }
            }
            true
        });
        for id in removed_ids {
            self.logger.debug("exit_retention_pruned", json!({ "id": id }));
        }
    }

    pub fn spawn(
        self: &Arc<Self>,
        argv: Vec<String>,
        env: Option<HashMap<String, String>>,
        cwd: String,
        mode: SpawnMode,
        label: Option<String>,
    ) -> Result<SpawnOutcome, ManagerError> {
        if mode != SpawnMode::Pipe {
            return Err(ManagerError::new(
                "unsupported_mode",
                "pty mode is reserved for phase 5; only pipe mode is supported",
            ));
        }
        if argv.is_empty() || argv[0].trim().is_empty() {
            return Err(ManagerError::new(
                "invalid_request",
                "argv must contain at least an executable",
            ));
        }

        self.prune_expired();

        {
            let map = self.processes.lock().unwrap();
            let live_count = map
                .values()
                .filter(|p| !p.state.lock().unwrap().exited)
                .count();
            if live_count >= self.max_processes {
                return Err(ManagerError::new(
                    "limit_reached",
                    format!(
                        "maximum live process count ({}) reached",
                        self.max_processes
                    ),
                ));
            }
        }

        let mut cmd = Command::new(&argv[0]);
        cmd.args(&argv[1..])
            .current_dir(&cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if let Some(env_map) = env {
            cmd.env_clear();
            cmd.envs(env_map);
        }

        // Put every child in its own process group so `signal` can signal
        // the entire process tree via `kill(-pgid, sig)` without affecting
        // the holder itself.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setpgid(0, 0) != 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }

        let mut child = cmd.spawn().map_err(|err| {
            ManagerError::new("spawn_failed", format!("failed to spawn process: {err}"))
        })?;

        let pid = child.id();
        let child_stdin = child.stdin.take();
        let child_stdout = child.stdout.take();
        let child_stderr = child.stderr.take();

        let seq_num = self.next_proc_seq.fetch_add(1, Ordering::Relaxed);
        let id = format!("hproc-{:x}-{seq_num}", self.run_nonce);
        let started_at_ms = now_ms();

        let managed = Arc::new(ManagedProcess {
            id: id.clone(),
            label: label.clone(),
            pid,
            started_at_ms,
            stdin: Mutex::new(child_stdin),
            state: Mutex::new(ProcessState {
                buffer: RingBuffer::new(self.buffer_bytes),
                subscriber: None,
                exited: false,
                exit_code: None,
                signal: None,
                exited_at: None,
                exited_at_ms: None,
            }),
        });

        {
            let mut map = self.processes.lock().unwrap();
            map.insert(id.clone(), Arc::clone(&managed));
            // Bound total retained exited processes so memory remains bounded
            // even under rapid short-lived process churn.
            let max_retained = self.max_processes.saturating_mul(4).max(64);
            if map.len() > max_retained {
                let mut exited_entries: Vec<(String, Instant)> = map
                    .iter()
                    .filter_map(|(k, p)| {
                        p.state
                            .lock()
                            .unwrap()
                            .exited_at
                            .map(|t| (k.clone(), t))
                    })
                    .collect();
                exited_entries.sort_by_key(|(_, t)| *t);
                let to_evict = map.len().saturating_sub(max_retained);
                for (evict_id, _) in exited_entries.into_iter().take(to_evict) {
                    map.remove(&evict_id);
                }
            }
        }

        // Lifecycle-only log: executable basename only, never argv[1..] or env.
        self.logger.info(
            "process_spawn",
            json!({
                "id": id,
                "pid": pid,
                "pgid": pid,
                "exe": safe_exe_name(&argv[0]),
                "label": label,
            }),
        );

        let (stdout_done_tx, stdout_done_rx) = mpsc::channel::<()>();
        if let Some(stdout) = child_stdout {
            let proc_ref = Arc::clone(&managed);
            thread::spawn(move || {
                pump_stream(proc_ref, OutputStream::Stdout, stdout);
                let _ = stdout_done_tx.send(());
            });
        } else {
            let _ = stdout_done_tx.send(());
        }

        let (stderr_done_tx, stderr_done_rx) = mpsc::channel::<()>();
        if let Some(stderr) = child_stderr {
            let proc_ref = Arc::clone(&managed);
            thread::spawn(move || {
                pump_stream(proc_ref, OutputStream::Stderr, stderr);
                let _ = stderr_done_tx.send(());
            });
        } else {
            let _ = stderr_done_tx.send(());
        }

        let proc_ref = Arc::clone(&managed);
        let logger = self.logger.clone();
        thread::spawn(move || {
            let status = child.wait();
            // Wait briefly for stdout/stderr pipes to flush to EOF so every
            // buffered byte is delivered before the `exit` event.
            let _ = stdout_done_rx.recv_timeout(PIPE_DRAIN_WAIT);
            let _ = stderr_done_rx.recv_timeout(PIPE_DRAIN_WAIT);

            // Drop stdin handle once the process has exited.
            if let Ok(mut guard) = proc_ref.stdin.lock() {
                *guard = None;
            }

            let (exit_code, signal) = match status {
                Ok(st) => (st.code(), st.signal().map(signal_name)),
                Err(_) => (None, None),
            };

            let exit_ts = now_ms();
            {
                let mut state = proc_ref.state.lock().unwrap();
                state.exited = true;
                state.exit_code = exit_code;
                state.signal = signal.clone();
                state.exited_at = Some(Instant::now());
                state.exited_at_ms = Some(exit_ts);
                if let Some(sub) = &state.subscriber {
                    let _ = sub.tx.send(ServerFrame::Event {
                        payload: EventPayload::Exit {
                            id: proc_ref.id.clone(),
                            exit_code,
                            signal: signal.clone(),
                        },
                    });
                }
            }

            logger.info(
                "process_exit",
                json!({
                    "id": proc_ref.id,
                    "pid": proc_ref.pid,
                    "exitCode": exit_code,
                    "signal": signal,
                }),
            );
        });

        Ok(SpawnOutcome {
            id,
            pid,
            label,
            seq: 0,
        })
    }

    /// Attach a connection's outbound writer channel to a process.
    ///
    /// Atomically supersedes any prior attachment (newest attach wins),
    /// sends the attach response, replays all retained output strictly after
    /// `from_seq`, sends `replay_end`, and (if already exited) sends `exit`.
    pub fn attach(
        &self,
        id: &str,
        from_seq: u64,
        req_id: Option<serde_json::Value>,
        conn_tx: mpsc::Sender<ServerFrame>,
    ) -> Result<u64, ManagerError> {
        self.prune_expired();
        let proc = {
            let map = self.processes.lock().unwrap();
            map.get(id).cloned()
        }
        .ok_or_else(|| ManagerError::new("not_found", format!("unknown process id: {id}")))?;

        let attach_id = self.next_attach_id.fetch_add(1, Ordering::Relaxed);
        let (replayed_count, truncated);

        {
            let mut state = proc.state.lock().unwrap();
            if let Some(prev) = state.subscriber.take() {
                let _ = prev.tx.send(ServerFrame::Event {
                    payload: EventPayload::Detached {
                        id: proc.id.clone(),
                        reason: "superseded".to_string(),
                    },
                });
                self.logger.info(
                    "process_detach",
                    json!({
                        "id": proc.id,
                        "pid": proc.pid,
                        "attachId": prev.attach_id,
                        "reason": "superseded",
                    }),
                );
            }

            let snapshot = state.buffer.replay_after(from_seq);
            replayed_count = snapshot.chunks.len();
            truncated = snapshot.truncated;

            state.subscriber = Some(ActiveSubscriber {
                attach_id,
                tx: conn_tx.clone(),
            });

            let _ = conn_tx.send(ServerFrame::ok(
                req_id,
                json!({
                    "id": proc.id,
                    "pid": proc.pid,
                    "label": proc.label,
                    "fromSeq": snapshot.from_seq,
                    "toSeq": snapshot.to_seq,
                    "firstRetainedSeq": snapshot.first_retained_seq,
                    "truncated": snapshot.truncated,
                    "droppedChunks": snapshot.dropped_chunks,
                    "droppedBytes": snapshot.dropped_bytes,
                    "exited": state.exited,
                    "exitCode": state.exit_code,
                    "signal": state.signal,
                }),
            ));

            for chunk in snapshot.chunks {
                let _ = conn_tx.send(ServerFrame::Event {
                    payload: EventPayload::Output {
                        id: proc.id.clone(),
                        stream: chunk.stream,
                        seq: chunk.seq,
                        data: BASE64.encode(&chunk.data),
                        replay: true,
                    },
                });
            }

            let _ = conn_tx.send(ServerFrame::Event {
                payload: EventPayload::ReplayEnd {
                    id: proc.id.clone(),
                    seq: snapshot.to_seq,
                    first_retained_seq: snapshot.first_retained_seq,
                    truncated: snapshot.truncated,
                    dropped_chunks: snapshot.dropped_chunks,
                    dropped_bytes: snapshot.dropped_bytes,
                },
            });

            if state.exited {
                let _ = conn_tx.send(ServerFrame::Event {
                    payload: EventPayload::Exit {
                        id: proc.id.clone(),
                        exit_code: state.exit_code,
                        signal: state.signal.clone(),
                    },
                });
            }
        }

        self.logger.info(
            "process_attach",
            json!({
                "id": proc.id,
                "pid": proc.pid,
                "attachId": attach_id,
                "fromSeq": from_seq,
                "replayedChunks": replayed_count,
                "truncated": truncated,
            }),
        );

        Ok(attach_id)
    }

    pub fn detach_if_current(&self, id: &str, attach_id: u64, reason: &str) {
        let proc = {
            let map = self.processes.lock().unwrap();
            map.get(id).cloned()
        };
        if let Some(proc) = proc {
            let mut state = proc.state.lock().unwrap();
            if state
                .subscriber
                .as_ref()
                .map(|s| s.attach_id == attach_id)
                .unwrap_or(false)
            {
                state.subscriber = None;
                self.logger.info(
                    "process_detach",
                    json!({
                        "id": proc.id,
                        "pid": proc.pid,
                        "attachId": attach_id,
                        "reason": reason,
                    }),
                );
            }
        }
    }

    pub fn write(&self, id: &str, data: &[u8]) -> Result<usize, ManagerError> {
        let proc = {
            let map = self.processes.lock().unwrap();
            map.get(id).cloned()
        }
        .ok_or_else(|| ManagerError::new("not_found", format!("unknown process id: {id}")))?;

        if proc.state.lock().unwrap().exited {
            return Err(ManagerError::new(
                "process_exited",
                format!("process {id} has already exited"),
            ));
        }

        let mut guard = proc.stdin.lock().unwrap();
        let stdin = guard.as_mut().ok_or_else(|| {
            ManagerError::new("stdin_closed", format!("stdin for {id} is already closed"))
        })?;
        stdin.write_all(data).map_err(|err| {
            ManagerError::new("write_failed", format!("failed writing stdin: {err}"))
        })?;
        stdin.flush().map_err(|err| {
            ManagerError::new("write_failed", format!("failed flushing stdin: {err}"))
        })?;
        Ok(data.len())
    }

    pub fn eof(&self, id: &str) -> Result<(), ManagerError> {
        let proc = {
            let map = self.processes.lock().unwrap();
            map.get(id).cloned()
        }
        .ok_or_else(|| ManagerError::new("not_found", format!("unknown process id: {id}")))?;

        let mut guard = proc.stdin.lock().unwrap();
        *guard = None;
        Ok(())
    }

    pub fn signal(&self, id: &str, sig_name: &str) -> Result<bool, ManagerError> {
        let sig_num = parse_signal(sig_name).ok_or_else(|| {
            ManagerError::new("invalid_signal", format!("unsupported signal: {sig_name}"))
        })?;

        let proc = {
            let map = self.processes.lock().unwrap();
            map.get(id).cloned()
        }
        .ok_or_else(|| ManagerError::new("not_found", format!("unknown process id: {id}")))?;

        if proc.state.lock().unwrap().exited {
            return Ok(false);
        }

        // Negative pid signals the entire process group created via setpgid(0, 0).
        let rc = unsafe { libc::kill(-(proc.pid as libc::pid_t), sig_num) };
        if rc != 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ESRCH) {
                return Ok(false);
            }
            return Err(ManagerError::new(
                "signal_failed",
                format!("failed to send {sig_name}: {err}"),
            ));
        }

        self.logger.info(
            "process_signal",
            json!({
                "id": proc.id,
                "pid": proc.pid,
                "pgid": proc.pid,
                "signal": sig_name,
            }),
        );

        Ok(true)
    }

    pub fn list(&self, label_prefix: Option<&str>) -> Vec<ProcessSummary> {
        self.prune_expired();
        let map = self.processes.lock().unwrap();
        let mut out: Vec<ProcessSummary> = map
            .values()
            .filter(|p| match label_prefix {
                Some(prefix) => p
                    .label
                    .as_deref()
                    .map(|l| l.starts_with(prefix))
                    .unwrap_or(false),
                None => true,
            })
            .map(|p| {
                let state = p.state.lock().unwrap();
                ProcessSummary {
                    id: p.id.clone(),
                    label: p.label.clone(),
                    pid: p.pid,
                    seq: state.buffer.last_seq(),
                    first_retained_seq: state.buffer.first_retained_seq(),
                    buffered_bytes: state.buffer.byte_len(),
                    dropped_chunks: state.buffer.dropped_chunks(),
                    attached: state.subscriber.is_some(),
                    exited: state.exited,
                    exit_code: state.exit_code,
                    signal: state.signal.clone(),
                    started_at_ms: p.started_at_ms,
                    exited_at_ms: state.exited_at_ms,
                }
            })
            .collect();
        out.sort_by_key(|p| p.started_at_ms);
        out
    }

    pub fn forget(&self, id: &str) -> Result<(), ManagerError> {
        self.prune_expired();
        let mut map = self.processes.lock().unwrap();
        let proc = map
            .get(id)
            .ok_or_else(|| ManagerError::new("not_found", format!("unknown process id: {id}")))?;
        if !proc.state.lock().unwrap().exited {
            return Err(ManagerError::new(
                "process_running",
                format!("process {id} is still running; stop it before forgetting"),
            ));
        }
        map.remove(id);
        self.logger.info("process_forget", json!({ "id": id }));
        Ok(())
    }

    /// Terminates every live process group owned by this holder during daemon shutdown.
    pub fn shutdown_all(&self, grace: Duration) {
        let live: Vec<Arc<ManagedProcess>> = {
            let map = self.processes.lock().unwrap();
            map.values()
                .filter(|p| !p.state.lock().unwrap().exited)
                .cloned()
                .collect()
        };

        if live.is_empty() {
            return;
        }

        self.logger.info(
            "shutdown_children",
            json!({ "count": live.len(), "signal": "SIGTERM" }),
        );

        for proc in &live {
            unsafe {
                libc::kill(-(proc.pid as libc::pid_t), libc::SIGTERM);
            }
        }

        let deadline = Instant::now() + grace;
        while Instant::now() < deadline {
            if live.iter().all(|p| p.state.lock().unwrap().exited) {
                return;
            }
            thread::sleep(Duration::from_millis(25));
        }

        for proc in &live {
            if !proc.state.lock().unwrap().exited {
                unsafe {
                    libc::kill(-(proc.pid as libc::pid_t), libc::SIGKILL);
                }
            }
        }

        let kill_deadline = Instant::now() + Duration::from_millis(500);
        while Instant::now() < kill_deadline {
            if live.iter().all(|p| p.state.lock().unwrap().exited) {
                return;
            }
            thread::sleep(Duration::from_millis(25));
        }
    }
}

fn pump_stream<R: Read>(proc: Arc<ManagedProcess>, stream: OutputStream, mut reader: R) {
    let mut buf = vec![0u8; READ_CHUNK_SIZE];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let data = buf[..n].to_vec();
                let mut state = proc.state.lock().unwrap();
                let seq = state.buffer.append(stream, data.clone());
                if let Some(sub) = &state.subscriber {
                    let frame = ServerFrame::Event {
                        payload: EventPayload::Output {
                            id: proc.id.clone(),
                            stream,
                            seq,
                            data: BASE64.encode(&data),
                            replay: false,
                        },
                    };
                    if sub.tx.send(frame).is_err() {
                        state.subscriber = None;
                    }
                }
            }
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}
