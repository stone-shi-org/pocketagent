use crate::handoff::{set_cloexec, set_nonblocking};
use std::io;
use std::os::unix::io::RawFd;

pub const DEFAULT_PTY_COLS: u16 = 80;
pub const DEFAULT_PTY_ROWS: u16 = 24;

pub fn clamp_pty_dim(v: u16, fallback: u16) -> u16 {
    if v == 0 {
        fallback
    } else {
        v.min(1000)
    }
}

/// Allocates a POSIX pseudoterminal `(master_fd, slave_fd)` with the requested
/// initial window size, `FD_CLOEXEC` armed on both ends, and `O_NONBLOCK` set
/// on `master_fd`.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn open_pty(cols: u16, rows: u16) -> io::Result<(RawFd, RawFd)> {
    let mut master: libc::c_int = -1;
    let mut slave: libc::c_int = -1;
    let ws = libc::winsize {
        ws_row: clamp_pty_dim(rows, DEFAULT_PTY_ROWS),
        ws_col: clamp_pty_dim(cols, DEFAULT_PTY_COLS),
        ws_xpixel: 0,
        ws_ypixel: 0,
    };

    let rc = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &ws as *const libc::winsize as *mut libc::winsize,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }

    if let Err(err) = set_cloexec(master, true)
        .and_then(|_| set_nonblocking(master, true))
        .and_then(|_| set_cloexec(slave, true))
    {
        unsafe {
            libc::close(master);
            libc::close(slave);
        }
        return Err(err);
    }

    Ok((master, slave))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn open_pty(_cols: u16, _rows: u16) -> io::Result<(RawFd, RawFd)> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "PTY mode is only supported on Linux and macOS",
    ))
}

/// Updates the window size of a PTY master fd via `TIOCSWINSZ`, which delivers
/// `SIGWINCH` to the foreground process group.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn resize_pty(master_fd: RawFd, cols: u16, rows: u16) -> io::Result<()> {
    let ws = libc::winsize {
        ws_row: clamp_pty_dim(rows, DEFAULT_PTY_ROWS),
        ws_col: clamp_pty_dim(cols, DEFAULT_PTY_COLS),
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    let rc = unsafe { libc::ioctl(master_fd, libc::TIOCSWINSZ as _, &ws) };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn resize_pty(_master_fd: RawFd, _cols: u16, _rows: u16) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "PTY resize is only supported on Linux and macOS",
    ))
}

/// Duplicates `fd` without `FD_CLOEXEC` so `Stdio::from_raw_fd` can hand each
/// standard stream (0, 1, 2) its own owned descriptor.
pub fn dup_fd(fd: RawFd) -> io::Result<RawFd> {
    let duped = unsafe { libc::dup(fd) };
    if duped < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(duped)
}

/// Runs inside `CommandExt::pre_exec` for a PTY child: creates a new session
/// (making `pgid == pid`) and attaches fd 0 (the slave PTY) as the controlling
/// terminal via `TIOCSCTTY`.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn setup_child_ctty() -> io::Result<()> {
    if unsafe { libc::setsid() } < 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { libc::ioctl(0, libc::TIOCSCTTY as _, 0 as libc::c_int) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn setup_child_ctty() -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "PTY mode is only supported on Linux and macOS",
    ))
}
