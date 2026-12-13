use crate::cli::HolderConfig;
use crate::log::Logger;
use crate::peercred::{current_euid, is_peer_uid_allowed, peer_uid};
use crate::process::ProcessManager;
use crate::protocol::{
    ClientOp, RequestEnvelope, ServerFrame, HOLDER_PROTOCOL_RANGE, HOLDER_VERSION,
};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde_json::json;
use std::fs::{self, DirBuilder, Permissions};
use std::io::{self, BufRead, BufReader, Write};
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

static UMASK_LOCK: Mutex<()> = Mutex::new(());

pub struct HolderServer {
    socket_path: PathBuf,
    listener: UnixListener,
    manager: Arc<ProcessManager>,
    logger: Logger,
    expected_uid: u32,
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
        prepare_socket_dir(&socket_path)?;
        cleanup_stale_socket(&socket_path)?;

        // Bind under umask 0177 so the socket is born mode 0600 with no race window.
        let listener = {
            let _guard = UMASK_LOCK.lock().unwrap();
            let prev = unsafe { libc::umask(0o177) };
            let res = UnixListener::bind(&socket_path);
            unsafe { libc::umask(prev) };
            res?
        };
        fs::set_permissions(&socket_path, Permissions::from_mode(0o600))?;

        let manager = Arc::new(ProcessManager::new(
            config.buffer_bytes,
            Duration::from_secs(config.exit_retention_secs),
            config.max_processes,
            logger.clone(),
        ));

        logger.info(
            "holder_started",
            json!({
                "version": HOLDER_VERSION,
                "protocolMin": HOLDER_PROTOCOL_RANGE.min,
                "protocolMax": HOLDER_PROTOCOL_RANGE.max,
                "pid": std::process::id(),
                "socket": socket_path.to_string_lossy(),
                "bufferBytes": config.buffer_bytes,
                "exitRetentionSecs": config.exit_retention_secs,
                "maxProcesses": config.max_processes,
            }),
        );

        Ok(Self {
            socket_path,
            listener,
            manager,
            logger,
            expected_uid,
        })
    }

    pub fn socket_path(&self) -> &Path {
        &self.socket_path
    }

    pub fn manager(&self) -> Arc<ProcessManager> {
        Arc::clone(&self.manager)
    }

    pub fn run(&self, shutdown: Arc<AtomicBool>) -> io::Result<()> {
        self.listener.set_nonblocking(true)?;
        loop {
            if shutdown.load(Ordering::Relaxed) {
                break;
            }
            match self.listener.accept() {
                Ok((stream, _addr)) => {
                    let manager = Arc::clone(&self.manager);
                    let logger = self.logger.clone();
                    let expected_uid = self.expected_uid;
                    thread::spawn(move || {
                        handle_connection(stream, manager, logger, expected_uid);
                    });
                }
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(25));
                }
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(err) => {
                    self.logger.error(
                        "accept_error",
                        json!({ "error": err.to_string() }),
                    );
                    thread::sleep(Duration::from_millis(50));
                }
            }
        }

        self.logger.info("holder_stopping", json!({ "pid": std::process::id() }));
        self.manager.shutdown_all(Duration::from_secs(2));
        let _ = fs::remove_file(&self.socket_path);
        self.logger.info("holder_stopped", json!({ "pid": std::process::id() }));
        Ok(())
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
            format!("refusing to use symlink socket directory: {}", parent.display()),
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
    if (meta.mode() & 0o077) != 0 {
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
            format!("another holder is already listening on {}", socket_path.display()),
        )),
        Err(_) => {
            fs::remove_file(socket_path)?;
            Ok(())
        }
    }
}

fn handle_connection(
    stream: UnixStream,
    manager: Arc<ProcessManager>,
    logger: Logger,
    expected_uid: u32,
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
            logger.warn(
                "peer_uid_error",
                json!({ "error": err.to_string() }),
            );
            return;
        }
    }

    let write_stream = match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    };

    let (tx, rx) = mpsc::channel::<ServerFrame>();
    let writer_handle = thread::spawn(move || {
        let mut out = write_stream;
        while let Ok(frame) = rx.recv() {
            if let Ok(mut line) = serde_json::to_string(&frame) {
                line.push('\n');
                if out.write_all(line.as_bytes()).is_err() || out.flush().is_err() {
                    break;
                }
            }
        }
    });

    // Track processes attached by this connection so disconnecting detaches cleanly.
    let mut attachments: Vec<(String, u64)> = Vec::new();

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
                        let _ = tx.send(ServerFrame::err(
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
                        let _ = tx.send(ServerFrame::ok(
                            req_id,
                            json!({
                                "holderVersion": HOLDER_VERSION,
                                "protocol": HOLDER_PROTOCOL_RANGE,
                                "pid": std::process::id(),
                                "processCount": manager.live_process_count(),
                                "maxProcesses": manager.max_processes(),
                                "bufferBytes": manager.buffer_bytes(),
                                "exitRetentionSecs": manager.exit_retention_secs(),
                            }),
                        ));
                    }
                    ClientOp::Spawn {
                        argv,
                        env,
                        cwd,
                        mode,
                        label,
                    } => match manager.spawn(argv, env, cwd, mode, label) {
                        Ok(outcome) => {
                            let _ = tx.send(ServerFrame::ok(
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
                            let _ = tx.send(ServerFrame::err(req_id, err.code, err.message));
                        }
                    },
                    ClientOp::Attach { id, from_seq } => {
                        match manager.attach(&id, from_seq, req_id.clone(), tx.clone()) {
                            Ok(attach_id) => {
                                attachments.push((id, attach_id));
                            }
                            Err(err) => {
                                let _ = tx.send(ServerFrame::err(req_id, err.code, err.message));
                            }
                        }
                    }
                    ClientOp::Write { id, data } => match BASE64.decode(data.as_bytes()) {
                        Ok(bytes) => match manager.write(&id, &bytes) {
                            Ok(n) => {
                                let _ = tx.send(ServerFrame::ok(
                                    req_id,
                                    json!({ "id": id, "bytesWritten": n }),
                                ));
                            }
                            Err(err) => {
                                let _ = tx.send(ServerFrame::err(req_id, err.code, err.message));
                            }
                        },
                        Err(_) => {
                            let _ = tx.send(ServerFrame::err(
                                req_id,
                                "invalid_request",
                                "write data must be valid base64",
                            ));
                        }
                    },
                    ClientOp::Eof { id } => match manager.eof(&id) {
                        Ok(()) => {
                            let _ = tx.send(ServerFrame::ok(req_id, json!({ "id": id })));
                        }
                        Err(err) => {
                            let _ = tx.send(ServerFrame::err(req_id, err.code, err.message));
                        }
                    },
                    ClientOp::Signal { id, signal } => match manager.signal(&id, &signal) {
                        Ok(signaled) => {
                            let _ = tx.send(ServerFrame::ok(
                                req_id,
                                json!({
                                    "id": id,
                                    "signaled": signaled,
                                    "alreadyExited": !signaled,
                                }),
                            ));
                        }
                        Err(err) => {
                            let _ = tx.send(ServerFrame::err(req_id, err.code, err.message));
                        }
                    },
                    ClientOp::List { label_prefix } => {
                        let processes = manager.list(label_prefix.as_deref());
                        let _ = tx.send(ServerFrame::ok(
                            req_id,
                            json!({ "processes": processes }),
                        ));
                    }
                    ClientOp::Forget { id } => match manager.forget(&id) {
                        Ok(()) => {
                            let _ = tx.send(ServerFrame::ok(req_id, json!({ "id": id })));
                        }
                        Err(err) => {
                            let _ = tx.send(ServerFrame::err(req_id, err.code, err.message));
                        }
                    },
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
        assert_eq!(hello["protocol"]["min"], 1);
        assert_eq!(hello["protocol"]["max"], 1);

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
        // Write multiple distinct chunks with short pauses so the pipe reader
        // receives separate chunks and definitely evicts early ones past 256 B.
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

        // Wait for exit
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

        // Wait past 1s exit retention -> process automatically pruned
        thread::sleep(Duration::from_millis(1150));
        c.send(json!({ "reqId": "l2", "op": "list" }));
        let list2 = c.recv().unwrap();
        let procs2 = list2["processes"].as_array().unwrap();
        assert!(procs2.iter().all(|p| p["id"] != id));

        // Also test explicit forget on an exited process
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

        // Wait for grandchild pid file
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
        assert!(grandchild_pid > 0, "grandchild pid should be recorded");
        assert_eq!(unsafe { libc::kill(grandchild_pid, 0) }, 0);

        // Signal the process group via holder
        c.send(json!({ "reqId": "sig", "op": "signal", "id": id, "signal": "SIGTERM" }));
        let sig_res = c.recv().unwrap();
        assert_eq!(sig_res["ok"], true);
        assert_eq!(sig_res["signaled"], true);

        // Both child and grandchild must die
        let mut grandchild_dead = false;
        for _ in 0..60 {
            if unsafe { libc::kill(grandchild_pid, 0) } != 0 {
                grandchild_dead = true;
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert!(grandchild_dead, "grandchild in process group must be terminated");
    }
}
