//! Crash + event logging — the app runs on machines we can't see.
//!
//! Every warning path and every panic lands in a plain-text log file the user
//! can send us (Settings shows the path). Without this, "it quit on my
//! friend's MacBook" is undebuggable; with it, the log names the exact spot.
//!
//!   macOS:   ~/Library/Logs/ReplyMint/replymint.log
//!   Windows: %APPDATA%\com.replymint.desktop\logs\replymint.log

use std::fs;
use std::io::Write;
use std::path::PathBuf;

/// Keep the log small: once it grows past this, it rotates to `.old`.
const MAX_LOG_BYTES: u64 = 512 * 1024;

pub fn log_path() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var("HOME").ok()?;
        Some(PathBuf::from(home).join("Library/Logs/ReplyMint/replymint.log"))
    }
    #[cfg(windows)]
    {
        let appdata = std::env::var("APPDATA").ok()?;
        Some(PathBuf::from(appdata).join("com.replymint.desktop/logs/replymint.log"))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        None
    }
}

/// Append one timestamped line (also mirrored to stderr for dev runs).
/// Best-effort: logging must never be able to break the app it debugs.
pub fn log(message: &str) {
    eprintln!("{message}");
    let Some(path) = log_path() else { return };
    if let Some(dir) = path.parent() {
        let _ = fs::create_dir_all(dir);
    }
    // Rotate instead of growing forever; .old keeps the previous window.
    if fs::metadata(&path).map(|m| m.len() > MAX_LOG_BYTES).unwrap_or(false) {
        let _ = fs::rename(&path, path.with_extension("log.old"));
    }
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "[{}] {message}", timestamp_utc());
    }
}

/// Route panics through the log before the default hook prints them. A panic
/// on the main thread still takes the process down (Tauri's event loop can't
/// survive it), but the log then holds the message + backtrace — which is the
/// difference between a bug report and a shrug.
pub fn install_panic_hook() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let backtrace = std::backtrace::Backtrace::force_capture();
        log(&format!("PANIC: {info}\nbacktrace:\n{backtrace}"));
        default_hook(info);
    }));
    log(&format!(
        "ReplyMint {} starting ({} {})",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH
    ));
}

/// `YYYY-MM-DD HH:MM:SSZ` from the system clock — no chrono dependency.
fn timestamp_utc() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let (y, m, d) = civil_from_days((secs / 86_400) as i64);
    let tod = secs % 86_400;
    format!(
        "{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}Z",
        tod / 3600,
        (tod % 3600) / 60,
        tod % 60
    )
}

/// Days-since-epoch → civil date (Howard Hinnant's algorithm).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}
