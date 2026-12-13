use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde_json::{json, Value};
use std::fs::{self, Permissions};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::{Duration, Instant};

static COUNTER: AtomicUsize = AtomicUsize::new(1);

fn holder_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_pa-holder"))
}

struct SpawnedHolder {
    dir: PathBuf,
    socket_path: PathBuf,
    child: Child,
}

impl SpawnedHolder {
    fn start() -> Self {
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "pa-holder-upgrade-it-{}-{}",
            std::process::id(),
            n
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let socket_path = dir.join("holder.sock");

        let child = Command::new(holder_bin())
            .args([
                "--socket",
                socket_path.to_str().unwrap(),
                "--log-level",
                "debug",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn pa-holder");

        wait_for_hello(&socket_path, Duration::from_secs(5));
        Self {
            dir,
            socket_path,
            child,
        }
    }
}

impl Drop for SpawnedHolder {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = fs::remove_dir_all(&self.dir);
    }
}

struct Client {
    reader: BufReader<UnixStream>,
    writer: UnixStream,
}

impl Client {
    fn connect(path: &Path) -> Self {
        let stream = UnixStream::connect(path).expect("connect");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("set_read_timeout");
        let writer = stream.try_clone().expect("clone");
        Self {
            reader: BufReader::new(stream),
            writer,
        }
    }

    fn send(&mut self, value: Value) {
        let mut s = serde_json::to_string(&value).unwrap();
        s.push('\n');
        self.writer.write_all(s.as_bytes()).unwrap();
        self.writer.flush().unwrap();
    }

    fn recv(&mut self) -> Option<Value> {
        let mut line = String::new();
        match self.reader.read_line(&mut line) {
            Ok(0) => None,
            Ok(_) => Some(serde_json::from_str(line.trim()).unwrap()),
            Err(_) => None,
        }
    }
}

fn wait_for_hello(socket_path: &Path, timeout: Duration) -> Value {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Ok(stream) = UnixStream::connect(socket_path) {
            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
            if let Ok(writer) = stream.try_clone() {
                let mut c = Client {
                    reader: BufReader::new(stream),
                    writer,
                };
                c.send(json!({ "reqId": "hello", "op": "hello" }));
                if let Some(res) = c.recv() {
                    if res["ok"] == true {
                        return res;
                    }
                }
            }
        }
        thread::sleep(Duration::from_millis(25));
    }
    panic!("timed out waiting for holder hello on {}", socket_path.display());
}

#[test]
fn in_place_execve_upgrade_preserves_pid_live_children_output_seqs_and_exit_records() {
    let holder = SpawnedHolder::start();
    let mut c = Client::connect(&holder.socket_path);

    c.send(json!({ "reqId": "h0", "op": "hello" }));
    let hello_before = c.recv().unwrap();
    let holder_pid = hello_before["pid"].as_u64().unwrap();
    assert_eq!(hello_before["supportsInPlaceUpgrade"], true);

    // 1. Spawn a live pipe child that prints pre-upgrade output and waits on stdin.
    c.send(json!({
        "reqId": "s1",
        "op": "spawn",
        "argv": [
            "/bin/sh",
            "-c",
            "echo PRE_UPGRADE_LINE_1; echo PRE_ERR_1 >&2; read line; echo POST_UPGRADE_GOT:$line; exit 0"
        ],
        "cwd": "/tmp",
        "label": "pa:session:live-1"
    }));
    let s1 = c.recv().unwrap();
    assert_eq!(s1["ok"], true);
    let live_id = s1["id"].as_str().unwrap().to_string();
    let live_pid = s1["pid"].as_u64().unwrap();

    // 2. Spawn a second child that exits before upgrade so we verify exit records survive too.
    c.send(json!({
        "reqId": "s2",
        "op": "spawn",
        "argv": ["/bin/sh", "-c", "echo EXITED_OUTPUT; exit 7"],
        "cwd": "/tmp",
        "label": "pa:session:exited-1"
    }));
    let s2 = c.recv().unwrap();
    let exited_id = s2["id"].as_str().unwrap().to_string();

    // Wait until live child has emitted its initial lines and exited child has exited.
    let mut ready = false;
    for _ in 0..80 {
        c.send(json!({ "reqId": "l", "op": "list" }));
        let list = c.recv().unwrap();
        let procs = list["processes"].as_array().unwrap();
        let live_ok = procs
            .iter()
            .any(|p| p["id"] == live_id && p["seq"].as_u64().unwrap() >= 1 && p["exited"] == false);
        let exited_ok = procs
            .iter()
            .any(|p| p["id"] == exited_id && p["exited"] == true && p["exitCode"] == 7);
        if live_ok && exited_ok {
            ready = true;
            break;
        }
        thread::sleep(Duration::from_millis(25));
    }
    assert!(ready, "children did not reach expected pre-upgrade state");

    // Copy the compiled pa-holder binary to a distinct path to simulate a newer binary on disk.
    let new_bin = holder.dir.join("pa-holder-new");
    fs::copy(holder_bin(), &new_bin).unwrap();
    fs::set_permissions(&new_bin, Permissions::from_mode(0o755)).unwrap();

    // Trigger in-place execve upgrade!
    c.send(json!({
        "reqId": "u1",
        "op": "upgrade",
        "binaryPath": new_bin.to_str().unwrap(),
    }));
    let starting = c.recv().unwrap();
    assert_eq!(starting["type"], "event");
    assert_eq!(starting["event"], "upgrade_starting");
    assert_eq!(starting["processCount"], 1);
    // Socket closes atomically when execve succeeds (FD_CLOEXEC).
    assert!(c.recv().is_none(), "old client socket should close on execve");

    // Reconnect to the upgraded holder and verify same PID + lastUpgrade!
    let hello_after = wait_for_hello(&holder.socket_path, Duration::from_secs(5));
    assert_eq!(hello_after["pid"].as_u64().unwrap(), holder_pid);
    assert_eq!(hello_after["processCount"].as_u64().unwrap(), 1);
    assert_eq!(hello_after["lastUpgrade"]["processesKept"].as_u64().unwrap(), 1);

    // Verify both live and exited records survived intact with exact same child PID & labels.
    let mut c2 = Client::connect(&holder.socket_path);
    c2.send(json!({ "reqId": "l2", "op": "list" }));
    let list_after = c2.recv().unwrap();
    let procs = list_after["processes"].as_array().unwrap();
    let live_row = procs.iter().find(|p| p["id"] == live_id).expect("live child preserved");
    assert_eq!(live_row["pid"].as_u64().unwrap(), live_pid);
    assert_eq!(live_row["label"], "pa:session:live-1");
    assert_eq!(live_row["exited"], false);

    let exited_row = procs.iter().find(|p| p["id"] == exited_id).expect("exited child preserved");
    assert_eq!(exited_row["label"], "pa:session:exited-1");
    assert_eq!(exited_row["exited"], true);
    assert_eq!(exited_row["exitCode"], 7);

    // Attach to the live child from seq 0: verify pre-upgrade stdout + stderr survived!
    c2.send(json!({ "reqId": "a1", "op": "attach", "id": live_id, "fromSeq": 0 }));
    let attach_res = c2.recv().unwrap();
    assert_eq!(attach_res["ok"], true);
    assert_eq!(attach_res["pid"].as_u64().unwrap(), live_pid);

    let mut replayed = String::new();
    let mut last_seq = 0u64;
    loop {
        let f = c2.recv().unwrap();
        if f["type"] == "event" && f["event"] == "output" {
            let bytes = BASE64.decode(f["data"].as_str().unwrap()).unwrap();
            replayed.push_str(&String::from_utf8_lossy(&bytes));
            let s = f["seq"].as_u64().unwrap();
            assert!(s > last_seq, "seqs must remain strictly increasing");
            last_seq = s;
        } else if f["type"] == "event" && f["event"] == "replay_end" {
            break;
        }
    }
    assert!(replayed.contains("PRE_UPGRADE_LINE_1"));
    assert!(replayed.contains("PRE_ERR_1"));

    // Write to stdin of the preserved live child -> must receive live post-upgrade output & exit!
    c2.send(json!({
        "reqId": "w1",
        "op": "write",
        "id": live_id,
        "data": BASE64.encode("HELLO_AFTER_EXECVE\n"),
    }));
    let mut live_out = String::new();
    let mut saw_exit = false;
    while !saw_exit {
        let f = c2.recv().unwrap();
        if f["type"] == "event" && f["event"] == "output" {
            let bytes = BASE64.decode(f["data"].as_str().unwrap()).unwrap();
            live_out.push_str(&String::from_utf8_lossy(&bytes));
            let s = f["seq"].as_u64().unwrap();
            assert!(s > last_seq, "post-upgrade seq must continue strictly after pre-upgrade seq");
            last_seq = s;
        } else if f["type"] == "event" && f["event"] == "exit" {
            assert_eq!(f["exitCode"], 0);
            saw_exit = true;
        }
    }
    assert!(live_out.contains("POST_UPGRADE_GOT:HELLO_AFTER_EXECVE"));
}

#[test]
fn execve_failure_after_self_test_leaves_old_holder_and_children_untouched() {
    let holder = SpawnedHolder::start();
    let mut c = Client::connect(&holder.socket_path);

    c.send(json!({ "reqId": "h0", "op": "hello" }));
    let holder_pid = c.recv().unwrap()["pid"].as_u64().unwrap();

    // Spawn a live child to verify it stays alive and responsive after failed execve.
    c.send(json!({
        "reqId": "s1",
        "op": "spawn",
        "argv": ["/bin/sh", "-c", "read line; echo STILL_ALIVE:$line"],
        "cwd": "/tmp",
        "label": "pa:session:survives-execve-fail"
    }));
    let s1 = c.recv().unwrap();
    let live_id = s1["id"].as_str().unwrap().to_string();
    let live_pid = s1["pid"].as_u64().unwrap();

    // Create a self-deleting script: passes --self-test, then deletes itself so execve fails ENOENT!
    let vanishing = holder.dir.join("vanishing-holder");
    let script = format!(
        "#!/bin/sh\nrm -f \"{}\"\nprintf '{{\"ok\":true,\"holderVersion\":\"9.9.9\",\"protocol\":{{\"min\":1,\"max\":2}},\"stateVersionMin\":1,\"stateVersionMax\":1,\"inPlaceUpgradeSupported\":true}}\\n'\n",
        vanishing.to_string_lossy()
    );
    fs::write(&vanishing, script).unwrap();
    fs::set_permissions(&vanishing, Permissions::from_mode(0o755)).unwrap();

    c.send(json!({
        "reqId": "u1",
        "op": "upgrade",
        "binaryPath": vanishing.to_str().unwrap(),
    }));
    let starting = c.recv().unwrap();
    assert_eq!(starting["event"], "upgrade_starting");

    let err_res = c.recv().unwrap();
    assert_eq!(err_res["type"], "res");
    assert_eq!(err_res["ok"], false);
    assert_eq!(err_res["error"]["code"], "execve_failed");

    // Old holder is still alive on the exact same PID and connection!
    c.send(json!({ "reqId": "h1", "op": "hello" }));
    let hello_after = c.recv().unwrap();
    assert_eq!(hello_after["ok"], true);
    assert_eq!(hello_after["pid"].as_u64().unwrap(), holder_pid);

    // Live child still works normally (I/O and reaper threads resumed!).
    c.send(json!({ "reqId": "a1", "op": "attach", "id": live_id, "fromSeq": 0 }));
    assert_eq!(c.recv().unwrap()["pid"].as_u64().unwrap(), live_pid);
    assert_eq!(c.recv().unwrap()["event"], "replay_end");

    c.send(json!({
        "reqId": "w1",
        "op": "write",
        "id": live_id,
        "data": BASE64.encode("PING\n"),
    }));
    let mut out = String::new();
    let mut saw_exit = false;
    while !saw_exit {
        let f = c.recv().unwrap();
        if f["type"] == "event" && f["event"] == "output" {
            let bytes = BASE64.decode(f["data"].as_str().unwrap()).unwrap();
            out.push_str(&String::from_utf8_lossy(&bytes));
        } else if f["type"] == "event" && f["event"] == "exit" {
            saw_exit = true;
        }
    }
    assert!(out.contains("STILL_ALIVE:PING"));
}

#[test]
fn handoff_import_failure_starts_cleanly_with_empty_process_table() {
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "pa-holder-corrupt-it-{}-{}",
        std::process::id(),
        n
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let socket_path = dir.join("holder.sock");

    // Create a memory fd containing invalid JSON and clear FD_CLOEXEC so child inherits it.
    let bad_fd = pa_holder::handoff::create_memory_state_fd(b"{not valid json!!!")
        .expect("create memfd");
    pa_holder::handoff::set_cloexec(bad_fd, false).expect("clear cloexec");

    let mut child = Command::new(holder_bin())
        .args([
            "--socket",
            socket_path.to_str().unwrap(),
            "--handoff-fd",
            &bad_fd.to_string(),
            "--log-level",
            "debug",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn pa-holder with bad handoff fd");

    unsafe { libc::close(bad_fd) };

    let hello = wait_for_hello(&socket_path, Duration::from_secs(5));
    assert_eq!(hello["ok"], true);
    assert_eq!(hello["processCount"], 0);

    let _ = child.kill();
    let _ = child.wait();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn in_place_execve_upgrade_preserves_live_pty_child_and_resize_and_image_version() {
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "pa-holder-pty-upgrade-it-{}-{}",
        std::process::id(),
        n
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let socket_path = dir.join("holder.sock");

    let mut child = Command::new(holder_bin())
        .args([
            "--socket",
            socket_path.to_str().unwrap(),
            "--image-version",
            "1.2.0",
            "--log-level",
            "debug",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn pa-holder");

    let hello_before = wait_for_hello(&socket_path, Duration::from_secs(5));
    let holder_pid = hello_before["pid"].as_u64().unwrap();
    assert_eq!(hello_before["supportsPty"], true);
    assert_eq!(hello_before["runnerImageVersion"], "1.2.0");

    let mut c = Client::connect(&socket_path);
    c.send(json!({
        "reqId": "s1",
        "op": "spawn",
        "argv": [
            "/bin/sh",
            "-c",
            "stty -echo; echo PTY_BEFORE:$(stty size); read line; echo PTY_AFTER:$(stty size):$line; exit 0"
        ],
        "cwd": "/tmp",
        "mode": "pty",
        "cols": 88,
        "rows": 26,
        "label": "pa:session:pty-upgrade-1"
    }));
    let s1 = c.recv().unwrap();
    assert_eq!(s1["ok"], true);
    let pty_id = s1["id"].as_str().unwrap().to_string();
    let pty_pid = s1["pid"].as_u64().unwrap();

    // Wait for pre-upgrade output to be buffered.
    let mut ready = false;
    for _ in 0..80 {
        c.send(json!({ "reqId": "l", "op": "list" }));
        let list = c.recv().unwrap();
        let procs = list["processes"].as_array().unwrap();
        if procs
            .iter()
            .any(|p| p["id"] == pty_id && p["mode"] == "pty" && p["seq"].as_u64().unwrap() >= 1 && p["exited"] == false)
        {
            ready = true;
            break;
        }
        thread::sleep(Duration::from_millis(25));
    }
    assert!(ready, "PTY child did not emit initial output before upgrade");

    let new_bin = dir.join("pa-holder-new");
    fs::copy(holder_bin(), &new_bin).unwrap();
    fs::set_permissions(&new_bin, Permissions::from_mode(0o700)).unwrap();

    c.send(json!({
        "reqId": "u1",
        "op": "upgrade",
        "binaryPath": new_bin.to_str().unwrap(),
    }));
    let starting = c.recv().unwrap();
    assert_eq!(starting["event"], "upgrade_starting");
    assert_eq!(starting["processCount"], 1);
    assert!(c.recv().is_none(), "client socket closes on execve");

    let hello_after = wait_for_hello(&socket_path, Duration::from_secs(5));
    assert_eq!(hello_after["pid"].as_u64().unwrap(), holder_pid);
    assert_eq!(hello_after["processCount"].as_u64().unwrap(), 1);
    assert_eq!(hello_after["runnerImageVersion"], "1.2.0");

    // Reattach, verify pre-upgrade PTY output, resize PTY after execve, write input, verify exit!
    let mut c2 = Client::connect(&socket_path);
    c2.send(json!({ "reqId": "a1", "op": "attach", "id": pty_id, "fromSeq": 0 }));
    let ares = c2.recv().unwrap();
    assert_eq!(ares["ok"], true);
    assert_eq!(ares["pid"].as_u64().unwrap(), pty_pid);

    let mut replayed = String::new();
    loop {
        let f = c2.recv().unwrap();
        if f["type"] == "event" && f["event"] == "output" {
            let bytes = BASE64.decode(f["data"].as_str().unwrap()).unwrap();
            replayed.push_str(&String::from_utf8_lossy(&bytes));
        } else if f["type"] == "event" && f["event"] == "replay_end" {
            break;
        }
    }
    assert!(replayed.contains("PTY_BEFORE:26 88"), "replayed: {replayed}");

    // Resize after handoff -> verifies PTY master fd survived execve!
    c2.send(json!({ "reqId": "r1", "op": "resize", "id": pty_id, "cols": 110, "rows": 35 }));
    let rres = c2.recv().unwrap();
    assert_eq!(rres["ok"], true);

    c2.send(json!({
        "reqId": "w1",
        "op": "write",
        "id": pty_id,
        "data": BASE64.encode("SURVIVED\n"),
    }));

    let mut live_out = String::new();
    let mut saw_exit = false;
    while !saw_exit {
        let f = c2.recv().unwrap();
        if f["type"] == "event" && f["event"] == "output" {
            let bytes = BASE64.decode(f["data"].as_str().unwrap()).unwrap();
            live_out.push_str(&String::from_utf8_lossy(&bytes));
        } else if f["type"] == "event" && f["event"] == "exit" {
            assert_eq!(f["exitCode"], 0);
            saw_exit = true;
        }
    }
    assert!(live_out.contains("PTY_AFTER:35 110:SURVIVED"), "live_out: {live_out}");

    let _ = child.kill();
    let _ = child.wait();
    let _ = fs::remove_dir_all(&dir);
}
