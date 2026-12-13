use std::io;
use std::os::unix::io::AsRawFd;
use std::os::unix::net::UnixStream;

/// Effective UID of the peer connected to a Unix domain socket.
pub fn peer_uid(stream: &UnixStream) -> io::Result<u32> {
    peer_uid_fd(stream.as_raw_fd())
}

#[cfg(target_os = "linux")]
fn peer_uid_fd(fd: std::os::unix::io::RawFd) -> io::Result<u32> {
    let mut cred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast::<libc::c_void>(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    if (len as usize) < std::mem::size_of::<libc::ucred>() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "SO_PEERCRED returned truncated ucred",
        ));
    }
    Ok(cred.uid)
}

#[cfg(target_os = "macos")]
fn peer_uid_fd(fd: std::os::unix::io::RawFd) -> io::Result<u32> {
    let mut euid: libc::uid_t = 0;
    let mut egid: libc::gid_t = 0;
    let rc = unsafe { libc::getpeereid(fd, &mut euid, &mut egid) };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(euid)
}

pub fn current_euid() -> u32 {
    unsafe { libc::geteuid() }
}

pub fn is_peer_uid_allowed(peer: u32, expected: u32) -> bool {
    peer == expected
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unix_socketpair_reports_current_euid() {
        let (a, _b) = UnixStream::pair().expect("socketpair");
        let uid = peer_uid(&a).expect("peer_uid");
        let me = current_euid();
        assert_eq!(uid, me);
        assert!(is_peer_uid_allowed(uid, me));
        assert!(!is_peer_uid_allowed(uid, me.wrapping_add(1)));
    }
}
