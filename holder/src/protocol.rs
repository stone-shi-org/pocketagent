use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Current wire protocol range supported by this holder binary.
/// Protocol changes from here on must be strictly additive:
/// - v1: hello, spawn (pipe), attach, write, eof, signal, list, forget
/// - v2: upgrade (in-place execve handoff), shutdown (idle-restart fallback),
///       additive hello fields (supportsInPlaceUpgrade, lastUpgrade)
/// - v3: spawn (pty with cols/rows), resize, additive hello fields
///       (supportsPty, runnerImageVersion), mode on ProcessSummary
pub const PROTOCOL_MIN: u32 = 1;
pub const PROTOCOL_MAX: u32 = 3;

/// Compile-time version string. Normal builds use Cargo.toml's package version;
/// test builds may stamp `PA_HOLDER_VERSION_OVERRIDE` at compile time.
pub const HOLDER_VERSION: &str = match option_env!("PA_HOLDER_VERSION_OVERRIDE") {
    Some(v) => v,
    None => env!("CARGO_PKG_VERSION"),
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProtocolRange {
    pub min: u32,
    pub max: u32,
}

pub const HOLDER_PROTOCOL_RANGE: ProtocolRange = ProtocolRange {
    min: PROTOCOL_MIN,
    max: PROTOCOL_MAX,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OutputStream {
    Stdout,
    Stderr,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpawnMode {
    Pipe,
    /// Protocol v3 (PA-293): pseudoterminal mode for container terminal sessions.
    Pty,
}

impl Default for SpawnMode {
    fn default() -> Self {
        Self::Pipe
    }
}

/// Summary of the most recent in-place `execve` handoff completed by this holder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastUpgradeRecord {
    pub from_version: String,
    pub to_version: String,
    pub processes_kept: usize,
    pub upgraded_at_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestEnvelope {
    #[serde(default)]
    pub req_id: Option<serde_json::Value>,
    #[serde(flatten)]
    pub op: ClientOp,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum ClientOp {
    Hello,
    #[serde(rename_all = "camelCase")]
    Spawn {
        argv: Vec<String>,
        #[serde(default)]
        env: Option<HashMap<String, String>>,
        cwd: String,
        #[serde(default)]
        mode: SpawnMode,
        #[serde(default)]
        cols: Option<u16>,
        #[serde(default)]
        rows: Option<u16>,
        #[serde(default)]
        label: Option<String>,
    },
    /// Protocol v3: resize a PTY-mode child via `TIOCSWINSZ`.
    #[serde(rename_all = "camelCase")]
    Resize {
        id: String,
        cols: u16,
        rows: u16,
    },
    #[serde(rename_all = "camelCase")]
    Attach {
        id: String,
        #[serde(default)]
        from_seq: u64,
    },
    #[serde(rename_all = "camelCase")]
    Write {
        id: String,
        /// Base64-encoded bytes to write to process stdin.
        data: String,
    },
    #[serde(rename_all = "camelCase")]
    Eof {
        id: String,
    },
    #[serde(rename_all = "camelCase")]
    Signal {
        id: String,
        signal: String,
    },
    #[serde(rename_all = "camelCase")]
    List {
        #[serde(default)]
        label_prefix: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Forget {
        id: String,
    },
    /// Protocol v2: in-place `execve` upgrade to `binaryPath` keeping children alive.
    #[serde(rename_all = "camelCase")]
    Upgrade {
        binary_path: String,
    },
    /// Protocol v2: graceful shutdown (used for idle-restart fallback when `onlyIfIdle` is true).
    #[serde(rename_all = "camelCase")]
    Shutdown {
        #[serde(default)]
        only_if_idle: bool,
        #[serde(default)]
        exit_code: Option<i32>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorBody {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessSummary {
    pub id: String,
    pub label: Option<String>,
    pub pid: u32,
    pub mode: SpawnMode,
    pub seq: u64,
    pub first_retained_seq: u64,
    pub buffered_bytes: usize,
    pub dropped_chunks: u64,
    pub attached: bool,
    pub exited: bool,
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    pub started_at_ms: u64,
    pub exited_at_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerFrame {
    #[serde(rename_all = "camelCase")]
    Res {
        #[serde(skip_serializing_if = "Option::is_none")]
        req_id: Option<serde_json::Value>,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<ErrorBody>,
        #[serde(flatten, skip_serializing_if = "Option::is_none")]
        body: Option<serde_json::Value>,
    },
    #[serde(rename_all = "camelCase")]
    Event {
        #[serde(flatten)]
        payload: EventPayload,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum EventPayload {
    #[serde(rename_all = "camelCase")]
    Output {
        id: String,
        stream: OutputStream,
        seq: u64,
        /// Base64-encoded raw output bytes.
        data: String,
        replay: bool,
    },
    #[serde(rename_all = "camelCase")]
    ReplayEnd {
        id: String,
        seq: u64,
        first_retained_seq: u64,
        truncated: bool,
        dropped_chunks: u64,
        dropped_bytes: u64,
    },
    #[serde(rename_all = "camelCase")]
    Exit {
        id: String,
        exit_code: Option<i32>,
        signal: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Detached {
        id: String,
        reason: String,
    },
    /// Protocol v2: emitted right before `execve` replaces the running image.
    /// If `execve` succeeds, the client socket closes atomically via `FD_CLOEXEC`;
    /// if `execve` fails, an error `res` follows on the still-open socket.
    #[serde(rename_all = "camelCase")]
    UpgradeStarting {
        from_version: String,
        to_version: String,
        process_count: usize,
    },
}

impl ServerFrame {
    pub fn ok(req_id: Option<serde_json::Value>, body: serde_json::Value) -> Self {
        Self::Res {
            req_id,
            ok: true,
            error: None,
            body: Some(body),
        }
    }

    pub fn err(
        req_id: Option<serde_json::Value>,
        code: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self::Res {
            req_id,
            ok: false,
            error: Some(ErrorBody {
                code: code.into(),
                message: message.into(),
            }),
            body: None,
        }
    }
}

/// Maps an allowlisted POSIX signal name to its libc signal number.
pub fn parse_signal(name: &str) -> Option<libc::c_int> {
    match name {
        "SIGTERM" => Some(libc::SIGTERM),
        "SIGKILL" => Some(libc::SIGKILL),
        "SIGINT" => Some(libc::SIGINT),
        "SIGHUP" => Some(libc::SIGHUP),
        "SIGUSR1" => Some(libc::SIGUSR1),
        "SIGUSR2" => Some(libc::SIGUSR2),
        "SIGSTOP" => Some(libc::SIGSTOP),
        "SIGCONT" => Some(libc::SIGCONT),
        "SIGQUIT" => Some(libc::SIGQUIT),
        _ => None,
    }
}

/// Maps a Unix termination signal number back to its canonical POSIX name.
pub fn signal_name(sig: i32) -> String {
    match sig {
        libc::SIGTERM => "SIGTERM".to_string(),
        libc::SIGKILL => "SIGKILL".to_string(),
        libc::SIGINT => "SIGINT".to_string(),
        libc::SIGHUP => "SIGHUP".to_string(),
        libc::SIGUSR1 => "SIGUSR1".to_string(),
        libc::SIGUSR2 => "SIGUSR2".to_string(),
        libc::SIGSTOP => "SIGSTOP".to_string(),
        libc::SIGCONT => "SIGCONT".to_string(),
        libc::SIGQUIT => "SIGQUIT".to_string(),
        libc::SIGABRT => "SIGABRT".to_string(),
        libc::SIGSEGV => "SIGSEGV".to_string(),
        libc::SIGPIPE => "SIGPIPE".to_string(),
        other => format!("SIG{other}"),
    }
}
