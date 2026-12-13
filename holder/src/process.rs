use crate::buffer::RingBuffer;
use crate::cli::HolderConfig;
use crate::handoff::{
    set_cloexec, set_nonblocking, HandoffProcess, HandoffRingBuffer, HandoffState,
    HANDOFF_STATE_VERSION, HANDOFF_STATE_VERSION_MAX, HANDOFF_STATE_VERSION_MIN,
};
use crate::log::{safe_exe_name, Logger};
use crate::protocol::{
    parse_signal, signal_name, EventPayload, OutputStream, ProcessSummary, ServerFrame, SpawnMode,
};
use crate::pty::{
    clamp_pty_dim, dup_fd, open_pty, resize_pty, setup_child_ctty, DEFAULT_PTY_COLS,
    DEFAULT_PTY_ROWS,
};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde_json::json;
use std::collections::HashMap;
use std::io;
use std::os::unix::io::{FromRawFd, IntoRawFd, RawFd};
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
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
    cols: Option<u16>,
    rows: Option<u16>,
    /// Set once `waitpid` reaps the process while waiting briefly for stdout/stderr EOF.
    pending_exit: Option<(Option<i32>, Option<String>, Instant)>,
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
    mode: SpawnMode,
    started_at_ms: u64,
    pty_fd: Mutex<Option<RawFd>>,
    stdin_fd: Mutex<Option<RawFd>>,
    stdout_fd: Mutex<Option<RawFd>>,
    stderr_fd: Mutex<Option<RawFd>>,
    stdout_eof: AtomicBool,
    stderr_eof: AtomicBool,
    state: Mutex<ProcessState>,
}

impl Drop for ManagedProcess {
    fn drop(&mut self) {
        if let Ok(mut g) = self.pty_fd.lock() {
            if let Some(fd) = g.take() {
                unsafe { libc::close(fd) };
            }
        }
        if let Ok(mut g) = self.stdin_fd.lock() {
            if let Some(fd) = g.take() {
                unsafe { libc::close(fd) };
            }
        }
        if let Ok(mut g) = self.stdout_fd.lock() {
            if let Some(fd) = g.take() {
                unsafe { libc::close(fd) };
            }
        }
        if let Ok(mut g) = self.stderr_fd.lock() {
            if let Some(fd) = g.take() {
                unsafe { libc::close(fd) };
            }
        }
    }
}

pub struct SpawnOutcome {
    pub id: String,
    pub pid: u32,
    pub label: Option<String>,
    pub seq: u64,
}

struct WorkerHandles {
    io_thread: JoinHandle<()>,
    reaper_thread: JoinHandle<()>,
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
    wake_read_fd: RawFd,
    wake_write_fd: RawFd,
    workers_stop: AtomicBool,
    workers: Mutex<Option<WorkerHandles>>,
}

impl Drop for ProcessManager {
    fn drop(&mut self) {
        self.stop_workers();
        if self.wake_read_fd >= 0 {
            unsafe { libc::close(self.wake_read_fd) };
        }
        if self.wake_write_fd >= 0 {
            unsafe { libc::close(self.wake_write_fd) };
        }
    }
}

fn create_wake_pipe() -> io::Result<(RawFd, RawFd)> {
    let mut fds = [0 as libc::c_int; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    for fd in fds {
        if let Err(err) = set_cloexec(fd, true).and_then(|_| set_nonblocking(fd, true)) {
            unsafe {
                libc::close(fds[0]);
                libc::close(fds[1]);
            }
            return Err(err);
        }
    }
    Ok((fds[0], fds[1]))
}

impl ProcessManager {
    pub fn new(
        buffer_bytes: usize,
        exit_retention: Duration,
        max_processes: usize,
        logger: Logger,
    ) -> Arc<Self> {
        let (wake_read_fd, wake_write_fd) =
            create_wake_pipe().expect("failed to create holder wake pipe");
        let mgr = Arc::new(Self {
            processes: Mutex::new(HashMap::new()),
            next_proc_seq: AtomicU64::new(1),
            next_attach_id: AtomicU64::new(1),
            run_nonce: now_ms() ^ (std::process::id() as u64),
            buffer_bytes,
            exit_retention,
            max_processes,
            logger,
            wake_read_fd,
            wake_write_fd,
            workers_stop: AtomicBool::new(false),
            workers: Mutex::new(None),
        });
        mgr.start_workers();
        mgr
    }

    /// Reconstructs a `ProcessManager` from serialized in-memory handoff state
    /// after an `execve` upgrade, re-arming `FD_CLOEXEC` and `O_NONBLOCK` on all
    /// inherited child pipe fds and starting the I/O + reaper loops immediately.
    pub fn from_handoff(
        state: HandoffState,
        config: &HolderConfig,
        logger: Logger,
    ) -> io::Result<(Arc<Self>, usize)> {
        if state.state_version < HANDOFF_STATE_VERSION_MIN
            || state.state_version > HANDOFF_STATE_VERSION_MAX
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "unsupported handoff state version {} (supported {}..={})",
                    state.state_version, HANDOFF_STATE_VERSION_MIN, HANDOFF_STATE_VERSION_MAX
                ),
            ));
        }

        let (wake_read_fd, wake_write_fd) = create_wake_pipe()?;
        let retention = Duration::from_secs(config.exit_retention_secs);
        let now_wall = now_ms();
        let now_mono = Instant::now();
        let mut map: HashMap<String, Arc<ManagedProcess>> = HashMap::new();
        let mut live_kept = 0usize;

        for hp in state.processes {
            let mut pty_fd = hp.pty_fd;
            let mut stdin_fd = hp.stdin_fd;
            let mut stdout_fd = hp.stdout_fd;
            let mut stderr_fd = hp.stderr_fd;

            let exited_at = if hp.exited {
                // Ensure no stray fds remain attached to already-exited records.
                pty_fd = None;
                stdin_fd = None;
                stdout_fd = None;
                stderr_fd = None;
                let elapsed_ms = hp
                    .exited_at_ms
                    .map(|ts| now_wall.saturating_sub(ts))
                    .unwrap_or(0);
                if elapsed_ms >= retention.as_millis() as u64 {
                    continue;
                }
                Some(
                    now_mono
                        .checked_sub(Duration::from_millis(elapsed_ms))
                        .unwrap_or(now_mono),
                )
            } else {
                // Re-arm FD_CLOEXEC on every inherited child fd so future spawns
                // cannot leak sibling descriptors, and ensure O_NONBLOCK on read fds.
                if let Some(fd) = pty_fd {
                    set_cloexec(fd, true)?;
                    set_nonblocking(fd, true)?;
                }
                if let Some(fd) = stdin_fd {
                    set_cloexec(fd, true)?;
                }
                if let Some(fd) = stdout_fd {
                    set_cloexec(fd, true)?;
                    set_nonblocking(fd, true)?;
                }
                if let Some(fd) = stderr_fd {
                    set_cloexec(fd, true)?;
                    set_nonblocking(fd, true)?;
                }
                live_kept += 1;
                None
            };

            let buffer = hp.buffer.into_ring_buffer()?;
            let stdout_is_eof = match hp.mode {
                SpawnMode::Pty => pty_fd.is_none(),
                SpawnMode::Pipe => stdout_fd.is_none(),
            };
            let stderr_is_eof = match hp.mode {
                SpawnMode::Pty => true,
                SpawnMode::Pipe => stderr_fd.is_none(),
            };
            let managed = Arc::new(ManagedProcess {
                id: hp.id.clone(),
                label: hp.label,
                pid: hp.pid,
                mode: hp.mode,
                started_at_ms: hp.started_at_ms,
                pty_fd: Mutex::new(pty_fd),
                stdin_fd: Mutex::new(stdin_fd),
                stdout_fd: Mutex::new(stdout_fd),
                stderr_fd: Mutex::new(stderr_fd),
                stdout_eof: AtomicBool::new(stdout_is_eof),
                stderr_eof: AtomicBool::new(stderr_is_eof),
                state: Mutex::new(ProcessState {
                    buffer,
                    subscriber: None,
                    cols: hp.cols,
                    rows: hp.rows,
                    pending_exit: None,
                    exited: hp.exited,
                    exit_code: hp.exit_code,
                    signal: hp.signal,
                    exited_at,
                    exited_at_ms: hp.exited_at_ms,
                }),
            });
            map.insert(hp.id, managed);
        }

        let mgr = Arc::new(Self {
            processes: Mutex::new(map),
            next_proc_seq: AtomicU64::new(state.next_proc_seq.max(1)),
            next_attach_id: AtomicU64::new(state.next_attach_id.max(1)),
            run_nonce: state.run_nonce,
            buffer_bytes: config.buffer_bytes,
            exit_retention: retention,
            max_processes: config.max_processes,
            logger,
            wake_read_fd,
            wake_write_fd,
            workers_stop: AtomicBool::new(false),
            workers: Mutex::new(None),
        });
        mgr.start_workers();
        Ok((mgr, live_kept))
    }

    pub fn start_workers(self: &Arc<Self>) {
        let mut guard = self.workers.lock().unwrap();
        if guard.is_some() {
            return;
        }
        self.workers_stop.store(false, Ordering::SeqCst);
        self.drain_wake_pipe();

        let io_mgr = Arc::clone(self);
        let io_thread = thread::spawn(move || {
            io_mgr.io_loop();
        });

        let reaper_mgr = Arc::clone(self);
        let reaper_thread = thread::spawn(move || {
            reaper_mgr.reaper_loop();
        });

        *guard = Some(WorkerHandles {
            io_thread,
            reaper_thread,
        });
    }

    pub fn stop_workers(&self) {
        self.workers_stop.store(true, Ordering::SeqCst);
        self.wake_io();
        let handles = { self.workers.lock().unwrap().take() };
        if let Some(h) = handles {
            let _ = h.io_thread.join();
            let _ = h.reaper_thread.join();
        }
    }

    fn wake_io(&self) {
        let byte: u8 = 1;
        unsafe {
            libc::write(
                self.wake_write_fd,
                (&byte as *const u8).cast::<libc::c_void>(),
                1,
            );
        }
    }

    fn drain_wake_pipe(&self) {
        let mut buf = [0u8; 64];
        loop {
            let rc = unsafe {
                libc::read(
                    self.wake_read_fd,
                    buf.as_mut_ptr().cast::<libc::c_void>(),
                    buf.len(),
                )
            };
            if rc <= 0 {
                break;
            }
        }
    }

    fn io_loop(&self) {
        while !self.workers_stop.load(Ordering::Relaxed) {
            let pipe_entries: Vec<(Arc<ManagedProcess>, OutputStream, RawFd)> = {
                let map = self.processes.lock().unwrap();
                let mut entries = Vec::new();
                for proc in map.values() {
                    if proc.mode == SpawnMode::Pty {
                        if let Some(fd) = *proc.pty_fd.lock().unwrap() {
                            entries.push((Arc::clone(proc), OutputStream::Stdout, fd));
                        }
                    } else {
                        if let Some(fd) = *proc.stdout_fd.lock().unwrap() {
                            entries.push((Arc::clone(proc), OutputStream::Stdout, fd));
                        }
                        if let Some(fd) = *proc.stderr_fd.lock().unwrap() {
                            entries.push((Arc::clone(proc), OutputStream::Stderr, fd));
                        }
                    }
                }
                entries
            };

            let mut pollfds: Vec<libc::pollfd> = Vec::with_capacity(pipe_entries.len() + 1);
            pollfds.push(libc::pollfd {
                fd: self.wake_read_fd,
                events: libc::POLLIN,
                revents: 0,
            });
            for (_, _, fd) in &pipe_entries {
                pollfds.push(libc::pollfd {
                    fd: *fd,
                    events: libc::POLLIN,
                    revents: 0,
                });
            }

            let rc = unsafe {
                libc::poll(
                    pollfds.as_mut_ptr(),
                    pollfds.len() as libc::nfds_t,
                    50,
                )
            };
            if rc < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                thread::sleep(Duration::from_millis(10));
                continue;
            }
            if rc == 0 {
                continue;
            }

            if (pollfds[0].revents & libc::POLLIN) != 0 {
                self.drain_wake_pipe();
            }

            for (idx, (proc, stream, fd)) in pipe_entries.into_iter().enumerate() {
                let revents = pollfds[idx + 1].revents;
                if (revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR | libc::POLLNVAL)) != 0
                {
                    self.drain_pipe_nonblocking(&proc, stream, fd);
                }
            }
        }
    }

    fn drain_pipe_nonblocking(&self, proc: &ManagedProcess, stream: OutputStream, fd: RawFd) {
        let mut buf = [0u8; READ_CHUNK_SIZE];
        loop {
            let rc = unsafe { libc::read(fd, buf.as_mut_ptr().cast::<libc::c_void>(), buf.len()) };
            if rc > 0 {
                let data = buf[..(rc as usize)].to_vec();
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
            } else if rc == 0 {
                self.close_read_pipe(proc, stream, fd);
                break;
            } else {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                if err.kind() == io::ErrorKind::WouldBlock {
                    break;
                }
                self.close_read_pipe(proc, stream, fd);
                break;
            }
        }
    }

    fn close_read_pipe(&self, proc: &ManagedProcess, stream: OutputStream, expected_fd: RawFd) {
        if proc.mode == SpawnMode::Pty {
            let closed = {
                let mut guard = proc.pty_fd.lock().unwrap();
                if *guard == Some(expected_fd) {
                    *guard = None;
                    true
                } else {
                    false
                }
            };
            if closed {
                unsafe { libc::close(expected_fd) };
            }
            proc.stdout_eof.store(true, Ordering::Release);
            return;
        }
        let slot = match stream {
            OutputStream::Stdout => &proc.stdout_fd,
            OutputStream::Stderr => &proc.stderr_fd,
        };
        let closed = {
            let mut guard = slot.lock().unwrap();
            if *guard == Some(expected_fd) {
                *guard = None;
                true
            } else {
                false
            }
        };
        if closed {
            unsafe { libc::close(expected_fd) };
        }
        match stream {
            OutputStream::Stdout => proc.stdout_eof.store(true, Ordering::Release),
            OutputStream::Stderr => proc.stderr_eof.store(true, Ordering::Release),
        }
    }

    fn reaper_loop(&self) {
        while !self.workers_stop.load(Ordering::Relaxed) {
            self.reap_once();
            thread::sleep(Duration::from_millis(15));
        }
    }

    fn reap_once(&self) {
        let candidates: Vec<Arc<ManagedProcess>> = {
            let map = self.processes.lock().unwrap();
            map.values()
                .filter(|p| !p.state.lock().unwrap().exited)
                .cloned()
                .collect()
        };

        for proc in candidates {
            let has_pending = proc.state.lock().unwrap().pending_exit.is_some();
            if !has_pending {
                let mut status: libc::c_int = 0;
                let rc = unsafe {
                    libc::waitpid(proc.pid as libc::pid_t, &mut status, libc::WNOHANG)
                };
                if rc == proc.pid as libc::pid_t {
                    let (exit_code, signal) = decode_wait_status(status);
                    let mut state = proc.state.lock().unwrap();
                    if !state.exited && state.pending_exit.is_none() {
                        state.pending_exit = Some((exit_code, signal, Instant::now()));
                    }
                } else if rc < 0 {
                    let err = io::Error::last_os_error();
                    if err.raw_os_error() == Some(libc::ECHILD) {
                        let mut state = proc.state.lock().unwrap();
                        if !state.exited && state.pending_exit.is_none() {
                            state.pending_exit = Some((None, None, Instant::now()));
                        }
                    }
                }
            }

            let should_finalize = {
                let state = proc.state.lock().unwrap();
                if state.exited {
                    false
                } else if let Some((_, _, detected_at)) = &state.pending_exit {
                    (proc.stdout_eof.load(Ordering::Acquire)
                        && proc.stderr_eof.load(Ordering::Acquire))
                        || detected_at.elapsed() >= PIPE_DRAIN_WAIT
                } else {
                    false
                }
            };

            if should_finalize {
                // Close stdin / PTY master once the process has exited.
                if let Ok(mut guard) = proc.stdin_fd.lock() {
                    if let Some(fd) = guard.take() {
                        unsafe { libc::close(fd) };
                    }
                }
                if let Ok(mut guard) = proc.pty_fd.lock() {
                    if let Some(fd) = guard.take() {
                        unsafe { libc::close(fd) };
                    }
                }
                let exit_ts = now_ms();
                let (exit_code, signal) = {
                    let mut state = proc.state.lock().unwrap();
                    if state.exited {
                        continue;
                    }
                    let (ec, sig) = state
                        .pending_exit
                        .take()
                        .map(|(c, s, _)| (c, s))
                        .unwrap_or((None, None));
                    state.exited = true;
                    state.exit_code = ec;
                    state.signal = sig.clone();
                    state.exited_at = Some(Instant::now());
                    state.exited_at_ms = Some(exit_ts);
                    if let Some(sub) = &state.subscriber {
                        let _ = sub.tx.send(ServerFrame::Event {
                            payload: EventPayload::Exit {
                                id: proc.id.clone(),
                                exit_code: ec,
                                signal: sig.clone(),
                            },
                        });
                    }
                    (ec, sig)
                };

                self.logger.info(
                    "process_exit",
                    json!({
                        "id": proc.id,
                        "pid": proc.pid,
                        "exitCode": exit_code,
                        "signal": signal,
                    }),
                );
            }
        }
    }

    /// Quiesces background I/O and reaper threads, drains any immediately ready
    /// pipe data / child exits, and exports the complete versioned `HandoffState`
    /// plus the list of live child pipe fds whose `FD_CLOEXEC` must be cleared
    /// across `execve`.
    pub fn export_handoff(
        &self,
        listener_fd: Option<RawFd>,
        from_version: &str,
    ) -> (HandoffState, Vec<RawFd>) {
        self.stop_workers();
        self.prune_expired();

        // Final non-blocking drain pass while workers are stopped so zero
        // ready bytes are left sitting in pipes ahead of serialization.
        let procs: Vec<Arc<ManagedProcess>> = {
            let map = self.processes.lock().unwrap();
            map.values().cloned().collect()
        };
        for proc in &procs {
            if proc.mode == SpawnMode::Pty {
                if let Some(fd) = *proc.pty_fd.lock().unwrap() {
                    self.drain_pipe_nonblocking(proc, OutputStream::Stdout, fd);
                }
            } else {
                if let Some(fd) = *proc.stdout_fd.lock().unwrap() {
                    self.drain_pipe_nonblocking(proc, OutputStream::Stdout, fd);
                }
                if let Some(fd) = *proc.stderr_fd.lock().unwrap() {
                    self.drain_pipe_nonblocking(proc, OutputStream::Stderr, fd);
                }
            }
        }
        self.reap_once();

        // If any process was already reaped by `waitpid` (`pending_exit`) while
        // waiting on pipe drain, finalize it now so its exit code / signal is
        // never lost across `execve` (the new image cannot waitpid it again).
        for proc in &procs {
            let needs_finalize = {
                let st = proc.state.lock().unwrap();
                !st.exited && st.pending_exit.is_some()
            };
            if needs_finalize {
                if let Ok(mut g) = proc.stdin_fd.lock() {
                    if let Some(fd) = g.take() {
                        unsafe { libc::close(fd) };
                    }
                }
                if let Ok(mut g) = proc.pty_fd.lock() {
                    if let Some(fd) = g.take() {
                        unsafe { libc::close(fd) };
                    }
                }
                let exit_ts = now_ms();
                let mut st = proc.state.lock().unwrap();
                if !st.exited {
                    let (ec, sig) = st
                        .pending_exit
                        .take()
                        .map(|(c, s, _)| (c, s))
                        .unwrap_or((None, None));
                    st.exited = true;
                    st.exit_code = ec;
                    st.signal = sig;
                    st.exited_at = Some(Instant::now());
                    st.exited_at_ms = Some(exit_ts);
                }
            }
        }

        let map = self.processes.lock().unwrap();
        let mut exported = Vec::with_capacity(map.len());
        let mut keep_fds = Vec::new();

        for proc in map.values() {
            let state = proc.state.lock().unwrap();
            let (pty_fd, stdin_fd, stdout_fd, stderr_fd) = if state.exited {
                (None, None, None, None)
            } else {
                let p = *proc.pty_fd.lock().unwrap();
                let i = *proc.stdin_fd.lock().unwrap();
                let o = *proc.stdout_fd.lock().unwrap();
                let e = *proc.stderr_fd.lock().unwrap();
                if let Some(fd) = p {
                    keep_fds.push(fd);
                }
                if let Some(fd) = i {
                    keep_fds.push(fd);
                }
                if let Some(fd) = o {
                    keep_fds.push(fd);
                }
                if let Some(fd) = e {
                    keep_fds.push(fd);
                }
                (p, i, o, e)
            };

            exported.push(HandoffProcess {
                id: proc.id.clone(),
                label: proc.label.clone(),
                pid: proc.pid,
                started_at_ms: proc.started_at_ms,
                mode: proc.mode,
                pty_fd,
                cols: state.cols,
                rows: state.rows,
                stdin_fd,
                stdout_fd,
                stderr_fd,
                exited: state.exited,
                exit_code: state.exit_code,
                signal: state.signal.clone(),
                exited_at_ms: state.exited_at_ms,
                buffer: HandoffRingBuffer::from_ring_buffer(&state.buffer),
            });
        }

        let handoff = HandoffState {
            state_version: HANDOFF_STATE_VERSION,
            from_version: from_version.to_string(),
            listener_fd,
            run_nonce: self.run_nonce,
            next_proc_seq: self.next_proc_seq.load(Ordering::Relaxed),
            next_attach_id: self.next_attach_id.load(Ordering::Relaxed),
            buffer_bytes: self.buffer_bytes,
            exit_retention_secs: self.exit_retention.as_secs(),
            max_processes: self.max_processes,
            processes: exported,
        };

        (handoff, keep_fds)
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
            self.logger
                .debug("exit_retention_pruned", json!({ "id": id }));
        }
    }

    pub fn spawn(
        self: &Arc<Self>,
        argv: Vec<String>,
        env: Option<HashMap<String, String>>,
        cwd: String,
        mode: SpawnMode,
        cols: Option<u16>,
        rows: Option<u16>,
        label: Option<String>,
    ) -> Result<SpawnOutcome, ManagerError> {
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

        let (pid, pty_fd, stdin_fd, stdout_fd, stderr_fd, eff_cols, eff_rows) = match mode {
            SpawnMode::Pipe => {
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
                let stdin_fd = child.stdin.take().map(|s| s.into_raw_fd());
                let stdout_fd = child.stdout.take().map(|s| s.into_raw_fd());
                let stderr_fd = child.stderr.take().map(|s| s.into_raw_fd());

                // Ensure FD_CLOEXEC on all child pipes and O_NONBLOCK on stdout/stderr
                // so the unified poll loop never blocks.
                if let Some(fd) = stdin_fd {
                    let _ = set_cloexec(fd, true);
                }
                if let Some(fd) = stdout_fd {
                    let _ = set_cloexec(fd, true);
                    let _ = set_nonblocking(fd, true);
                }
                if let Some(fd) = stderr_fd {
                    let _ = set_cloexec(fd, true);
                    let _ = set_nonblocking(fd, true);
                }
                (pid, None, stdin_fd, stdout_fd, stderr_fd, None, None)
            }
            SpawnMode::Pty => {
                let c = clamp_pty_dim(cols.unwrap_or(DEFAULT_PTY_COLS), DEFAULT_PTY_COLS);
                let r = clamp_pty_dim(rows.unwrap_or(DEFAULT_PTY_ROWS), DEFAULT_PTY_ROWS);
                let (master_fd, slave_fd) = open_pty(c, r).map_err(|err| {
                    ManagerError::new("spawn_failed", format!("failed to open PTY: {err}"))
                })?;

                let dup_res = (|| -> io::Result<(RawFd, RawFd, RawFd)> {
                    let s_in = dup_fd(slave_fd)?;
                    let s_out = match dup_fd(slave_fd) {
                        Ok(fd) => fd,
                        Err(e) => {
                            unsafe { libc::close(s_in) };
                            return Err(e);
                        }
                    };
                    let s_err = match dup_fd(slave_fd) {
                        Ok(fd) => fd,
                        Err(e) => {
                            unsafe {
                                libc::close(s_in);
                                libc::close(s_out);
                            }
                            return Err(e);
                        }
                    };
                    Ok((s_in, s_out, s_err))
                })();

                let (s_in, s_out, s_err) = match dup_res {
                    Ok(fds) => fds,
                    Err(err) => {
                        unsafe {
                            libc::close(master_fd);
                            libc::close(slave_fd);
                        }
                        return Err(ManagerError::new(
                            "spawn_failed",
                            format!("failed to dup PTY slave fds: {err}"),
                        ));
                    }
                };

                let mut cmd = Command::new(&argv[0]);
                cmd.args(&argv[1..]).current_dir(&cwd);
                unsafe {
                    cmd.stdin(Stdio::from_raw_fd(s_in))
                        .stdout(Stdio::from_raw_fd(s_out))
                        .stderr(Stdio::from_raw_fd(s_err));
                }

                if let Some(env_map) = env {
                    cmd.env_clear();
                    cmd.envs(env_map);
                }

                // `setsid()` makes pgid == pid and detaches from parent ctty;
                // `TIOCSCTTY` assigns fd 0 (slave PTY) as controlling terminal.
                unsafe {
                    cmd.pre_exec(|| setup_child_ctty());
                }

                let child_res = cmd.spawn();
                // Parent no longer needs the original slave fd; closing it here
                // ensures EOF / EIO arrives on master_fd when the child exits.
                unsafe { libc::close(slave_fd) };

                let child = match child_res {
                    Ok(c) => c,
                    Err(err) => {
                        unsafe { libc::close(master_fd) };
                        return Err(ManagerError::new(
                            "spawn_failed",
                            format!("failed to spawn PTY process: {err}"),
                        ));
                    }
                };

                (child.id(), Some(master_fd), None, None, None, Some(c), Some(r))
            }
        };

        let seq_num = self.next_proc_seq.fetch_add(1, Ordering::Relaxed);
        let id = format!("hproc-{:x}-{seq_num}", self.run_nonce);
        let started_at_ms = now_ms();

        let managed = Arc::new(ManagedProcess {
            id: id.clone(),
            label: label.clone(),
            pid,
            mode,
            started_at_ms,
            pty_fd: Mutex::new(pty_fd),
            stdin_fd: Mutex::new(stdin_fd),
            stdout_fd: Mutex::new(stdout_fd),
            stderr_fd: Mutex::new(stderr_fd),
            stdout_eof: AtomicBool::new(match mode {
                SpawnMode::Pty => pty_fd.is_none(),
                SpawnMode::Pipe => stdout_fd.is_none(),
            }),
            stderr_eof: AtomicBool::new(match mode {
                SpawnMode::Pty => true,
                SpawnMode::Pipe => stderr_fd.is_none(),
            }),
            state: Mutex::new(ProcessState {
                buffer: RingBuffer::new(self.buffer_bytes),
                subscriber: None,
                cols: eff_cols,
                rows: eff_rows,
                pending_exit: None,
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

        // Wake the poll loop immediately so it starts watching the new pipes.
        self.wake_io();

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

        let slot = if proc.mode == SpawnMode::Pty {
            &proc.pty_fd
        } else {
            &proc.stdin_fd
        };
        let guard = slot.lock().unwrap();
        let fd = guard.ok_or_else(|| {
            ManagerError::new("stdin_closed", format!("stdin for {id} is already closed"))
        })?;
        let mut written = 0usize;
        let deadline = Instant::now() + Duration::from_secs(2);
        while written < data.len() {
            let rc = unsafe {
                libc::write(
                    fd,
                    data[written..].as_ptr().cast::<libc::c_void>(),
                    data.len() - written,
                )
            };
            if rc < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                if err.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline {
                    let mut pfd = libc::pollfd {
                        fd,
                        events: libc::POLLOUT,
                        revents: 0,
                    };
                    unsafe { libc::poll(&mut pfd, 1, 50) };
                    continue;
                }
                return Err(ManagerError::new(
                    "write_failed",
                    format!("failed writing stdin: {err}"),
                ));
            }
            written += rc as usize;
        }
        Ok(data.len())
    }

    pub fn eof(&self, id: &str) -> Result<(), ManagerError> {
        let proc = {
            let map = self.processes.lock().unwrap();
            map.get(id).cloned()
        }
        .ok_or_else(|| ManagerError::new("not_found", format!("unknown process id: {id}")))?;

        if proc.mode == SpawnMode::Pty {
            // Do not close the bidirectional PTY master fd on eof.
            return Ok(());
        }
        let mut guard = proc.stdin_fd.lock().unwrap();
        if let Some(fd) = guard.take() {
            unsafe { libc::close(fd) };
        }
        Ok(())
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(u16, u16), ManagerError> {
        let proc = {
            let map = self.processes.lock().unwrap();
            map.get(id).cloned()
        }
        .ok_or_else(|| ManagerError::new("not_found", format!("unknown process id: {id}")))?;

        if proc.mode != SpawnMode::Pty {
            return Err(ManagerError::new(
                "unsupported_mode",
                format!("process {id} is not a PTY process"),
            ));
        }

        if proc.state.lock().unwrap().exited {
            return Err(ManagerError::new(
                "process_exited",
                format!("process {id} has already exited"),
            ));
        }

        let c = clamp_pty_dim(cols, DEFAULT_PTY_COLS);
        let r = clamp_pty_dim(rows, DEFAULT_PTY_ROWS);

        let guard = proc.pty_fd.lock().unwrap();
        let fd = guard.ok_or_else(|| {
            ManagerError::new("process_exited", format!("PTY for {id} is already closed"))
        })?;
        resize_pty(fd, c, r).map_err(|err| {
            ManagerError::new("resize_failed", format!("failed resizing PTY: {err}"))
        })?;
        drop(guard);

        let mut state = proc.state.lock().unwrap();
        state.cols = Some(c);
        state.rows = Some(r);
        Ok((c, r))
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
                    mode: p.mode,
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
            self.stop_workers();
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
                self.stop_workers();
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
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        self.stop_workers();
    }
}

fn decode_wait_status(status: libc::c_int) -> (Option<i32>, Option<String>) {
    if libc::WIFEXITED(status) {
        (Some(libc::WEXITSTATUS(status)), None)
    } else if libc::WIFSIGNALED(status) {
        (None, Some(signal_name(libc::WTERMSIG(status))))
    } else {
        (None, None)
    }
}
