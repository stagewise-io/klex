//! The VNC server that shows this X display, on its Unix socket.
//!
//! TigerVNC counts every connection that ends before its login is complete as
//! a failed login, and refuses new ones after five of them, for twice as long
//! each time. Connections over a Unix socket share one address, so that shuts
//! out viewers too. Every connection made here therefore completes the login
//! by itself, also when whoever asked for it is gone by then.

use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream};
use tokio::net::UnixStream;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::desktop::rfb::filter::handshake_minor;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
/// Ends a login only on a server that hangs: giving up counts as a failure.
const LOGIN_TIMEOUT: Duration = Duration::from_secs(30);
const STREAM_BUFFER_BYTES: usize = 64 * 1024;
const VERSION: &[u8; 12] = b"RFB 003.008\n";
const SECURITY_NONE: u8 = 1;

/// Tells one server's socket from the next one's at the same path.
type SocketId = (u64, u64, i64, i64);
type PasswordServer = Arc<Mutex<Option<SocketId>>>;

enum LoginError {
    /// The server offers no login without a password, and never will.
    NeedsPassword,
    /// The server refused, hung up, hung or spoke something else.
    Failed,
}

impl From<io::Error> for LoginError {
    fn from(_: io::Error) -> Self {
        Self::Failed
    }
}

pub struct VncServer {
    socket: PathBuf,
    /// The server that wants a password. Trying again would only lock out
    /// the clients that know it.
    needs_password: PasswordServer,
}

impl VncServer {
    pub fn new(socket: PathBuf) -> Self {
        Self {
            socket,
            needs_password: PasswordServer::default(),
        }
    }

    /// Whether a viewer can log in. A server that accepts the connection but
    /// is too busy to answer in time counts as available.
    pub async fn available(&self) -> bool {
        let Ok(login) = self.connect().await else {
            return false;
        };
        match tokio::time::timeout(CONNECT_TIMEOUT, login).await {
            Ok(login) => matches!(login, Ok(Ok(_))),
            Err(_) => true,
        }
    }

    /// Opens a connection for one viewer. The viewer goes through a login of
    /// its own, so it can leave at any point without the server noticing. The
    /// stream ends when the server refuses.
    pub async fn open(&self) -> Result<DuplexStream, String> {
        let login = self.connect().await?;
        let (viewer, mut relay) = tokio::io::duplex(STREAM_BUFFER_BYTES);
        tokio::spawn(async move {
            let Ok(Ok(server)) = login.await else { return };
            if welcome(&mut relay).await.is_err() {
                return;
            }
            let (mut server_read, mut server_write) = server.into_split();
            let (mut read, mut write) = tokio::io::split(relay);
            tokio::select! {
                _ = tokio::io::copy(&mut read, &mut server_write) => {}
                _ = tokio::io::copy(&mut server_read, &mut write) => {}
            }
        });
        Ok(viewer)
    }

    /// Returns once connected, with the login still running in a task that
    /// outlives the caller.
    async fn connect(&self) -> Result<JoinHandle<Result<UnixStream, LoginError>>, String> {
        let id = socket_id(&self.socket);
        if id.is_some() && *lock(&self.needs_password) == id {
            return Err("The VNC server requires a password".into());
        }
        let path = self.socket.clone();
        let needs_password = self.needs_password.clone();
        let (report, connected) = oneshot::channel();
        let login = tokio::spawn(async move {
            let connecting = UnixStream::connect(&path);
            let connection = match tokio::time::timeout(CONNECT_TIMEOUT, connecting).await {
                Ok(Ok(server)) => Ok(server),
                Ok(Err(error)) => Err(format!(
                    "connect {} {}",
                    crate::platform::fs::error_code(&error).unwrap_or("EIO"),
                    path.display()
                )),
                Err(_) => Err("VNC socket connect timed out".into()),
            };
            let mut server = match connection {
                Ok(server) => server,
                Err(error) => {
                    let _ = report.send(Err(error));
                    return Err(LoginError::Failed);
                }
            };
            let _ = report.send(Ok(()));
            let result = login(&mut server).await;
            // A late answer says nothing about a server that has replaced this one.
            if matches!(result, Err(LoginError::NeedsPassword)) && socket_id(&path) == id {
                *lock(&needs_password) = id;
            }
            result.map(|()| server)
        });
        connected
            .await
            .unwrap_or_else(|_| Err("VNC socket connect failed".into()))?;
        Ok(login)
    }
}

fn socket_id(path: &Path) -> Option<SocketId> {
    let metadata = std::fs::metadata(path).ok()?;
    Some((
        metadata.dev(),
        metadata.ino(),
        metadata.ctime(),
        metadata.ctime_nsec(),
    ))
}

fn lock(server: &PasswordServer) -> MutexGuard<'_, Option<SocketId>> {
    server
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The viewer's half of a login without a password. It stops before the
/// client's init message, which would start a session.
async fn login<S: AsyncRead + AsyncWrite + Unpin>(server: &mut S) -> Result<(), LoginError> {
    let exchange = async {
        let mut version = [0; 12];
        server.read_exact(&mut version).await?;
        let minor = handshake_minor(&version).map_err(io::Error::other)?;
        server
            .write_all(format!("RFB 003.{minor:03}\n").as_bytes())
            .await?;
        if minor == 3 {
            return match server.read_u32().await? {
                0 => Err(LoginError::Failed),
                kind if kind == u32::from(SECURITY_NONE) => Ok(()),
                _ => Err(LoginError::NeedsPassword),
            };
        }
        let mut kinds = vec![0; server.read_u8().await?.into()];
        if kinds.is_empty() {
            return Err(LoginError::Failed);
        }
        server.read_exact(&mut kinds).await?;
        if !kinds.contains(&SECURITY_NONE) {
            return Err(LoginError::NeedsPassword);
        }
        server.write_u8(SECURITY_NONE).await?;
        if minor == 8 && server.read_u32().await? != 0 {
            return Err(LoginError::Failed);
        }
        Ok(())
    };
    tokio::time::timeout(LOGIN_TIMEOUT, exchange)
        .await
        .unwrap_or(Err(LoginError::Failed))
}

/// The server's half of the same login, for a viewer whose connection to the
/// server is already logged in.
async fn welcome<S: AsyncRead + AsyncWrite + Unpin>(viewer: &mut S) -> io::Result<()> {
    viewer.write_all(VERSION).await?;
    let mut version = [0; 12];
    viewer.read_exact(&mut version).await?;
    let minor = handshake_minor(&version).map_err(io::Error::other)?;
    if minor == 3 {
        return viewer.write_u32(SECURITY_NONE.into()).await;
    }
    viewer.write_all(&[1, SECURITY_NONE]).await?;
    if viewer.read_u8().await? != SECURITY_NONE {
        return Err(io::Error::other("Unsupported RFB security type"));
    }
    if minor == 8 {
        viewer.write_u32(0).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tokio::net::UnixListener;

    use super::*;

    const FAILURES_BEFORE_LOCKOUT: usize = 5;
    const SECURITY_VNC_AUTH: u8 = 2;

    /// Counts logins as TigerVNC does: each connection is a failed one until
    /// its login completes, which clears the count.
    #[derive(Default)]
    struct FakeVnc {
        connections: AtomicUsize,
        failures: AtomicUsize,
        /// Bytes received after the login.
        session: Mutex<Vec<u8>>,
    }

    impl FakeVnc {
        fn listen(path: &Path, version: &'static [u8; 12], kind: u8) -> Arc<Self> {
            let fake = Arc::new(Self::default());
            let listener = UnixListener::bind(path).unwrap();
            let server = fake.clone();
            tokio::spawn(async move {
                while let Ok((socket, _)) = listener.accept().await {
                    let server = server.clone();
                    tokio::spawn(async move { server.serve(socket, version, kind).await });
                }
            });
            fake
        }

        async fn serve(&self, mut socket: UnixStream, version: &[u8; 12], kind: u8) {
            self.connections.fetch_add(1, Ordering::SeqCst);
            let locked = self.failures.load(Ordering::SeqCst) >= FAILURES_BEFORE_LOCKOUT;
            if !locked {
                self.failures.fetch_add(1, Ordering::SeqCst);
            }
            if self
                .log_in(&mut socket, version, kind, locked)
                .await
                .is_ok()
            {
                self.failures.store(0, Ordering::SeqCst);
                let mut data = [0; 64];
                while let Ok(count @ 1..) = socket.read(&mut data).await {
                    self.session.lock().unwrap().extend(&data[..count]);
                    if socket.write_all(b"screen").await.is_err() {
                        return;
                    }
                }
            }
        }

        async fn log_in(
            &self,
            socket: &mut UnixStream,
            version: &[u8; 12],
            kind: u8,
            locked: bool,
        ) -> io::Result<()> {
            socket.write_all(version).await?;
            let mut reply = [0; 12];
            socket.read_exact(&mut reply).await?;
            assert_eq!(&reply, version);
            let minor = handshake_minor(&reply).unwrap();
            if locked {
                let none = if minor == 3 { &[0; 4][..] } else { &[0] };
                socket.write_all(none).await?;
                return Err(io::Error::other("locked out"));
            }
            if minor == 3 {
                socket.write_u32(kind.into()).await?;
            } else {
                socket.write_all(&[1, kind]).await?;
                assert_eq!(socket.read_u8().await?, kind);
            }
            if kind != SECURITY_NONE {
                return Err(io::Error::other("wrong password"));
            }
            if minor == 8 {
                socket.write_u32(0).await?;
            }
            Ok(())
        }

        async fn settled(&self, connections: usize) {
            tokio::time::timeout(Duration::from_secs(5), async {
                while self.connections.load(Ordering::SeqCst) < connections
                    || self.failures.load(Ordering::SeqCst) > 0
                {
                    tokio::time::sleep(Duration::from_millis(1)).await;
                }
            })
            .await
            .expect("every login completes");
        }
    }

    fn socket() -> (tempfile::TempDir, PathBuf) {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("vnc.sock");
        (directory, path)
    }

    async fn view(viewer: &mut DuplexStream, version: &[u8; 12]) {
        let mut greeting = [0; 12];
        viewer.read_exact(&mut greeting).await.unwrap();
        assert_eq!(&greeting, b"RFB 003.008\n");
        viewer.write_all(version).await.unwrap();
        if version == b"RFB 003.003\n" {
            assert_eq!(viewer.read_u32().await.unwrap(), 1);
        } else {
            assert_eq!(viewer.read_u16().await.unwrap(), 0x0101);
            viewer.write_u8(SECURITY_NONE).await.unwrap();
            if version == b"RFB 003.008\n" {
                assert_eq!(viewer.read_u32().await.unwrap(), 0);
            }
        }
        viewer.write_all(&[1]).await.unwrap();
        let mut screen = [0; 6];
        viewer.read_exact(&mut screen).await.unwrap();
        assert_eq!(&screen, b"screen");
    }

    #[tokio::test]
    async fn checks_never_count_as_failed_logins() {
        for version in [b"RFB 003.003\n", b"RFB 003.007\n", b"RFB 003.008\n"] {
            let (_directory, path) = socket();
            let fake = FakeVnc::listen(&path, version, SECURITY_NONE);
            let server = VncServer::new(path);
            for _ in 0..30 {
                assert!(server.available().await);
            }
            fake.settled(30).await;
            assert!(fake.session.lock().unwrap().is_empty());
            view(&mut server.open().await.unwrap(), b"RFB 003.008\n").await;
        }
    }

    #[tokio::test]
    async fn abandoned_checks_and_viewers_still_complete_the_login() {
        let (_directory, path) = socket();
        let fake = FakeVnc::listen(&path, b"RFB 003.008\n", SECURITY_NONE);
        let server = VncServer::new(path);
        for round in 0..10 {
            assert!(futures::poll!(Box::pin(server.available())).is_pending());
            fake.settled(4 * round + 1).await;
            assert!(futures::poll!(Box::pin(server.open())).is_pending());
            fake.settled(4 * round + 2).await;
            drop(server.open().await.unwrap());
            fake.settled(4 * round + 3).await;
            let mut viewer = server.open().await.unwrap();
            viewer.read_exact(&mut [0; 12]).await.unwrap();
            drop(viewer);
            fake.settled(4 * round + 4).await;
        }
        assert!(fake.session.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn viewers_may_speak_another_version_than_the_server() {
        for version in [b"RFB 003.003\n", b"RFB 003.007\n", b"RFB 003.008\n"] {
            let (_directory, path) = socket();
            let fake = FakeVnc::listen(&path, b"RFB 003.003\n", SECURITY_NONE);
            let mut viewer = VncServer::new(path).open().await.unwrap();
            view(&mut viewer, version).await;
            assert_eq!(*fake.session.lock().unwrap(), [1]);
        }
    }

    #[tokio::test]
    async fn a_lockout_shows_as_unavailable_and_ends_the_stream() {
        let (_directory, path) = socket();
        let fake = FakeVnc::listen(&path, b"RFB 003.008\n", SECURITY_NONE);
        fake.failures
            .store(FAILURES_BEFORE_LOCKOUT, Ordering::SeqCst);
        let server = VncServer::new(path);
        assert!(!server.available().await);
        let mut viewer = server.open().await.unwrap();
        assert_eq!(viewer.read(&mut [0; 12]).await.unwrap(), 0);

        fake.failures.store(0, Ordering::SeqCst);
        assert!(server.available().await);
    }

    #[tokio::test]
    async fn asks_a_password_server_once_and_its_replacement_again() {
        let (_directory, path) = socket();
        let locked = FakeVnc::listen(&path, b"RFB 003.008\n", SECURITY_VNC_AUTH);
        let server = VncServer::new(path.clone());
        for _ in 0..3 {
            assert!(!server.available().await);
        }
        assert_eq!(
            server.open().await.unwrap_err(),
            "The VNC server requires a password"
        );
        assert_eq!(locked.connections.load(Ordering::SeqCst), 1);

        std::fs::rename(&path, path.with_extension("old")).unwrap();
        FakeVnc::listen(&path, b"RFB 003.008\n", SECURITY_NONE);
        assert!(server.available().await);
        assert!(server.open().await.is_ok());
    }

    #[tokio::test]
    async fn remembers_a_password_server_that_answers_after_the_check() {
        let (_directory, path) = socket();
        let locked = FakeVnc::listen(&path, b"RFB 003.008\n", SECURITY_VNC_AUTH);
        let server = VncServer::new(path);
        assert!(futures::poll!(Box::pin(server.available())).is_pending());
        tokio::time::timeout(Duration::from_secs(5), async {
            while lock(&server.needs_password).is_none() {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .expect("the abandoned check remembers the answer");
        assert!(!server.available().await);
        assert_eq!(locked.connections.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_late_answer_keeps_what_is_known_about_the_next_server() {
        let (_directory, path) = socket();
        let old = UnixListener::bind(&path).unwrap();
        let server = VncServer::new(path.clone());
        let late = server.connect().await.unwrap();
        let (mut old, _) = old.accept().await.unwrap();

        std::fs::rename(&path, path.with_extension("old")).unwrap();
        let next = FakeVnc::listen(&path, b"RFB 003.008\n", SECURITY_VNC_AUTH);
        assert!(!server.available().await);

        old.write_all(b"RFB 003.008\n\x01\x02").await.unwrap();
        assert!(matches!(
            late.await.unwrap(),
            Err(LoginError::NeedsPassword)
        ));
        assert!(!server.available().await);
        assert_eq!(next.connections.load(Ordering::SeqCst), 1);
    }
}
