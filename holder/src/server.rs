use crate::cli::HolderConfig;
use crate::handoff::{
    close_inherited_fds_except, create_memory_state_fd, execve_new_binary,
    is_in_place_upgrade_supported, read_memory_state_fd, set_cloexec,
    verify_new_binary_self_test, HandoffState,
};
use crate::log::{safe_exe_name, Logger};
use crate::peercred::{current_euid, is_peer_uid_allowed, peer_uid};
use crate::process::ProcessManager;
use crate::protocol::{
    ClientOp, EventPayload, LastUpgradeRecord, ProtocolRange, RequestEnvelope, ServerFrame,
    SpawnMode, HOLDER_VERSION, PROTOCOL_MAX, PROTOCOL_MIN,
};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde_json::json;
use std::fs::{self, DirBuilder, Permissions};
use std::io::{self, BufRead, BufReader, Write};
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::io::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

static UMASK_LOCK: Mutex<()> = Mutex::new(());
const SELF_TEST_TIMEOUT: Duration = Duration::from_secs(5);
const UPGRADE_RESTART_EXIT_CODE: i32 = 75;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

enum UpgradeReply {
    ReadyToExec {
        from_version: String,
        to_version: String,
        process_count: usize,
        ack_tx: mpsc::Sender<()>,
        exec_err_rx: mpsc::Receiver<String>,
    },
    Failed {
        code: &'static str,
        message: String,
    },
}

struct UpgradeCommand {
    binary_path: PathBuf,
    target_version: String,
    reply_tx: mpsc::Sender<UpgradeReply>,
}

pub struct HolderServer {
    config: HolderConfig,
    socket_path: PathBuf,
    listener: UnixListener,
    manager: Arc<ProcessManager>,
    logger: Logger,
    expected_uid: u32,
    last_upgrade: Option<LastUpgradeRecord>,
    effective_protocol_max: u32,
    effective_version: String,
    shutdown_exit_code: Arc<AtomicI32>,
}

impl HolderServer {
    pub fn bind(config: &HolderConfig, logger: Logger) -> io::Result<Self> {
        Self::bind_with_expected_uid(config, logger, current_euid())
    }

    pub fn bind_with_expected_uid(
        config: &HolderConfig,
        logger: Logger,
        expected_uid: u32,
    ) -> io::Result<Self> {
        let socket_path = config.socket_path.clone();

        // Hold UMASK_LOCK across directory prep + bind so concurrent threads
        // cannot observe the temporary 0177 umask when creating socket dirs.
        let listener = {
            let _guard = UMASK_LOCK.lock().unwrap();
            prepare_socket_dir(&socket_path)?;
            cleanup_stale_socket(&socket_path)?;
            let prev = unsafe { libc::umask(0o177) };
            let res = UnixListener::bind(&socket_path);
            unsafe { libc::umask(prev) };
            res?
        };
        fs::set_permissions(&socket_path, Permissions::from_mode(0o600))?;
        let _ = set_cloexec(listener.as_raw_fd(), true);

        let manager = ProcessManager::new(
            config.buffer_bytes,
            Duration::from_secs(config.exit_retention_secs),
            config.max_processes,
            logger.clone(),
        );

        let effective_protocol_max = config
            .compat_protocol_max
            .unwrap_or(PROTOCOL_MAX)
            .clamp(PROTOCOL_MIN, PROTOCOL_MAX);
        let effective_version = config
            .compat_version
            .clone()
            .unwrap_or_else(|| HOLDER_VERSION.to_string());

        logger.info(
            "holder_started",
            json!({
                "version": effective_version,
                "protocolMin": PROTOCOL_MIN,
                "protocolMax": effective_protocol_max,
                "pid": std::process::id(),
                "socket": socket_path.to_string_lossy(),
                "bufferBytes": config.buffer_bytes,
                "exitRetentionSecs": config.exit_retention_secs,
                "maxProcesses": config.max_processes,
            }),
        );

        Ok(Self {
            config: config.clone(),
            socket_path,
            listener,
            manager,
            logger,
            expected_uid,
            last_upgrade: None,
            effective_protocol_max,
            effective_version,
            shutdown_exit_code: Arc::new(AtomicI32::new(0)),
        })
    }

    /// Restores listener and process table from an in-memory handoff fd after `execve`.
    pub fn restore_from_handoff(
        config: &HolderConfig,
        handoff_fd: RawFd,
        listener_fd_arg: Option<RawFd>,
        logger: Logger,
    ) -> io::Result<Self> {
        let raw_bytes = read_memory_state_fd(handoff_fd)?;
        let state: HandoffState = serde_json::from_slice(&raw_bytes).map_err(|err| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("failed to parse handoff state JSON: {err}"),
            )
        })?;

        let listener_fd = state.listener_fd.or(listener_fd_arg).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "handoff state missing listener_fd",
            )
        })?;

        set_cloexec(listener_fd, true)?;
        let listener = unsafe { UnixListener::from_raw_fd(listener_fd) };

        let from_version = state.from_version.clone();
        let (manager, processes_kept) = ProcessManager::from_handoff(state, config, logger.clone())?;

        let last_upgrade = LastUpgradeRecord {
            from_version: from_version.clone(),
            to_version: HOLDER_VERSION.to_string(),
            processes_kept,
            upgraded_at_ms: now_ms(),
        };

        let effective_protocol_max = config
            .compat_protocol_max
            .unwrap_or(PROTOCOL_MAX)
            .clamp(PROTOCOL_MIN, PROTOCOL_MAX);

        logger.info(
            "holder_upgraded",
            json!({
                "fromVersion": from_version,
                "toVersion": HOLDER_VERSION,
                "processesKept": processes_kept,
                "pid": std::process::id(),
                "socket": config.socket_path.to_string_lossy(),
                "protocolMin": PROTOCOL_MIN,
                "protocolMax": effective_protocol_max,
            }),
        );

        Ok(Self {
            config: config.clone(),
            socket_path: config.socket_path.clone(),
            listener,
            manager,
            logger,
            expected_uid: current_euid(),
            last_upgrade: Some(last_upgrade),
            effective_protocol_max,
            effective_version: HOLDER_VERSION.to_string(),
            shutdown_exit_code: Arc::new(AtomicI32::new(0)),
        })
    }

    /// Fallback startup when handoff state import fails after `execve`: closes
    /// any orphaned inherited child pipe fds so nothing leaks, then resumes
    /// serving cleanly (reusing `listener_fd` if valid, or binding fresh).
    /// Affected PA sessions fall back to PA-199 when PA reconnects and lists 0 processes.
    pub fn bind_after_failed_handoff(
        config: &HolderConfig,
        listener_fd_arg: Option<RawFd>,
        logger: Logger,
    ) -> io::Result<Self> {
        let reusable_listener = listener_fd_arg.filter(|&fd| set_cloexec(fd, true).is_ok());
        close_inherited_fds_except(reusable_listener);

        if let Some(fd) = reusable_listener {
            let listener = unsafe { UnixListener::from_raw_fd(fd) };
            let manager = ProcessManager::new(
                config.buffer_bytes,
                Duration::from_secs(config.exit_retention_secs),
                config.max_processes,
                logger.clone(),
            );
            let effective_protocol_max = config
                .compat_protocol_max
                .unwrap_or(PROTOCOL_MAX)
                .clamp(PROTOCOL_MIN, PROTOCOL_MAX);

            logger.warn(
                "holder_started_empty_after_handoff_failure",
                json!({
                    "version": HOLDER_VERSION,
                    "pid": std::process::id(),
                    "socket": config.socket_path.to_string_lossy(),
                }),
            );

            return Ok(Self {
                config: config.clone(),
                socket_path: config.socket_path.clone(),
                listener,
                manager,
                logger,
                expected_uid: current_euid(),
                last_upgrade: None,
                effective_protocol_max,
                effective_version: HOLDER_VERSION.to_string(),
                shutdown_exit_code: Arc::new(AtomicI32::new(0)),
            });
        }

        Self::bind(config, logger)
    }

    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }

    pub fn manager(&self) -> Arc<ProcessManager> {
        Arc::clone(&self.manager)
    }

    pub fn shutdown_exit_code(&self) -> i32 {
        self.shutdown_exit_code.load(Ordering::Relaxed)
    }

    pub fn run(&self, shutdown: Arc<AtomicBool>) -> io::Result<()> {
        self.listener.set_nonblocking(true)?;
        let (upgrade_tx, upgrade_rx) = mpsc::channel::<UpgradeCommand>();
        let upgrade_tx = Arc::new(Mutex::new(upgrade_tx));
        let last_upgrade = Arc::new(self.last_upgrade.clone());
        let in_place_supported = is_in_place_upgrade_supported();

        loop {
            if shutdown.load(Ordering::Relaxed) {
                break;
            }
            if let Ok(cmd) = upgrade_rx.try_recv() {
                self.perform_in_place_upgrade(cmd);
                continue;
            }
            match self.listener.accept() {
                Ok((stream, _addr)) => {
                    let manager = Arc::clone(&self.manager);
                    let logger = self.logger.clone();
                    let expected_uid = self.expected_uid;
                    let upgrade_tx = Arc::clone(&upgrade_tx);
                    let shutdown_flag = Arc::clone(&shutdown);
                    let shutdown_code = Arc::clone(&self.shutdown_exit_code);
                    let last_upgrade = Arc::clone(&last_upgrade);
                    let protocol_max = self.effective_protocol_max;
                    let advertised_version = self.effective_version.clone();
                    let runner_image_version = self.config.image_version.clone();
                    thread::spawn(move || {
                        handle_connection(
                            stream,
                            manager,
                            logger,
                            expected_uid,
                            upgrade_tx,
                            shutdown_flag,
                            shutdown_code,
                            last_upgrade,
                            protocol_max,
                            advertised_version,
                            in_place_supported,
                            runner_image_version,
                        );
                    });
                }
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(20));
                }
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(err) => {
                    self.logger
                        .error("accept_error", json!({ "error": err.to_string() }));
                    thread::sleep(Duration::from_millis(50));
                }
            }
        }

        self.logger
            .info("holder_stopping", json!({ "pid": std::process::id() }));
        self.manager.shutdown_all(Duration::from_secs(2));
        let _ = fs::remove_file(&self.socket_path);
        self.logger
            .info("holder_stopped", json!({ "pid": std::process::id() }));
        Ok(())
    }

    fn perform_in_place_upgrade(&self, cmd: UpgradeCommand) {
        let listener_fd = self.listener.as_raw_fd();
        let (handoff, child_fds) = self
            .manager
            .export_handoff(Some(listener_fd), &self.effective_version);

        let live_count = handoff.processes.iter().filter(|p| !p.exited).count();

        let encoded = match serde_json::to_vec(&handoff) {
            Ok(bytes) => bytes,
            Err(err) => {
                self.manager.start_workers();
                let _ = cmd.reply_tx.send(UpgradeReply::Failed {
                    code: "handoff_failed",
                    message: format!("failed to serialize handoff state: {err}"),
                });
                return;
            }
        };

        let state_fd = match create_memory_state_fd(&encoded) {
            Ok(fd) => fd,
            Err(err) => {
                self.manager.start_workers();
                let _ = cmd.reply_tx.send(UpgradeReply::Failed {
                    code: "in_place_unavailable",
                    message: format!("memory-only handoff fd unavailable: {err}"),
                });
                return;
            }
        };

        // Clear FD_CLOEXEC on state_fd, listener_fd, and all live child pipe fds.
        let mut cleared_fds: Vec<RawFd> = Vec::with_capacity(child_fds.len() + 2);
        let mut clear_err: Option<io::Error> = None;
        for &fd in std::iter::once(&state_fd)
            .chain(std::iter::once(&listener_fd))
            .chain(child_fds.iter())
        {
            if let Err(err) = set_cloexec(fd, false) {
                clear_err = Some(err);
                break;
            }
            cleared_fds.push(fd);
        }

        if let Some(err) = clear_err {
            for fd in cleared_fds {
                if fd != state_fd {
                    let _ = set_cloexec(fd, true);
                }
            }
            unsafe { libc::close(state_fd) };
            self.manager.start_workers();
            let _ = cmd.reply_tx.send(UpgradeReply::Failed {
                code: "handoff_failed",
                message: format!("failed clearing FD_CLOEXEC for handoff: {err}"),
            });
            return;
        }

        let (ack_tx, ack_rx) = mpsc::channel::<()>();
        let (exec_err_tx, exec_err_rx) = mpsc::channel::<String>();
        let _ = cmd.reply_tx.send(UpgradeReply::ReadyToExec {
            from_version: self.effective_version.clone(),
            to_version: cmd.target_version.clone(),
            process_count: live_count,
            ack_tx,
            exec_err_rx,
        });

        // Wait briefly for the requesting connection to flush `upgrade_starting`.
        let _ = ack_rx.recv_timeout(Duration::from_millis(500));

        self.logger.info(
            "holder_upgrade_execve",
            json!({
                "fromVersion": self.effective_version,
                "toVersion": cmd.target_version,
                "processesKept": live_count,
                "pid": std::process::id(),
                "exe": safe_exe_name(&cmd.binary_path.to_string_lossy()),
            }),
        );

        let exec_args = self.config.to_exec_args(state_fd, listener_fd);
        let exec_err = execve_new_binary(&cmd.binary_path, &exec_args);

        // Reaching here means execve failed: restore FD_CLOEXEC, close memfd,
        // resume background workers, and keep serving untouched.
        for fd in cleared_fds {
            if fd != state_fd {
                let _ = set_cloexec(fd, true);
            }
        }
        unsafe { libc::close(state_fd) };
        self.manager.start_workers();

        let msg = format!("execve failed: {exec_err}");
        self.logger.error(
            "holder_upgrade_execve_failed",
            json!({
                "pid": std::process::id(),
                "error": msg,
            }),
        );
        let _ = exec_err_tx.send(msg);
    }
}

fn prepare_socket_dir(socket_path: &Path) -> io::Result<()> {
    let parent = socket_path.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "socket path must have a parent directory",
        )
    })?;

    if !parent.exists() {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)?;
    }

    let meta = fs::symlink_metadata(parent)?;
    if meta.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "refusing to use symlink socket directory: {}",
                parent.display()
            ),
        ));
    }
    if !meta.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("socket parent is not a directory: {}", parent.display()),
        ));
    }
    let me = current_euid();
    if meta.uid() != me {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "socket directory {} is owned by uid {}, expected {}",
                parent.display(),
                meta.uid(),
                me
            ),
        ));
    }
    if (meta.mode() & 0o777) != 0o700 {
        fs::set_permissions(parent, Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn cleanup_stale_socket(socket_path: &Path) -> io::Result<()> {
    let meta = match fs::symlink_metadata(socket_path) {
        Ok(m) => m,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };

    if !meta.file_type().is_socket() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!(
                "path exists and is not a Unix socket: {}",
                socket_path.display()
            ),
        ));
    }

    match UnixStream::connect(socket_path) {
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::AddrInUse,
            format!(
                "another holder is already listening on {}",
                socket_path.display()
            ),
        )),
        Err(_) => {
            fs::remove_file(socket_path)?;
            Ok(())
        }
    }
}

fn wait_for_flush(flushed_count: &AtomicU64, target: u64, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    while flushed_count.load(Ordering::Acquire) < target && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(2));
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_connection(
    stream: UnixStream,
    manager: Arc<ProcessManager>,
    logger: Logger,
    expected_uid: u32,
    upgrade_tx: Arc<Mutex<mpsc::Sender<UpgradeCommand>>>,
    shutdown_flag: Arc<AtomicBool>,
    shutdown_code: Arc<AtomicI32>,
    last_upgrade: Arc<Option<LastUpgradeRecord>>,
    protocol_max: u32,
    advertised_version: String,
    in_place_supported: bool,
    runner_image_version: Option<String>,
) {
    let _ = stream.set_nonblocking(false);

    match peer_uid(&stream) {
        Ok(uid) => {
            if !is_peer_uid_allowed(uid, expected_uid) {
                logger.warn(
                    "peer_uid_refused",
                    json!({
                        "peerUid": uid,
                        "expectedUid": expected_uid,
                    }),
                );
                return;
            }
        }
        Err(err) => {
            logger.warn("peer_uid_error", json!({ "error": err.to_string() }));
            return;
        }
    }

    let write_stream = match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    };

    let (tx, rx) = mpsc::channel::<ServerFrame>();
    let flushed_count = Arc::new(AtomicU64::new(0));
    let flushed_writer = Arc::clone(&flushed_count);
    let writer_handle = thread::spawn(move || {
        let mut out = write_stream;
        while let Ok(frame) = rx.recv() {
            if let Ok(mut line) = serde_json::to_string(&frame) {
                line.push('\n');
                if out.write_all(line.as_bytes()).is_err() || out.flush().is_err() {
                    break;
                }
            }
            flushed_writer.fetch_add(1, Ordering::Release);
        }
    });

    // Track processes attached by this connection so disconnecting detaches cleanly.
    let mut attachments: Vec<(String, u64)> = Vec::new();
    let mut sent_count: u64 = 0;

    let mut send_frame = |frame: ServerFrame| -> u64 {
        sent_count += 1;
        let _ = tx.send(frame);
        sent_count
    };

    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let envelope: RequestEnvelope = match serde_json::from_str(trimmed) {
                    Ok(env) => env,
                    Err(err) => {
                        send_frame(ServerFrame::err(
                            None,
                            "invalid_request",
                            format!("invalid JSON request: {err}"),
                        ));
                        continue;
                    }
                };
                let req_id = envelope.req_id;
                match envelope.op {
                    ClientOp::Hello => {
                        let mut body = json!({
                            "holderVersion": advertised_version,
                            "protocol": ProtocolRange {
                                min: PROTOCOL_MIN,
                                max: protocol_max,
                            },
                            "pid": std::process::id(),
                            "processCount": manager.live_process_count(),
                            "maxProcesses": manager.max_processes(),
                            "bufferBytes": manager.buffer_bytes(),
                            "exitRetentionSecs": manager.exit_retention_secs(),
                        });
                        if protocol_max >= 2 {
                            if let Some(obj) = body.as_object_mut() {
                                obj.insert(
                                    "supportsInPlaceUpgrade".to_string(),
                                    json!(in_place_supported),
                                );
                                obj.insert(
                                    "lastUpgrade".to_string(),
                                    serde_json::to_value(last_upgrade.as_ref())
                                        .unwrap_or(serde_json::Value::Null),
                                );
                            }
                        }
                        if protocol_max >= 3 {
                            if let Some(obj) = body.as_object_mut() {
                                obj.insert("supportsPty".to_string(), json!(true));
                                obj.insert(
                                    "runnerImageVersion".to_string(),
                                    serde_json::to_value(&runner_image_version)
                                        .unwrap_or(serde_json::Value::Null),
                                );
                            }
                        }
                        send_frame(ServerFrame::ok(req_id, body));
                    }
                    ClientOp::Spawn {
                        argv,
                        env,
                        cwd,
                        mode,
                        cols,
                        rows,
                        label,
                    } => {
                        if mode == SpawnMode::Pty && protocol_max < 3 {
                            send_frame(ServerFrame::err(
                                req_id,
                                "unsupported_mode",
                                "pty mode requires holder protocol v3",
                            ));
                            continue;
                        }
                        match manager.spawn(argv, env, cwd, mode, cols, rows, label) {
                            Ok(outcome) => {
                                send_frame(ServerFrame::ok(
                                    req_id,
                                    json!({
                                        "id": outcome.id,
                                        "pid": outcome.pid,
                                        "label": outcome.label,
                                        "seq": outcome.seq,
                                    }),
                                ));
                            }
                            Err(err) => {
                                send_frame(ServerFrame::err(req_id, err.code, err.message));
                            }
                        }
                    }
                    ClientOp::Resize { id, cols, rows } => {
                        if protocol_max < 3 {
                            send_frame(ServerFrame::err(
                                req_id,
                                "unsupported_op",
                                "resize requires holder protocol v3",
                            ));
                            continue;
                        }
                        match manager.resize(&id, cols, rows) {
                            Ok((c, r)) => {
                                send_frame(ServerFrame::ok(
                                    req_id,
                                    json!({ "id": id, "cols": c, "rows": r }),
                                ));
                            }
                            Err(err) => {
                                send_frame(ServerFrame::err(req_id, err.code, err.message));
                            }
                        }
                    }
                    ClientOp::Attach { id, from_seq } => {
                        match manager.attach(&id, from_seq, req_id.clone(), tx.clone()) {
                            Ok(attach_id) => {
                                attachments.push((id, attach_id));
                            }
                            Err(err) => {
                                send_frame(ServerFrame::err(req_id, err.code, err.message));
                            }
                        }
                    }
                    ClientOp::Write { id, data } => match BASE64.decode(data.as_bytes()) {
                        Ok(bytes) => match manager.write(&id, &bytes) {
                            Ok(n) => {
                                send_frame(ServerFrame::ok(
                                    req_id,
                                    json!({ "id": id, "bytesWritten": n }),
                                ));
                            }
                            Err(err) => {
                                send_frame(ServerFrame::err(req_id, err.code, err.message));
                            }
                        },
                        Err(_) => {
                            send_frame(ServerFrame::err(
                                req_id,
                                "invalid_request",
                                "write data must be valid base64",
                            ));
                        }
                    },
                    ClientOp::Eof { id } => match manager.eof(&id) {
                        Ok(()) => {
                            send_frame(ServerFrame::ok(req_id, json!({ "id": id })));
                        }
                        Err(err) => {
                            send_frame(ServerFrame::err(req_id, err.code, err.message));
                        }
                    },
                    ClientOp::Signal { id, signal } => match manager.signal(&id, &signal) {
                        Ok(signaled) => {
                            send_frame(ServerFrame::ok(
                                req_id,
                                json!({
                                    "id": id,
                                    "signaled": signaled,
                                    "alreadyExited": !signaled,
                                }),
                            ));
                        }
                        Err(err) => {
                            send_frame(ServerFrame::err(req_id, err.code, err.message));
                        }
                    },
                    ClientOp::List { label_prefix } => {
                        let processes = manager.list(label_prefix.as_deref());
                        send_frame(ServerFrame::ok(req_id, json!({ "processes": processes })));
                    }
                    ClientOp::Forget { id } => match manager.forget(&id) {
                        Ok(()) => {
                            send_frame(ServerFrame::ok(req_id, json!({ "id": id })));
                        }
                        Err(err) => {
                            send_frame(ServerFrame::err(req_id, err.code, err.message));
                        }
                    },
                    ClientOp::Upgrade { binary_path } => {
                        if protocol_max < 2 {
                            send_frame(ServerFrame::err(
                                req_id,
                                "unsupported_op",
                                "upgrade requires holder protocol v2",
                            ));
                            continue;
                        }
                        if !in_place_supported {
                            send_frame(ServerFrame::err(
                                req_id,
                                "in_place_unavailable",
                                "in-place memory handoff is not supported in this environment",
                            ));
                            continue;
                        }
                        let path = PathBuf::from(&binary_path);
                        let report = match verify_new_binary_self_test(&path, SELF_TEST_TIMEOUT) {
                            Ok(r) => r,
                            Err((code, message)) => {
                                logger.warn(
                                    "holder_upgrade_refused",
                                    json!({
                                        "code": code,
                                        "reason": message,
                                        "exe": safe_exe_name(&binary_path),
                                    }),
                                );
                                send_frame(ServerFrame::err(req_id, code, message));
                                continue;
                            }
                        };

                        let (reply_tx, reply_rx) = mpsc::channel::<UpgradeReply>();
                        let sent_ok = upgrade_tx
                            .lock()
                            .unwrap()
                            .send(UpgradeCommand {
                                binary_path: path,
                                target_version: report.holder_version,
                                reply_tx,
                            })
                            .is_ok();
                        if !sent_ok {
                            send_frame(ServerFrame::err(
                                req_id,
                                "handoff_failed",
                                "holder server loop is shutting down",
                            ));
                            continue;
                        }

                        match reply_rx.recv() {
                            Ok(UpgradeReply::Failed { code, message }) => {
                                logger.warn(
                                    "holder_upgrade_refused",
                                    json!({ "code": code, "reason": message }),
                                );
                                send_frame(ServerFrame::err(req_id, code, message));
                            }
                            Ok(UpgradeReply::ReadyToExec {
                                from_version,
                                to_version,
                                process_count,
                                ack_tx,
                                exec_err_rx,
                            }) => {
                                let target = send_frame(ServerFrame::Event {
                                    payload: EventPayload::UpgradeStarting {
                                        from_version,
                                        to_version,
                                        process_count,
                                    },
                                });
                                wait_for_flush(&flushed_count, target, Duration::from_millis(400));
                                let _ = ack_tx.send(());
                                // If execve succeeds, the kernel replaces this process image and
                                // closes this FD_CLOEXEC socket atomically. If execve fails,
                                // the main thread reports the error here so we tell the client.
                                if let Ok(exec_err) = exec_err_rx.recv() {
                                    send_frame(ServerFrame::err(
                                        req_id,
                                        "execve_failed",
                                        exec_err,
                                    ));
                                }
                            }
                            Err(_) => {
                                send_frame(ServerFrame::err(
                                    req_id,
                                    "handoff_failed",
                                    "upgrade channel closed unexpectedly",
                                ));
                            }
                        }
                    }
                    ClientOp::Shutdown {
                        only_if_idle,
                        exit_code,
                    } => {
                        if protocol_max < 2 {
                            send_frame(ServerFrame::err(
                                req_id,
                                "unsupported_op",
                                "shutdown requires holder protocol v2",
                            ));
                            continue;
                        }
                        if only_if_idle {
                            let live = manager.live_process_count();
                            if live > 0 {
                                send_frame(ServerFrame::err(
                                    req_id,
                                    "not_idle",
                                    format!(
                                        "holder has {live} live {}; refusing idle shutdown",
                                        if live == 1 { "process" } else { "processes" }
                                    ),
                                ));
                                continue;
                            }
                        }
                        let code = match exit_code {
                            Some(UPGRADE_RESTART_EXIT_CODE) => UPGRADE_RESTART_EXIT_CODE,
                            _ => 0,
                        };
                        shutdown_code.store(code, Ordering::Release);
                        let target = send_frame(ServerFrame::ok(
                            req_id,
                            json!({ "shuttingDown": true, "exitCode": code }),
                        ));
                        wait_for_flush(&flushed_count, target, Duration::from_millis(300));
                        shutdown_flag.store(true, Ordering::Release);
                        break;
                    }
                }
            }
            Err(_) => break,
        }
    }

    for (id, attach_id) in attachments {
        manager.detach_if_current(&id, attach_id, "client_closed");
    }
    drop(tx);
    let _ = writer_handle.join();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::log::LogLevel;
    use std::sync::atomic::AtomicUsize;

    static TEST_COUNTER: AtomicUsize = AtomicUsize::new(1);

    struct SharedLogBuf(Arc<Mutex<Vec<u8>>>);
    impl Write for SharedLogBuf {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    struct TestHolder {
        dir: PathBuf,
        socket_path: PathBuf,
        shutdown: Arc<AtomicBool>,
        handle: Option<thread::JoinHandle<()>>,
        log_buf: Arc<Mutex<Vec<u8>>>,
    }

    impl TestHolder {
        fn start(buffer_bytes: usize, exit_retention_secs: u64, expected_uid: u32) -> Self {
            Self::start_with_compat(buffer_bytes, exit_retention_secs, expected_uid, None)
        }

        fn start_with_compat(
            buffer_bytes: usize,
            exit_retention_secs: u64,
            expected_uid: u32,
            compat_protocol_max: Option<u32>,
        ) -> Self {
            let n = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "pa-holder-test-{}-{}",
                std::process::id(),
                n
            ));
            let _ = fs::remove_dir_all(&dir);
            let socket_path = dir.join("holder.sock");
            let log_buf = Arc::new(Mutex::new(Vec::new()));
            let logger = Logger::with_writer(LogLevel::Debug, SharedLogBuf(Arc::clone(&log_buf)));

            let cfg = HolderConfig {
                socket_path: socket_path.clone(),
                buffer_bytes,
                exit_retention_secs,
                max_processes: 16,
                log_level: LogLevel::Debug,
                handoff_fd: None,
                listener_fd: None,
                compat_protocol_max,
                compat_version: None,
                image_version: None,
            };
            let server = HolderServer::bind_with_expected_uid(&cfg, logger, expected_uid)
                .expect("bind test holder");
            let shutdown = Arc::new(AtomicBool::new(false));
            let sd_clone = Arc::clone(&shutdown);
            let handle = thread::spawn(move || {
                let _ = server.run(sd_clone);
            });

            Self {
                dir,
                socket_path,
                shutdown,
                handle: Some(handle),
                log_buf,
            }
        }

        fn logs_utf8(&self) -> String {
            String::from_utf8_lossy(&self.log_buf.lock().unwrap()).into_owned()
        }
    }

    impl Drop for TestHolder {
        fn drop(&mut self) {
            self.shutdown.store(true, Ordering::Relaxed);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    struct TestClient {
        reader: BufReader<UnixStream>,
        writer: UnixStream,
    }

    impl TestClient {
        fn connect(path: &Path) -> Self {
            let stream = UnixStream::connect(path).expect("connect");
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .expect("timeout");
            let writer = stream.try_clone().expect("clone");
            Self {
                reader: BufReader::new(stream),
                writer,
            }
        }

        fn send(&mut self, value: serde_json::Value) {
            let mut s = serde_json::to_string(&value).unwrap();
            s.push('\n');
            self.writer.write_all(s.as_bytes()).unwrap();
            self.writer.flush().unwrap();
        }

        fn recv(&mut self) -> Option<serde_json::Value> {
            let mut line = String::new();
            match self.reader.read_line(&mut line) {
                Ok(0) => None,
                Ok(_) => Some(serde_json::from_str(line.trim()).unwrap()),
                Err(_) => None,
            }
        }
    }

    #[test]
    fn socket_permissions_0600_in_0700_dir() {
        let holder = TestHolder::start(64 * 1024, 60, current_euid());
        let dir_mode = fs::symlink_metadata(&holder.dir).unwrap().mode() & 0o777;
        let sock_mode = fs::symlink_metadata(&holder.socket_path).unwrap().mode() & 0o777;
        assert_eq!(dir_mode, 0o700);
        assert_eq!(sock_mode, 0o600);
    }

    #[test]
    fn peer_uid_refusal_closes_connection_without_response() {
        let wrong_uid = current_euid().wrapping_add(1);
        let holder = TestHolder::start(64 * 1024, 60, wrong_uid);
        let mut client = TestClient::connect(&holder.socket_path);
        client.send(json!({ "reqId": "1", "op": "hello" }));
        assert!(
            client.recv().is_none(),
            "connection with mismatched uid must be closed with no response"
        );
        thread::sleep(Duration::from_millis(50));
        assert!(holder.logs_utf8().contains("peer_uid_refused"));
    }

    #[test]
    fn replay_from_seq_and_no_stdio_in_logs() {
        let holder = TestHolder::start(64 * 1024, 60, current_euid());
        let mut client = TestClient::connect(&holder.socket_path);

        client.send(json!({ "reqId": "h1", "op": "hello" }));
        let hello = client.recv().unwrap();
        assert_eq!(hello["ok"], true);
        assert_eq!(hello["protocol"]["min"], PROTOCOL_MIN);
        assert_eq!(hello["protocol"]["max"], PROTOCOL_MAX);
        assert_eq!(hello["supportsInPlaceUpgrade"], true);
        assert_eq!(hello["supportsPty"], true);

        let secret_stdout = "SECRET_STDIO_TOKEN_98765";
        let secret_env = "SECRET_ENV_VALUE_54321";
        let secret_arg = format!("echo {secret_stdout}; read line; echo GOT:$line");
        client.send(json!({
            "reqId": "s1",
            "op": "spawn",
            "argv": ["/bin/sh", "-c", secret_arg],
            "env": { "PATH": "/usr/bin:/bin", "MY_SECRET": secret_env },
            "cwd": "/tmp",
            "mode": "pipe",
            "label": "test-replay"
        }));
        let spawned = client.recv().unwrap();
        assert_eq!(spawned["ok"], true);
        let id = spawned["id"].as_str().unwrap().to_string();

        // Wait until first line is produced before attaching.
        thread::sleep(Duration::from_millis(120));

        client.send(json!({ "reqId": "a1", "op": "attach", "id": id, "fromSeq": 0 }));
        let attach_res = client.recv().unwrap();
        assert_eq!(attach_res["ok"], true);
        assert_eq!(attach_res["truncated"], false);

        let mut collected = String::new();
        let mut last_seq = 0u64;
        loop {
            let f = client.recv().unwrap();
            if f["type"] == "event" && f["event"] == "output" {
                let bytes = BASE64.decode(f["data"].as_str().unwrap()).unwrap();
                collected.push_str(&String::from_utf8_lossy(&bytes));
                last_seq = f["seq"].as_u64().unwrap();
            } else if f["type"] == "event" && f["event"] == "replay_end" {
                break;
            }
        }
        assert!(collected.contains(secret_stdout));
        assert!(last_seq >= 1);

        // Write a secret stdin payload and close stdin.
        let secret_stdin = "SECRET_STDIN_LINE_11111";
        client.send(json!({
            "reqId": "w1",
            "op": "write",
            "id": id,
            "data": BASE64.encode(format!("{secret_stdin}\n")),
        }));
        // Drain until write res + output + exit
        let mut live_out = String::new();
        let mut saw_exit = false;
        while !saw_exit {
            let f = client.recv().unwrap();
            if f["type"] == "event" && f["event"] == "output" {
                let bytes = BASE64.decode(f["data"].as_str().unwrap()).unwrap();
                live_out.push_str(&String::from_utf8_lossy(&bytes));
            } else if f["type"] == "event" && f["event"] == "exit" {
                assert_eq!(f["exitCode"], 0);
                saw_exit = true;
            }
        }
        assert!(live_out.contains(&format!("GOT:{secret_stdin}")));

        // Reattach from `last_seq`: should ONLY replay output after `last_seq`.
        let mut client2 = TestClient::connect(&holder.socket_path);
        client2.send(json!({ "reqId": "a2", "op": "attach", "id": id, "fromSeq": last_seq }));
        let attach2 = client2.recv().unwrap();
        assert_eq!(attach2["ok"], true);
        assert_eq!(attach2["exited"], true);
        assert_eq!(attach2["exitCode"], 0);
        let mut replayed2 = String::new();
        loop {
            let f = client2.recv().unwrap();
            if f["type"] == "event" && f["event"] == "output" {
                let bytes = BASE64.decode(f["data"].as_str().unwrap()).unwrap();
                replayed2.push_str(&String::from_utf8_lossy(&bytes));
            } else if f["type"] == "event" && f["event"] == "replay_end" {
                break;
            }
        }
        assert!(!replayed2.contains(secret_stdout));
        assert!(replayed2.contains(&format!("GOT:{secret_stdin}")));

        // Assert zero stdio, argv[1..], or env bytes ever appeared in logs.
        let logs = holder.logs_utf8();
        assert!(!logs.contains(secret_stdout), "stdout leaked into logs!");
        assert!(!logs.contains(secret_stdin), "stdin leaked into logs!");
        assert!(!logs.contains(secret_env), "env leaked into logs!");
        assert!(!logs.contains("read line"), "argv[1..] leaked into logs!");
        assert!(logs.contains("process_spawn"));
        assert!(logs.contains("process_exit"));
    }

    #[test]
    fn newest_attach_wins_and_supersedes_old_client() {
        let holder = TestHolder::start(64 * 1024, 60, current_euid());
        let mut c1 = TestClient::connect(&holder.socket_path);
        c1.send(json!({
            "reqId": "s1",
            "op": "spawn",
            "argv": ["/bin/sh", "-c", "sleep 10"],
            "cwd": "/tmp",
            "label": "test-attach-wins"
        }));
        let spawned = c1.recv().unwrap();
        let id = spawned["id"].as_str().unwrap().to_string();

        c1.send(json!({ "reqId": "a1", "op": "attach", "id": id, "fromSeq": 0 }));
        assert_eq!(c1.recv().unwrap()["ok"], true);
        assert_eq!(c1.recv().unwrap()["event"], "replay_end");

        let mut c2 = TestClient::connect(&holder.socket_path);
        c2.send(json!({ "reqId": "a2", "op": "attach", "id": id, "fromSeq": 0 }));
        assert_eq!(c2.recv().unwrap()["ok"], true);
        assert_eq!(c2.recv().unwrap()["event"], "replay_end");

        let detached = c1.recv().unwrap();
        assert_eq!(detached["type"], "event");
        assert_eq!(detached["event"], "detached");
        assert_eq!(detached["reason"], "superseded");
    }

    #[test]
    fn eviction_reported_on_attach() {
        let holder = TestHolder::start(256, 60, current_euid());
        let mut c = TestClient::connect(&holder.socket_path);
        c.send(json!({
            "reqId": "s1",
            "op": "spawn",
            "argv": [
                "/bin/sh",
                "-c",
                "i=0; while [ $i -lt 12 ]; do printf 'CHUNK-%02d-0123456789abcdef0123456789abcdef\\n' $i; i=$((i+1)); sleep 0.01; done"
            ],
            "cwd": "/tmp",
            "label": "test-evict"
        }));
        let spawned = c.recv().unwrap();
        let id = spawned["id"].as_str().unwrap().to_string();

        for _ in 0..80 {
            c.send(json!({ "reqId": "l", "op": "list" }));
            let list = c.recv().unwrap();
            let procs = list["processes"].as_array().unwrap();
            if procs.iter().any(|p| p["id"] == id && p["exited"] == true) {
                break;
            }
            thread::sleep(Duration::from_millis(30));
        }

        c.send(json!({ "reqId": "a1", "op": "attach", "id": id, "fromSeq": 0 }));
        let attach = c.recv().unwrap();
        assert_eq!(attach["ok"], true);
        assert_eq!(attach["truncated"], true);
        assert!(attach["droppedChunks"].as_u64().unwrap() > 0);
        assert!(attach["droppedBytes"].as_u64().unwrap() > 0);
        assert!(attach["firstRetainedSeq"].as_u64().unwrap() > 1);
    }

    #[test]
    fn exit_retention_and_forget() {
        let holder = TestHolder::start(64 * 1024, 1, current_euid());
        let mut c = TestClient::connect(&holder.socket_path);
        c.send(json!({
            "reqId": "s1",
            "op": "spawn",
            "argv": ["/bin/sh", "-c", "exit 42"],
            "cwd": "/tmp",
            "label": "test-retain"
        }));
        let id = c.recv().unwrap()["id"].as_str().unwrap().to_string();

        let mut exited = false;
        for _ in 0..40 {
            c.send(json!({ "reqId": "l", "op": "list" }));
            let list = c.recv().unwrap();
            let procs = list["processes"].as_array().unwrap();
            if let Some(p) = procs.iter().find(|p| p["id"] == id) {
                if p["exited"] == true {
                    assert_eq!(p["exitCode"], 42);
                    exited = true;
                    break;
                }
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert!(exited);

        thread::sleep(Duration::from_millis(1150));
        c.send(json!({ "reqId": "l2", "op": "list" }));
        let list2 = c.recv().unwrap();
        let procs2 = list2["processes"].as_array().unwrap();
        assert!(procs2.iter().all(|p| p["id"] != id));

        c.send(json!({
            "reqId": "s2",
            "op": "spawn",
            "argv": ["/bin/sh", "-c", "exit 0"],
            "cwd": "/tmp",
            "label": "test-forget"
        }));
        let id2 = c.recv().unwrap()["id"].as_str().unwrap().to_string();
        for _ in 0..40 {
            c.send(json!({ "reqId": "l3", "op": "list" }));
            let list3 = c.recv().unwrap();
            if list3["processes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["id"] == id2 && p["exited"] == true)
            {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        c.send(json!({ "reqId": "f1", "op": "forget", "id": id2 }));
        assert_eq!(c.recv().unwrap()["ok"], true);
        c.send(json!({ "reqId": "l4", "op": "list" }));
        let list4 = c.recv().unwrap();
        assert!(list4["processes"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["id"] != id2));
    }

    #[test]
    fn process_group_signal_kills_child_and_grandchild() {
        let holder = TestHolder::start(64 * 1024, 60, current_euid());
        let mut c = TestClient::connect(&holder.socket_path);
        let pidfile = holder.dir.join("grandchild.pid");
        let cmd = format!(
            "sleep 30 & echo $! > {}; wait",
            pidfile.to_string_lossy()
        );
        c.send(json!({
            "reqId": "s1",
            "op": "spawn",
            "argv": ["/bin/sh", "-c", cmd],
            "cwd": "/tmp",
            "label": "test-pgid"
        }));
        let id = c.recv().unwrap()["id"].as_str().unwrap().to_string();

        let mut grandchild_pid: i32 = 0;
        for _ in 0..60 {
            if let Ok(content) = fs::read_to_string(&pidfile) {
                if let Ok(p) = content.trim().parse::<i32>() {
                    grandchild_pid = p;
                    break;
                }
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert!(grandchild_pid > 0, "grandchild pid file was not written");

        c.send(json!({ "reqId": "k1", "op": "signal", "id": id, "signal": "SIGTERM" }));
        let res = c.recv().unwrap();
        assert_eq!(res["ok"], true);
        assert_eq!(res["signaled"], true);

        let mut dead = false;
        for _ in 0..60 {
            let rc = unsafe { libc::kill(grandchild_pid, 0) };
            if rc != 0 {
                dead = true;
                break;
            }
            // In containers without a PID 1 reaper, a terminated grandchild whose
            // parent shell already exited stays in zombie ('Z') state where
            // kill(pid, 0) still returns 0 even though the process is dead.
            #[cfg(target_os = "linux")]
            if let Ok(stat) = fs::read_to_string(format!("/proc/{grandchild_pid}/stat")) {
                if let Some(after_comm) = stat.rsplit_once(')').map(|(_, rest)| rest.trim_start()) {
                    if after_comm.starts_with('Z') {
                        dead = true;
                        break;
                    }
                }
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert!(dead, "grandchild pid {grandchild_pid} survived process-group SIGTERM");
    }

    #[test]
    fn upgrade_refuses_bad_self_test_and_keeps_running_untouched() {
        let holder = TestHolder::start(64 * 1024, 60, current_euid());
        let mut c = TestClient::connect(&holder.socket_path);

        // Spawn a live child before attempting the failing upgrade.
        c.send(json!({
            "reqId": "s1",
            "op": "spawn",
            "argv": ["/bin/sh", "-c", "echo ALIVE_BEFORE; read x; echo AFTER:$x"],
            "cwd": "/tmp",
            "label": "pa:session:keep-alive"
        }));
        let spawned = c.recv().unwrap();
        assert_eq!(spawned["ok"], true);
        let id = spawned["id"].as_str().unwrap().to_string();
        let pid = spawned["pid"].as_u64().unwrap();

        // Create a failing fake binary script.
        let bad_bin = holder.dir.join("bad-holder");
        fs::write(&bad_bin, "#!/bin/sh\necho 'broken binary' >&2\nexit 1\n").unwrap();
        fs::set_permissions(&bad_bin, Permissions::from_mode(0o755)).unwrap();

        c.send(json!({
            "reqId": "u1",
            "op": "upgrade",
            "binaryPath": bad_bin.to_string_lossy(),
        }));
        let res = c.recv().unwrap();
        assert_eq!(res["ok"], false);
        assert_eq!(res["error"]["code"], "self_test_failed");
        assert!(res["error"]["message"]
            .as_str()
            .unwrap()
            .contains("broken binary"));

        // Holder and child are completely untouched.
        c.send(json!({ "reqId": "l1", "op": "list" }));
        let list = c.recv().unwrap();
        let procs = list["processes"].as_array().unwrap();
        assert_eq!(procs.len(), 1);
        assert_eq!(procs[0]["id"], id);
        assert_eq!(procs[0]["pid"], pid);
        assert_eq!(procs[0]["exited"], false);
    }

    #[test]
    fn compat_protocol_v1_rejects_v2_upgrade_and_shutdown() {
        let holder = TestHolder::start_with_compat(64 * 1024, 60, current_euid(), Some(1));
        let mut c = TestClient::connect(&holder.socket_path);

        c.send(json!({ "reqId": "h1", "op": "hello" }));
        let hello = c.recv().unwrap();
        assert_eq!(hello["ok"], true);
        assert_eq!(hello["protocol"]["min"], 1);
        assert_eq!(hello["protocol"]["max"], 1);
        assert!(hello.get("supportsInPlaceUpgrade").is_none());

        c.send(json!({ "reqId": "u1", "op": "upgrade", "binaryPath": "/bin/true" }));
        let ures = c.recv().unwrap();
        assert_eq!(ures["ok"], false);
        assert_eq!(ures["error"]["code"], "unsupported_op");

        c.send(json!({ "reqId": "sd1", "op": "shutdown", "onlyIfIdle": true }));
        let sres = c.recv().unwrap();
        assert_eq!(sres["ok"], false);
        assert_eq!(sres["error"]["code"], "unsupported_op");
    }

    #[test]
    fn shutdown_only_if_idle_refuses_when_live_processes_exist() {
        let holder = TestHolder::start(64 * 1024, 60, current_euid());
        let mut c = TestClient::connect(&holder.socket_path);

        c.send(json!({
            "reqId": "s1",
            "op": "spawn",
            "argv": ["/bin/sh", "-c", "sleep 10"],
            "cwd": "/tmp",
            "label": "busy"
        }));
        let id = c.recv().unwrap()["id"].as_str().unwrap().to_string();

        c.send(json!({ "reqId": "sd1", "op": "shutdown", "onlyIfIdle": true, "exitCode": 75 }));
        let sres = c.recv().unwrap();
        assert_eq!(sres["ok"], false);
        assert_eq!(sres["error"]["code"], "not_idle");

        // Stop the child so holder becomes idle.
        c.send(json!({ "reqId": "k1", "op": "signal", "id": id, "signal": "SIGKILL" }));
        assert_eq!(c.recv().unwrap()["ok"], true);
        for _ in 0..40 {
            c.send(json!({ "reqId": "l", "op": "list" }));
            let list = c.recv().unwrap();
            if list["processes"][0]["exited"] == true {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }

        c.send(json!({ "reqId": "sd2", "op": "shutdown", "onlyIfIdle": true, "exitCode": 75 }));
        let sres2 = c.recv().unwrap();
        assert_eq!(sres2["ok"], true);
        assert_eq!(sres2["shuttingDown"], true);
        assert_eq!(sres2["exitCode"], 75);
    }

    #[test]
    fn pty_mode_spawns_resizes_writes_and_exits() {
        let holder = TestHolder::start(64 * 1024, 60, current_euid());
        let mut c = TestClient::connect(&holder.socket_path);

        c.send(json!({ "reqId": "h1", "op": "hello" }));
        let hello = c.recv().unwrap();
        assert_eq!(hello["supportsPty"], true);

        c.send(json!({
            "reqId": "s1",
            "op": "spawn",
            "argv": [
                "/bin/sh",
                "-c",
                "stty -echo; echo TTY:$(tty); echo SIZE1:$(stty size); read line; echo SIZE2:$(stty size); echo GOT:$line; exit 0"
            ],
            "cwd": "/tmp",
            "mode": "pty",
            "cols": 95,
            "rows": 31,
            "label": "pa:session:pty-test"
        }));
        let spawned = c.recv().unwrap();
        assert_eq!(spawned["ok"], true);
        let id = spawned["id"].as_str().unwrap().to_string();

        c.send(json!({ "reqId": "a1", "op": "attach", "id": id, "fromSeq": 0 }));
        assert_eq!(c.recv().unwrap()["ok"], true);

        let mut out = String::new();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !out.contains("SIZE1:31 95") && Instant::now() < deadline {
            if let Some(f) = c.recv() {
                if f["type"] == "event" && f["event"] == "output" {
                    let bytes = BASE64.decode(f["data"].as_str().unwrap()).unwrap();
                    out.push_str(&String::from_utf8_lossy(&bytes));
                }
            }
        }
        assert!(out.contains("TTY:/dev/"), "expected real tty device, got: {out}");
        assert!(out.contains("SIZE1:31 95"), "expected initial 31x95 size, got: {out}");

        // Resize the PTY and send input so the shell prints the new size.
        c.send(json!({ "reqId": "r1", "op": "resize", "id": id, "cols": 132, "rows": 44 }));
        let mut resize_ok = false;
        while !resize_ok {
            let f = c.recv().unwrap();
            if f["type"] == "res" && f["reqId"] == "r1" {
                assert_eq!(f["ok"], true);
                assert_eq!(f["cols"], 132);
                assert_eq!(f["rows"], 44);
                resize_ok = true;
            }
        }

        c.send(json!({
            "reqId": "w1",
            "op": "write",
            "id": id,
            "data": BASE64.encode("HELLO_PTY\n"),
        }));

        let mut saw_exit = false;
        let deadline2 = Instant::now() + Duration::from_secs(5);
        while !saw_exit && Instant::now() < deadline2 {
            if let Some(f) = c.recv() {
                if f["type"] == "event" && f["event"] == "output" {
                    let bytes = BASE64.decode(f["data"].as_str().unwrap()).unwrap();
                    out.push_str(&String::from_utf8_lossy(&bytes));
                } else if f["type"] == "event" && f["event"] == "exit" {
                    assert_eq!(f["exitCode"], 0);
                    saw_exit = true;
                }
            }
        }
        assert!(saw_exit, "PTY process should have exited cleanly");
        assert!(out.contains("SIZE2:44 132"), "expected resized 44x132 size, got: {out}");
        assert!(out.contains("GOT:HELLO_PTY"), "expected input echo, got: {out}");
    }
}
