use crate::log::LogLevel;
use crate::protocol::{HOLDER_VERSION, PROTOCOL_MAX, PROTOCOL_MIN};
use std::path::PathBuf;

pub const DEFAULT_BUFFER_BYTES: usize = 8 * 1024 * 1024; // 8 MiB
pub const DEFAULT_EXIT_RETENTION_SECS: u64 = 24 * 60 * 60; // 24 h
pub const DEFAULT_MAX_PROCESSES: usize = 64;

#[derive(Debug, Clone)]
pub struct HolderConfig {
    pub socket_path: PathBuf,
    pub buffer_bytes: usize,
    pub exit_retention_secs: u64,
    pub max_processes: usize,
    pub log_level: LogLevel,
    /// Internal: memory-only state fd passed across `execve` during in-place upgrade.
    pub handoff_fd: Option<i32>,
    /// Internal: inherited Unix listening socket fd passed across `execve`.
    pub listener_fd: Option<i32>,
    /// Optional cap on advertised wire protocol max (for oldest-supported-holder compat testing).
    pub compat_protocol_max: Option<u32>,
    /// Optional advertised version override for upgrade/compat testing (never propagated across execve).
    pub compat_version: Option<String>,
    /// Optional container runner image version (PA-293, `--image-version`), preserved across execve
    /// so Settings can report how many releases behind the runner container image is.
    pub image_version: Option<String>,
}

impl HolderConfig {
    /// Builds CLI args for `execve` handoff preserving all daemon configuration flags.
    pub fn to_exec_args(&self, handoff_fd: i32, listener_fd: i32) -> Vec<String> {
        let mut args = vec![
            "--socket".to_string(),
            self.socket_path.to_string_lossy().into_owned(),
            "--buffer-bytes".to_string(),
            self.buffer_bytes.to_string(),
            "--exit-retention-secs".to_string(),
            self.exit_retention_secs.to_string(),
            "--max-processes".to_string(),
            self.max_processes.to_string(),
            "--log-level".to_string(),
            self.log_level.as_str().to_string(),
            "--handoff-fd".to_string(),
            handoff_fd.to_string(),
            "--listener-fd".to_string(),
            listener_fd.to_string(),
        ];
        if let Some(ref iv) = self.image_version {
            args.push("--image-version".to_string());
            args.push(iv.clone());
        }
        args
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum CliAction {
    Run(HolderConfig),
    PrintHelp,
    PrintVersion,
    SelfTest,
}

impl PartialEq for HolderConfig {
    fn eq(&self, other: &Self) -> bool {
        self.socket_path == other.socket_path
            && self.buffer_bytes == other.buffer_bytes
            && self.exit_retention_secs == other.exit_retention_secs
            && self.max_processes == other.max_processes
            && self.log_level == other.log_level
            && self.handoff_fd == other.handoff_fd
            && self.listener_fd == other.listener_fd
            && self.compat_protocol_max == other.compat_protocol_max
            && self.compat_version == other.compat_version
            && self.image_version == other.image_version
    }
}
impl Eq for HolderConfig {}

pub fn default_socket_path() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            if !home.trim().is_empty() {
                return PathBuf::from(home)
                    .join("Library")
                    .join("Application Support")
                    .join("PocketAgent")
                    .join("holder.sock");
            }
        }
    }
    if let Ok(xdg) = std::env::var("XDG_RUNTIME_DIR") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg)
                .join("pocketagent")
                .join("holder.sock");
        }
    }
    let uid = unsafe { libc::geteuid() };
    PathBuf::from(format!("/tmp/pocketagent-{uid}/holder.sock"))
}

pub fn help_text() -> String {
    format!(
        "\
pa-holder {HOLDER_VERSION} (protocol v{PROTOCOL_MIN}..=v{PROTOCOL_MAX})
Protocol-agnostic session holder daemon for PocketAgent.

USAGE:
  pa-holder [OPTIONS]

OPTIONS:
  --socket <PATH>                Unix socket path (default: $XDG_RUNTIME_DIR/pocketagent/holder.sock)
  --buffer-bytes <BYTES>         Per-process in-memory output buffer cap (default: {DEFAULT_BUFFER_BYTES})
  --exit-retention-secs <SECS>   How long exited process status/buffer is retained (default: {DEFAULT_EXIT_RETENTION_SECS})
  --max-processes <COUNT>        Safety cap on concurrent live processes (default: {DEFAULT_MAX_PROCESSES})
  --log-level <LEVEL>            error | warn | info | debug (default: info)
  --image-version <VERSION>      Container runner image semver (reported in hello; preserved across execve)
  --self-test                    Verify binary & memory handoff support and exit
  -V, --version                  Print version and protocol range
  -h, --help                     Print help

Configuration is via CLI flags only (no config file, no .env, no reload).
"
    )
}

pub fn version_text() -> String {
    format!("pa-holder {HOLDER_VERSION} (protocol {PROTOCOL_MIN}..={PROTOCOL_MAX})")
}

pub fn parse_args<I, S>(args: I) -> Result<CliAction, String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut socket_path: Option<PathBuf> = None;
    let mut buffer_bytes = DEFAULT_BUFFER_BYTES;
    let mut exit_retention_secs = DEFAULT_EXIT_RETENTION_SECS;
    let mut max_processes = DEFAULT_MAX_PROCESSES;
    let mut log_level = LogLevel::Info;
    let mut handoff_fd: Option<i32> = None;
    let mut listener_fd: Option<i32> = None;
    let mut compat_protocol_max: Option<u32> = None;
    let mut compat_version: Option<String> = None;
    let mut image_version: Option<String> = None;

    let mut iter = args.into_iter();
    // Skip argv[0]
    let _ = iter.next();

    while let Some(raw) = iter.next() {
        let arg = raw.as_ref();
        match arg {
            "-h" | "--help" => return Ok(CliAction::PrintHelp),
            "-V" | "--version" => return Ok(CliAction::PrintVersion),
            "--self-test" => return Ok(CliAction::SelfTest),
            "--socket" => {
                let v = iter
                    .next()
                    .ok_or_else(|| "--socket requires a path".to_string())?;
                let p = PathBuf::from(v.as_ref());
                if !p.is_absolute() {
                    return Err(format!("--socket must be an absolute path: {}", v.as_ref()));
                }
                socket_path = Some(p);
            }
            "--buffer-bytes" => {
                let v = iter
                    .next()
                    .ok_or_else(|| "--buffer-bytes requires an integer".to_string())?;
                let n: usize = v
                    .as_ref()
                    .parse()
                    .map_err(|_| format!("invalid --buffer-bytes: {}", v.as_ref()))?;
                if n < 1024 {
                    return Err("--buffer-bytes must be at least 1024".to_string());
                }
                buffer_bytes = n;
            }
            "--exit-retention-secs" => {
                let v = iter
                    .next()
                    .ok_or_else(|| "--exit-retention-secs requires an integer".to_string())?;
                let n: u64 = v
                    .as_ref()
                    .parse()
                    .map_err(|_| format!("invalid --exit-retention-secs: {}", v.as_ref()))?;
                exit_retention_secs = n;
            }
            "--max-processes" => {
                let v = iter
                    .next()
                    .ok_or_else(|| "--max-processes requires an integer".to_string())?;
                let n: usize = v
                    .as_ref()
                    .parse()
                    .map_err(|_| format!("invalid --max-processes: {}", v.as_ref()))?;
                if n == 0 || n > 1024 {
                    return Err("--max-processes must be between 1 and 1024".to_string());
                }
                max_processes = n;
            }
            "--log-level" => {
                let v = iter
                    .next()
                    .ok_or_else(|| "--log-level requires a level".to_string())?;
                log_level = LogLevel::parse(v.as_ref())
                    .ok_or_else(|| format!("invalid --log-level: {}", v.as_ref()))?;
            }
            "--handoff-fd" => {
                let v = iter
                    .next()
                    .ok_or_else(|| "--handoff-fd requires a file descriptor".to_string())?;
                let fd: i32 = v
                    .as_ref()
                    .parse()
                    .map_err(|_| format!("invalid --handoff-fd: {}", v.as_ref()))?;
                if fd < 3 {
                    return Err("--handoff-fd must be >= 3".to_string());
                }
                handoff_fd = Some(fd);
            }
            "--listener-fd" => {
                let v = iter
                    .next()
                    .ok_or_else(|| "--listener-fd requires a file descriptor".to_string())?;
                let fd: i32 = v
                    .as_ref()
                    .parse()
                    .map_err(|_| format!("invalid --listener-fd: {}", v.as_ref()))?;
                if fd < 3 {
                    return Err("--listener-fd must be >= 3".to_string());
                }
                listener_fd = Some(fd);
            }
            "--compat-protocol-max" => {
                let v = iter
                    .next()
                    .ok_or_else(|| "--compat-protocol-max requires an integer".to_string())?;
                let p: u32 = v
                    .as_ref()
                    .parse()
                    .map_err(|_| format!("invalid --compat-protocol-max: {}", v.as_ref()))?;
                if p < PROTOCOL_MIN || p > PROTOCOL_MAX {
                    return Err(format!(
                        "--compat-protocol-max must be between {PROTOCOL_MIN} and {PROTOCOL_MAX}"
                    ));
                }
                compat_protocol_max = Some(p);
            }
            "--compat-version" => {
                let v = iter
                    .next()
                    .ok_or_else(|| "--compat-version requires a semver string".to_string())?;
                let trimmed = v.as_ref().trim();
                if trimmed.is_empty() {
                    return Err("--compat-version cannot be empty".to_string());
                }
                compat_version = Some(trimmed.to_string());
            }
            "--image-version" => {
                let v = iter
                    .next()
                    .ok_or_else(|| "--image-version requires a version string".to_string())?;
                let trimmed = v.as_ref().trim();
                if trimmed.is_empty() {
                    return Err("--image-version cannot be empty".to_string());
                }
                image_version = Some(trimmed.to_string());
            }
            other => {
                return Err(format!("unknown argument: {other}"));
            }
        }
    }

    Ok(CliAction::Run(HolderConfig {
        socket_path: socket_path.unwrap_or_else(default_socket_path),
        buffer_bytes,
        exit_retention_secs,
        max_processes,
        log_level,
        handoff_fd,
        listener_fd,
        compat_protocol_max,
        compat_version,
        image_version,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cli_flags() {
        let action = parse_args([
            "pa-holder",
            "--socket",
            "/tmp/test/holder.sock",
            "--buffer-bytes",
            "65536",
            "--exit-retention-secs",
            "120",
            "--max-processes",
            "16",
            "--log-level",
            "debug",
        ])
        .expect("parse");

        assert_eq!(
            action,
            CliAction::Run(HolderConfig {
                socket_path: PathBuf::from("/tmp/test/holder.sock"),
                buffer_bytes: 65536,
                exit_retention_secs: 120,
                max_processes: 16,
                log_level: LogLevel::Debug,
                handoff_fd: None,
                listener_fd: None,
                compat_protocol_max: None,
                compat_version: None,
                image_version: None,
            })
        );
    }

    #[test]
    fn parses_self_test_and_handoff_flags() {
        assert_eq!(
            parse_args(["pa-holder", "--self-test"]).expect("self-test"),
            CliAction::SelfTest
        );
        let action = parse_args([
            "pa-holder",
            "--socket",
            "/tmp/test/holder.sock",
            "--handoff-fd",
            "7",
            "--listener-fd",
            "8",
            "--compat-protocol-max",
            "1",
        ])
        .expect("handoff args");
        match action {
            CliAction::Run(cfg) => {
                assert_eq!(cfg.handoff_fd, Some(7));
                assert_eq!(cfg.listener_fd, Some(8));
                assert_eq!(cfg.compat_protocol_max, Some(1));
            }
            _ => panic!("expected Run"),
        }
    }

    #[test]
    fn rejects_relative_socket_path() {
        let err = parse_args(["pa-holder", "--socket", "relative.sock"]).unwrap_err();
        assert!(err.contains("absolute"));
    }
}
