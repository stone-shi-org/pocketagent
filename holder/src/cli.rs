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
}

#[derive(Debug, PartialEq, Eq)]
pub enum CliAction {
    Run(HolderConfig),
    PrintHelp,
    PrintVersion,
}

impl PartialEq for HolderConfig {
    fn eq(&self, other: &Self) -> bool {
        self.socket_path == other.socket_path
            && self.buffer_bytes == other.buffer_bytes
            && self.exit_retention_secs == other.exit_retention_secs
            && self.max_processes == other.max_processes
            && self.log_level == other.log_level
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

    let mut iter = args.into_iter();
    // Skip argv[0]
    let _ = iter.next();

    while let Some(raw) = iter.next() {
        let arg = raw.as_ref();
        match arg {
            "-h" | "--help" => return Ok(CliAction::PrintHelp),
            "-V" | "--version" => return Ok(CliAction::PrintVersion),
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
            })
        );
    }

    #[test]
    fn rejects_relative_socket_path() {
        let err = parse_args(["pa-holder", "--socket", "relative.sock"]).unwrap_err();
        assert!(err.contains("absolute"));
    }
}
