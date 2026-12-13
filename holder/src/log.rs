use std::io::{self, Write};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum LogLevel {
    Error = 0,
    Warn = 1,
    Info = 2,
    Debug = 3,
}

impl LogLevel {
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "error" => Some(Self::Error),
            "warn" | "warning" => Some(Self::Warn),
            "info" => Some(Self::Info),
            "debug" => Some(Self::Debug),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Error => "error",
            Self::Warn => "warn",
            Self::Info => "info",
            Self::Debug => "debug",
        }
    }
}

/// Lifecycle-only structured logger.
///
/// Invariant: NEVER accepts or emits stdio contents, argv values beyond the
/// executable name, or environment variables.
#[derive(Clone)]
pub struct Logger {
    level: LogLevel,
    sink: Arc<Mutex<Box<dyn Write + Send>>>,
}

impl Logger {
    pub fn stderr(level: LogLevel) -> Self {
        Self {
            level,
            sink: Arc::new(Mutex::new(Box::new(io::stderr()))),
        }
    }

    pub fn with_writer<W: Write + Send + 'static>(level: LogLevel, writer: W) -> Self {
        Self {
            level,
            sink: Arc::new(Mutex::new(Box::new(writer))),
        }
    }

    pub fn log(&self, level: LogLevel, event: &str, fields: serde_json::Value) {
        if level > self.level {
            return;
        }
        let ts_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let mut obj = match fields {
            serde_json::Value::Object(m) => m,
            _ => serde_json::Map::new(),
        };
        obj.insert("ts".into(), serde_json::Value::from(ts_ms));
        obj.insert("level".into(), serde_json::Value::from(level.as_str()));
        obj.insert("event".into(), serde_json::Value::from(event));
        if let Ok(line) = serde_json::to_string(&serde_json::Value::Object(obj)) {
            if let Ok(mut w) = self.sink.lock() {
                let _ = writeln!(w, "{line}");
                let _ = w.flush();
            }
        }
    }

    pub fn error(&self, event: &str, fields: serde_json::Value) {
        self.log(LogLevel::Error, event, fields);
    }

    pub fn warn(&self, event: &str, fields: serde_json::Value) {
        self.log(LogLevel::Warn, event, fields);
    }

    pub fn info(&self, event: &str, fields: serde_json::Value) {
        self.log(LogLevel::Info, event, fields);
    }

    pub fn debug(&self, event: &str, fields: serde_json::Value) {
        self.log(LogLevel::Debug, event, fields);
    }
}

/// Extracts only the executable basename from `argv[0]` for safe lifecycle logging.
pub fn safe_exe_name(argv0: &str) -> String {
    std::path::Path::new(argv0)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("<unknown>")
        .to_string()
}
