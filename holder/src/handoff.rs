use crate::buffer::{Chunk, RingBuffer};
use crate::peercred::current_euid;
use crate::protocol::{
    OutputStream, ProtocolRange, SpawnMode, HOLDER_PROTOCOL_RANGE, HOLDER_VERSION,
};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::ffi::CString;
use std::fs;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::io::RawFd;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Versioned in-memory state handoff schema passed across `execve`.
/// Increment only with backwards-compatible deserialization support.
pub const HANDOFF_STATE_VERSION_MIN: u32 = 1;
pub const HANDOFF_STATE_VERSION_MAX: u32 = 1;
pub const HANDOFF_STATE_VERSION: u32 = 1;

/// Hard upper bound on serialized handoff payload read back from memory fd (512 MiB).
const MAX_HANDOFF_BYTES: usize = 512 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfTestReport {
    pub ok: bool,
    pub holder_version: String,
    pub protocol: ProtocolRange,
    pub state_version_min: u32,
    pub state_version_max: u32,
    pub in_place_upgrade_supported: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffChunk {
    pub seq: u64,
    pub stream: OutputStream,
    pub data_b64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffRingBuffer {
    pub max_bytes: usize,
    pub last_seq: u64,
    pub dropped_chunks: u64,
    pub dropped_bytes: u64,
    pub chunks: Vec<HandoffChunk>,
}

impl HandoffRingBuffer {
    pub fn from_ring_buffer(buf: &RingBuffer) -> Self {
        let chunks = buf
            .chunks_iter()
            .map(|c| HandoffChunk {
                seq: c.seq,
                stream: c.stream,
                data_b64: BASE64.encode(&c.data),
            })
            .collect();
        Self {
            max_bytes: buf.max_bytes(),
            last_seq: buf.last_seq(),
            dropped_chunks: buf.dropped_chunks(),
            dropped_bytes: buf.dropped_bytes(),
            chunks,
        }
    }

    pub fn into_ring_buffer(self) -> io::Result<RingBuffer> {
        let mut decoded = Vec::with_capacity(self.chunks.len());
        for c in self.chunks {
            let data = BASE64.decode(c.data_b64.as_bytes()).map_err(|err| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("invalid base64 chunk in handoff state: {err}"),
                )
            })?;
            decoded.push(Chunk {
                seq: c.seq,
                stream: c.stream,
                data,
            });
        }
        Ok(RingBuffer::from_parts(
            self.max_bytes.max(1024),
            decoded,
            self.last_seq,
            self.dropped_chunks,
            self.dropped_bytes,
        ))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffProcess {
    pub id: String,
    pub label: Option<String>,
    pub pid: u32,
    pub started_at_ms: u64,
    #[serde(default)]
    pub mode: SpawnMode,
    #[serde(default)]
    pub pty_fd: Option<i32>,
    #[serde(default)]
    pub cols: Option<u16>,
    #[serde(default)]
    pub rows: Option<u16>,
    pub stdin_fd: Option<i32>,
    pub stdout_fd: Option<i32>,
    pub stderr_fd: Option<i32>,
    pub exited: bool,
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    pub exited_at_ms: Option<u64>,
    pub buffer: HandoffRingBuffer,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffState {
    pub state_version: u32,
    pub from_version: String,
    pub listener_fd: Option<i32>,
    pub run_nonce: u64,
    pub next_proc_seq: u64,
    pub next_attach_id: u64,
    pub buffer_bytes: usize,
    pub exit_retention_secs: u64,
    pub max_processes: usize,
    pub processes: Vec<HandoffProcess>,
}

/// Sets or clears `FD_CLOEXEC` on an open file descriptor.
pub fn set_cloexec(fd: RawFd, cloexec: bool) -> io::Result<()> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    let next = if cloexec {
        flags | libc::FD_CLOEXEC
    } else {
        flags & !libc::FD_CLOEXEC
    };
    if unsafe { libc::fcntl(fd, libc::F_SETFD, next) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Sets or clears `O_NONBLOCK` on an open file descriptor.
pub fn set_nonblocking(fd: RawFd, nonblocking: bool) -> io::Result<()> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    let next = if nonblocking {
        flags | libc::O_NONBLOCK
    } else {
        flags & !libc::O_NONBLOCK
    };
    if unsafe { libc::fcntl(fd, libc::F_SETFL, next) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Creates a strictly memory-only file descriptor holding `bytes` (never touches disk).
///
/// - Linux: `memfd_create("pa-holder-state", MFD_CLOEXEC)` written and rewound to offset 0.
/// - macOS: unlinked POSIX shared memory (`shm_open` + immediate `shm_unlink` + `ftruncate` + `mmap`).
///   Cannot be compiled/tested on Linux CI; platform-gated with `#[cfg(target_os = "macos")]`.
#[cfg(target_os = "linux")]
pub fn create_memory_state_fd(bytes: &[u8]) -> io::Result<RawFd> {
    let name = CString::new("pa-holder-state").expect("static cstring");
    let fd = unsafe { libc::memfd_create(name.as_ptr(), libc::MFD_CLOEXEC) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let mut written = 0usize;
    while written < bytes.len() {
        let rc = unsafe {
            libc::write(
                fd,
                bytes[written..].as_ptr().cast::<libc::c_void>(),
                bytes.len() - written,
            )
        };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            unsafe { libc::close(fd) };
            return Err(err);
        }
        written += rc as usize;
    }
    if unsafe { libc::lseek(fd, 0, libc::SEEK_SET) } < 0 {
        let err = io::Error::last_os_error();
        unsafe { libc::close(fd) };
        return Err(err);
    }
    Ok(fd)
}

#[cfg(target_os = "linux")]
pub fn read_memory_state_fd(fd: RawFd) -> io::Result<Vec<u8>> {
    if unsafe { libc::lseek(fd, 0, libc::SEEK_SET) } < 0 {
        let err = io::Error::last_os_error();
        unsafe { libc::close(fd) };
        return Err(err);
    }
    let mut out = Vec::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let rc = unsafe { libc::read(fd, buf.as_mut_ptr().cast::<libc::c_void>(), buf.len()) };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            unsafe { libc::close(fd) };
            return Err(err);
        }
        if rc == 0 {
            break;
        }
        let n = rc as usize;
        if out.len().saturating_add(n) > MAX_HANDOFF_BYTES {
            unsafe { libc::close(fd) };
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "handoff state exceeds maximum allowed size",
            ));
        }
        out.extend_from_slice(&buf[..n]);
    }
    unsafe { libc::close(fd) };
    Ok(out)
}

#[cfg(target_os = "macos")]
pub fn create_memory_state_fd(bytes: &[u8]) -> io::Result<RawFd> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SHM_SEQ: AtomicU64 = AtomicU64::new(1);

    if bytes.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "handoff state cannot be empty",
        ));
    }

    // macOS PSHMNAMLEN is 31 chars including leading '/'.
    let seq = SHM_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let name_str = format!("/pah-{pid:x}-{seq:x}");
    let c_name = CString::new(name_str).map_err(|_| {
        io::Error::new(io::ErrorKind::InvalidInput, "invalid shm name")
    })?;

    let fd = unsafe {
        libc::shm_open(
            c_name.as_ptr(),
            libc::O_RDWR | libc::O_CREAT | libc::O_EXCL,
            0o600 as libc::c_uint,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // Unlink immediately so the object has no visible namespace entry and is
    // reclaimed by XNU as soon as the fd closes.
    unsafe {
        libc::shm_unlink(c_name.as_ptr());
    }
    if let Err(err) = set_cloexec(fd, true) {
        unsafe { libc::close(fd) };
        return Err(err);
    }
    if unsafe { libc::ftruncate(fd, bytes.len() as libc::off_t) } < 0 {
        let err = io::Error::last_os_error();
        unsafe { libc::close(fd) };
        return Err(err);
    }
    let ptr = unsafe {
        libc::mmap(
            std::ptr::null_mut(),
            bytes.len(),
            libc::PROT_READ | libc::PROT_WRITE,
            libc::MAP_SHARED,
            fd,
            0,
        )
    };
    if ptr == libc::MAP_FAILED {
        let err = io::Error::last_os_error();
        unsafe { libc::close(fd) };
        return Err(err);
    }
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr.cast::<u8>(), bytes.len());
        libc::munmap(ptr, bytes.len());
    }
    Ok(fd)
}

#[cfg(target_os = "macos")]
pub fn read_memory_state_fd(fd: RawFd) -> io::Result<Vec<u8>> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } < 0 {
        let err = io::Error::last_os_error();
        unsafe { libc::close(fd) };
        return Err(err);
    }
    if st.st_size <= 0 {
        unsafe { libc::close(fd) };
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "handoff shm fd is empty",
        ));
    }
    let size = st.st_size as usize;
    if size > MAX_HANDOFF_BYTES {
        unsafe { libc::close(fd) };
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "handoff state exceeds maximum allowed size",
        ));
    }
    let ptr = unsafe {
        libc::mmap(
            std::ptr::null_mut(),
            size,
            libc::PROT_READ,
            libc::MAP_SHARED,
            fd,
            0,
        )
    };
    if ptr == libc::MAP_FAILED {
        let err = io::Error::last_os_error();
        unsafe { libc::close(fd) };
        return Err(err);
    }
    let mut out = vec![0u8; size];
    unsafe {
        std::ptr::copy_nonoverlapping(ptr.cast::<u8>(), out.as_mut_ptr(), size);
        libc::munmap(ptr, size);
        libc::close(fd);
    }
    // XNU rounds a POSIX shm object's size up to a whole page on `ftruncate`,
    // so `st_size` is the page-rounded size and the tail is zero-filled. Found
    // on a real Mac: every self-test failed with serde_json "trailing
    // characters", and `is_in_place_upgrade_supported` always said no. Trimming
    // trailing NULs (rather than adding a length prefix) keeps the format that
    // 0.3.0 writes readable, and is unambiguous because the payload is JSON,
    // where serde_json always escapes a NUL byte inside a string.
    while out.last() == Some(&0) {
        out.pop();
    }
    if out.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "handoff shm fd is empty",
        ));
    }
    Ok(out)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn create_memory_state_fd(_bytes: &[u8]) -> io::Result<RawFd> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "in-place memory handoff is only supported on Linux and macOS",
    ))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn read_memory_state_fd(fd: RawFd) -> io::Result<Vec<u8>> {
    unsafe { libc::close(fd) };
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "in-place memory handoff is only supported on Linux and macOS",
    ))
}

/// Checks whether memory-only handoff fds work in this runtime environment.
pub fn is_in_place_upgrade_supported() -> bool {
    match create_memory_state_fd(b"pa-holder-probe") {
        Ok(fd) => matches!(read_memory_state_fd(fd), Ok(b) if b == b"pa-holder-probe"),
        Err(_) => false,
    }
}

/// Runs `pa-holder --self-test` in the current process to prove serialization,
/// deserialization, and anonymous memory-only handoff fd support work.
pub fn run_local_self_test() -> Result<SelfTestReport, String> {
    let sample = HandoffState {
        state_version: HANDOFF_STATE_VERSION,
        from_version: HOLDER_VERSION.to_string(),
        listener_fd: None,
        run_nonce: 42,
        next_proc_seq: 2,
        next_attach_id: 3,
        buffer_bytes: 65536,
        exit_retention_secs: 3600,
        max_processes: 16,
        processes: vec![HandoffProcess {
            id: "hproc-selftest-1".to_string(),
            label: Some("pa:selftest".to_string()),
            pid: std::process::id(),
            started_at_ms: 1_700_000_000_000,
            mode: SpawnMode::Pipe,
            pty_fd: None,
            cols: None,
            rows: None,
            stdin_fd: None,
            stdout_fd: None,
            stderr_fd: None,
            exited: true,
            exit_code: Some(0),
            signal: None,
            exited_at_ms: Some(1_700_000_000_500),
            buffer: HandoffRingBuffer {
                max_bytes: 65536,
                last_seq: 1,
                dropped_chunks: 0,
                dropped_bytes: 0,
                chunks: vec![HandoffChunk {
                    seq: 1,
                    stream: OutputStream::Stdout,
                    data_b64: BASE64.encode(b"selftest"),
                }],
            },
        }],
    };

    let encoded = serde_json::to_vec(&sample)
        .map_err(|e| format!("failed serializing sample handoff state: {e}"))?;

    let memfd_ok = match create_memory_state_fd(&encoded) {
        Ok(fd) => {
            let decoded_bytes = read_memory_state_fd(fd)
                .map_err(|e| format!("failed reading memory handoff fd: {e}"))?;
            let parsed: HandoffState = serde_json::from_slice(&decoded_bytes)
                .map_err(|e| format!("failed parsing sample handoff state: {e}"))?;
            if parsed.state_version != HANDOFF_STATE_VERSION || parsed.processes.len() != 1 {
                return Err("handoff state round-trip mismatch".to_string());
            }
            let rb = parsed.processes[0]
                .buffer
                .clone()
                .into_ring_buffer()
                .map_err(|e| format!("failed restoring ring buffer: {e}"))?;
            if rb.last_seq() != 1 {
                return Err("ring buffer seq round-trip mismatch".to_string());
            }
            true
        }
        Err(err) => {
            return Err(format!("memory-only handoff fd unavailable: {err}"));
        }
    };

    Ok(SelfTestReport {
        ok: true,
        holder_version: HOLDER_VERSION.to_string(),
        protocol: HOLDER_PROTOCOL_RANGE,
        state_version_min: HANDOFF_STATE_VERSION_MIN,
        state_version_max: HANDOFF_STATE_VERSION_MAX,
        in_place_upgrade_supported: memfd_ok,
    })
}

/// Validates `binary_path` and executes `binary_path --self-test` as a separate
/// child process before touching any live state or fds.
pub fn verify_new_binary_self_test(
    binary_path: &Path,
    timeout: Duration,
) -> Result<SelfTestReport, (&'static str, String)> {
    if !binary_path.is_absolute() {
        return Err((
            "invalid_binary",
            format!(
                "upgrade binaryPath must be an absolute path: {}",
                binary_path.display()
            ),
        ));
    }
    // PA-293: Strictly verify upgrade binary ownership and permissions without
    // following symlinks: must be a regular file owned by this holder's uid,
    // not group/world-writable, and executable.
    let meta = fs::symlink_metadata(binary_path).map_err(|err| {
        (
            "invalid_binary",
            format!(
                "upgrade binary not accessible at {}: {err}",
                binary_path.display()
            ),
        )
    })?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err((
            "invalid_binary",
            format!(
                "upgrade binary must be a regular file (not a symlink): {}",
                binary_path.display()
            ),
        ));
    }
    let expected_uid = current_euid();
    if meta.uid() != expected_uid {
        return Err((
            "invalid_binary",
            format!(
                "upgrade binary {} is owned by uid {}, expected {}",
                binary_path.display(),
                meta.uid(),
                expected_uid
            ),
        ));
    }
    let mode = meta.permissions().mode();
    if (mode & 0o022) != 0 {
        return Err((
            "invalid_binary",
            format!(
                "upgrade binary must not be group- or world-writable (mode {:04o}): {}",
                mode & 0o7777,
                binary_path.display()
            ),
        ));
    }
    if (mode & 0o111) == 0 {
        return Err((
            "invalid_binary",
            format!("upgrade binary is not executable: {}", binary_path.display()),
        ));
    }

    let mut child = Command::new(binary_path)
        .arg("--self-test")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| {
            (
                "self_test_failed",
                format!("failed to spawn new holder for --self-test: {err}"),
            )
        })?;

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err((
                        "self_test_failed",
                        format!(
                            "new holder --self-test timed out after {}ms",
                            timeout.as_millis()
                        ),
                    ));
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err((
                    "self_test_failed",
                    format!("error waiting for --self-test: {err}"),
                ));
            }
        }
    }

    let output = child.wait_with_output().map_err(|err| {
        (
            "self_test_failed",
            format!("failed reading --self-test output: {err}"),
        )
    })?;

    if !output.status.success() {
        let stderr_summary = String::from_utf8_lossy(&output.stderr)
            .trim()
            .chars()
            .take(240)
            .collect::<String>();
        let detail = if stderr_summary.is_empty() {
            format!("exit status {}", output.status)
        } else {
            format!("exit status {}: {stderr_summary}", output.status)
        };
        return Err((
            "self_test_failed",
            format!("new holder --self-test failed ({detail})"),
        ));
    }

    let stdout_text = String::from_utf8_lossy(&output.stdout);
    let report: SelfTestReport = serde_json::from_str(stdout_text.trim()).map_err(|err| {
        (
            "self_test_failed",
            format!("new holder --self-test returned invalid JSON: {err}"),
        )
    })?;

    if !report.ok {
        return Err((
            "self_test_failed",
            "new holder --self-test reported ok=false".to_string(),
        ));
    }
    if !report.in_place_upgrade_supported {
        return Err((
            "in_place_unavailable",
            "new holder reported in-place upgrade unsupported".to_string(),
        ));
    }
    if HANDOFF_STATE_VERSION < report.state_version_min
        || HANDOFF_STATE_VERSION > report.state_version_max
    {
        return Err((
            "self_test_failed",
            format!(
                "handoff state v{} incompatible with new holder state range v{}..=v{}",
                HANDOFF_STATE_VERSION, report.state_version_min, report.state_version_max
            ),
        ));
    }

    Ok(report)
}

/// Replaces the current process image via POSIX `execv` (which invokes `execve`
/// with the current environment). Returns only if `execv` fails; on failure the
/// current process image remains untouched.
pub fn execve_new_binary(binary_path: &Path, args: &[String]) -> io::Error {
    let c_path = match CString::new(binary_path.as_os_str().as_bytes()) {
        Ok(p) => p,
        Err(_) => {
            return io::Error::new(
                io::ErrorKind::InvalidInput,
                "binary path contains interior NUL byte",
            )
        }
    };
    let mut c_args: Vec<CString> = Vec::with_capacity(args.len() + 1);
    c_args.push(c_path.clone());
    for a in args {
        match CString::new(a.as_bytes()) {
            Ok(cs) => c_args.push(cs),
            Err(_) => {
                return io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "exec argument contains interior NUL byte",
                )
            }
        }
    }
    let mut ptrs: Vec<*const libc::c_char> = c_args.iter().map(|s| s.as_ptr()).collect();
    ptrs.push(std::ptr::null());

    unsafe {
        libc::execv(c_path.as_ptr(), ptrs.as_ptr());
    }
    io::Error::last_os_error()
}

/// Closes any inherited file descriptors `>= 3` except `keep_fd` (used only when
/// handoff state import fails after `execve` so leaked child pipes do not stay open).
pub fn close_inherited_fds_except(keep_fd: Option<RawFd>) {
    #[cfg(target_os = "linux")]
    if let Ok(entries) = fs::read_dir("/proc/self/fd") {
        let mut fds = Vec::new();
        for entry in entries.flatten() {
            if let Ok(s) = entry.file_name().into_string() {
                if let Ok(fd) = s.parse::<RawFd>() {
                    if fd >= 3 && Some(fd) != keep_fd {
                        fds.push(fd);
                    }
                }
            }
        }
        for fd in fds {
            unsafe {
                libc::close(fd);
            }
        }
        return;
    }

    for fd in 3..1024 {
        if Some(fd) != keep_fd {
            unsafe {
                libc::close(fd);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_state_fd_round_trips_without_disk() {
        let payload = b"{\"stateVersion\":1,\"hello\":\"world\"}";
        let fd = create_memory_state_fd(payload).expect("create_memory_state_fd");
        let got = read_memory_state_fd(fd).expect("read_memory_state_fd");
        assert_eq!(got, payload);
    }

    #[test]
    fn local_self_test_passes() {
        let report = run_local_self_test().expect("self test");
        assert!(report.ok);
        assert!(report.in_place_upgrade_supported);
        assert_eq!(report.holder_version, HOLDER_VERSION);
        assert_eq!(report.state_version_min, HANDOFF_STATE_VERSION_MIN);
        assert_eq!(report.state_version_max, HANDOFF_STATE_VERSION_MAX);
    }

    #[test]
    fn cloexec_toggle_round_trips() {
        let fd = create_memory_state_fd(b"x").expect("memfd");
        set_cloexec(fd, false).expect("clear cloexec");
        let flags_cleared = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        assert_eq!(flags_cleared & libc::FD_CLOEXEC, 0);
        set_cloexec(fd, true).expect("set cloexec");
        let flags_set = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        assert_ne!(flags_set & libc::FD_CLOEXEC, 0);
        unsafe { libc::close(fd) };
    }

    #[test]
    fn rejects_symlink_and_group_or_world_writable_upgrade_binaries() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = std::env::temp_dir().join(format!("pa-holder-sec-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let real_file = dir.join("real-holder");
        fs::write(&real_file, "#!/bin/sh\necho ok\n").unwrap();
        fs::set_permissions(&real_file, fs::Permissions::from_mode(0o755)).unwrap();

        // Symlink must be refused.
        let link_file = dir.join("link-holder");
        symlink(&real_file, &link_file).unwrap();
        let (code, msg) = verify_new_binary_self_test(&link_file, Duration::from_secs(1))
            .expect_err("symlink should fail");
        assert_eq!(code, "invalid_binary");
        assert!(msg.contains("regular file"), "msg: {msg}");

        // Group-writable must be refused.
        let gw_file = dir.join("gw-holder");
        fs::write(&gw_file, "#!/bin/sh\necho ok\n").unwrap();
        fs::set_permissions(&gw_file, fs::Permissions::from_mode(0o775)).unwrap();
        let (code, msg) = verify_new_binary_self_test(&gw_file, Duration::from_secs(1))
            .expect_err("group-writable should fail");
        assert_eq!(code, "invalid_binary");
        assert!(msg.contains("group- or world-writable"), "msg: {msg}");

        // World-writable must be refused.
        let ww_file = dir.join("ww-holder");
        fs::write(&ww_file, "#!/bin/sh\necho ok\n").unwrap();
        fs::set_permissions(&ww_file, fs::Permissions::from_mode(0o757)).unwrap();
        let (code, msg) = verify_new_binary_self_test(&ww_file, Duration::from_secs(1))
            .expect_err("world-writable should fail");
        assert_eq!(code, "invalid_binary");
        assert!(msg.contains("group- or world-writable"), "msg: {msg}");

        let _ = fs::remove_dir_all(&dir);
    }
}
