//! Persistent PTY sessions with node-pty's observable behaviour.

use std::future::Future;
use std::io::Read;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use indexmap::IndexMap;
use serde_json::{Map, Value, json};
use tokio::sync::{Notify, watch};

use crate::paths::{MachinePathResolver, display};
use crate::platform::pty::{self, Pty, SpawnOptions};
use crate::time::iso_now;
use crate::utf16::Utf8Decoder;

const MAX_BUFFER_UNITS: usize = 1024 * 1024;
const MAX_READ_UNITS: usize = 256 * 1024;
pub const MAX_SHELL_SESSIONS: usize = 32;

#[derive(Clone, Debug)]
pub struct ShellInfo {
    pub id: String,
    pub shell: String,
    pub cwd: String,
    pub pid: u32,
    pub running: bool,
    pub exit_code: Option<i64>,
    pub signal: Option<i64>,
    pub created_at: String,
}

impl ShellInfo {
    /// Exit fields are assigned after creation, so they follow `createdAt`.
    pub fn to_json(&self) -> Value {
        let mut object = Map::new();
        object.insert("id".into(), json!(self.id));
        object.insert("shell".into(), json!(self.shell));
        object.insert("cwd".into(), json!(self.cwd));
        object.insert("pid".into(), json!(self.pid));
        object.insert("running".into(), json!(self.running));
        object.insert("createdAt".into(), json!(self.created_at));
        if let Some(exit_code) = self.exit_code {
            object.insert("exitCode".into(), json!(exit_code));
        }
        if let Some(signal) = self.signal {
            object.insert("signal".into(), json!(signal));
        }
        Value::Object(object)
    }
}

#[derive(Clone, Debug)]
pub struct Reservation {
    pub id: String,
    pub shell: String,
    pub cwd: String,
    pub created_at: String,
}

#[derive(Default, Clone)]
pub struct CreateOptions {
    pub cwd: Option<String>,
    pub shell: Option<String>,
    pub args: Option<Vec<String>>,
    pub cols: Option<f64>,
    pub rows: Option<f64>,
    pub env: Option<IndexMap<String, String>>,
}

pub struct ReadOptions {
    pub id: String,
    pub cursor: Option<f64>,
    pub wait_ms: Option<f64>,
}

pub type ExitHook = Arc<dyn Fn(ShellInfo, String) + Send + Sync>;

pub(crate) struct Buffer {
    output: Vec<u16>,
    start: usize,
    end: usize,
}

impl Buffer {
    pub(crate) fn new() -> Self {
        Self {
            output: Vec::new(),
            start: 0,
            end: 0,
        }
    }

    pub(crate) fn append(&mut self, text: &str, limit: usize) {
        self.output.extend(text.encode_utf16());
        self.end = self.start + self.output.len();
        let mut remove = self.output.len().saturating_sub(limit);
        // Start the retained tail on a character, as `utf16::tail` does.
        if remove > 0
            && remove < self.output.len()
            && (0xDC00..=0xDFFF).contains(&self.output[remove])
        {
            remove += 1;
        }
        self.output.drain(..remove);
        self.start += remove;
        // A single large burst would otherwise keep its allocation after the drain.
        if self.output.capacity() > 2 * limit {
            self.output.shrink_to(limit);
        }
    }

    #[cfg(test)]
    pub(crate) fn capacity(&self) -> usize {
        self.output.capacity()
    }

    pub(crate) fn at_end(&self, cursor: Option<usize>) -> bool {
        // A cursor past the end is invalid, so it must fail in `page` without waiting.
        cursor.filter(|c| *c != 0).unwrap_or(self.start) == self.end
    }

    #[cfg(test)]
    pub(crate) fn read(
        &self,
        cursor: Option<usize>,
        running: bool,
        exit_code: Option<i64>,
        signal: Option<i64>,
    ) -> Result<Value, String> {
        Ok(self.page(cursor)?.json(running, exit_code, signal))
    }

    /// Copies one page out, so callers can convert it after releasing the
    /// lock the output reader appends under.
    pub(crate) fn page(&self, cursor: Option<usize>) -> Result<Page, String> {
        let requested = cursor.filter(|c| *c != 0).unwrap_or(self.start);
        if requested > self.end {
            return Err("cursor is beyond the available output".into());
        }
        let from = requested.max(self.start);
        let mut next = from.saturating_add(MAX_READ_UNITS).min(self.end);
        // Keep surrogate pairs together so concatenating pages preserves Unicode.
        if next < self.end
            && next > from
            && (0xD800..=0xDBFF).contains(&self.output[next - self.start - 1])
        {
            next -= 1;
        }
        Ok(Page {
            output: self.output[from - self.start..next - self.start].to_vec(),
            cursor: next,
            start: self.start,
            end: self.end,
            truncated: requested < self.start,
        })
    }
}

pub(crate) struct Page {
    output: Vec<u16>,
    cursor: usize,
    start: usize,
    end: usize,
    truncated: bool,
}

impl Page {
    pub(crate) fn json(&self, running: bool, exit_code: Option<i64>, signal: Option<i64>) -> Value {
        json!({ "output": String::from_utf16_lossy(&self.output), "cursor": self.cursor,
        "startCursor": self.start, "endCursor": self.end, "truncated": self.truncated,
        "hasMore": self.cursor < self.end, "running": running, "exitCode": exit_code, "signal": signal })
    }
}

struct Session {
    info: Mutex<ShellInfo>,
    buffer: Mutex<Buffer>,
    changed: Notify,
    pty: Box<dyn Pty>,
    closing: AtomicBool,
    /// Terminal reads taken and buffered, so the exit watcher can tell when
    /// everything the shell wrote is in `buffer`.
    chunks_read: AtomicU64,
    chunks_buffered: AtomicU64,
}

impl Session {
    fn info(&self) -> ShellInfo {
        lock(&self.info).clone()
    }

    fn append(&self, text: &str) {
        if text.is_empty() {
            return;
        }
        {
            let mut buffer = lock(&self.buffer);
            let units: Vec<u16> = text.encode_utf16().collect();
            buffer.end += units.len();
            buffer.output.extend_from_slice(&units);
            if buffer.output.len() > MAX_BUFFER_UNITS {
                let remove = buffer.output.len() - MAX_BUFFER_UNITS;
                buffer.output.drain(..remove);
                buffer.start += remove;
            }
        }
        self.changed.notify_waiters();
    }

    fn output(&self) -> String {
        String::from_utf16_lossy(&lock(&self.buffer).output)
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

struct Inner {
    sessions: IndexMap<String, Arc<Session>>,
    closed: bool,
    /// Creations that passed the capacity check but have not inserted yet.
    pending: usize,
    /// Exited sessions that pending creations will replace.
    evicting: Vec<String>,
}

/// A capacity reservation for one `create`, released when it is dropped.
struct Slot<'a> {
    inner: &'a Mutex<Inner>,
    exited: Option<String>,
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        let mut inner = lock(self.inner);
        inner.pending -= 1;
        if let Some(id) = &self.exited {
            inner.evicting.retain(|evicting| evicting != id);
        }
    }
}

pub struct ShellService {
    paths: MachinePathResolver,
    max_sessions: usize,
    on_exit: Option<ExitHook>,
    inner: Mutex<Inner>,
    startups: watch::Sender<usize>,
}

fn valid_dimension(value: f64, name: &str) -> Result<u16, String> {
    if value.fract() != 0.0 || !(1.0..=1000.0).contains(&value) {
        return Err(format!("{name} must be an integer from 1 to 1000"));
    }
    Ok(value as u16)
}

impl ShellService {
    pub fn new(paths: MachinePathResolver, max_sessions: usize, on_exit: Option<ExitHook>) -> Self {
        assert!(max_sessions >= 1, "maxSessions must be a positive integer");
        Self {
            paths,
            max_sessions,
            on_exit,
            inner: Mutex::new(Inner {
                sessions: IndexMap::new(),
                closed: false,
                pending: 0,
                evicting: Vec::new(),
            }),
            startups: watch::Sender::new(0),
        }
    }

    pub async fn create_tracked<S, C>(
        &self,
        options: CreateOptions,
        on_start: impl FnOnce(Reservation) -> S,
        on_cancel: impl FnOnce(String) -> C,
    ) -> Result<ShellInfo, String>
    where
        S: Future<Output = Result<(), String>>,
        C: Future<Output = ()>,
    {
        if lock(&self.inner).closed {
            return Err("Shell service is closed".into());
        }
        let reservation = Reservation {
            id: uuid::Uuid::new_v4().to_string(),
            shell: options.shell.clone().unwrap_or_else(pty::default_shell),
            cwd: display(&self.paths.resolve(options.cwd.as_deref().unwrap_or("."))?),
            created_at: iso_now(),
        };
        self.startups.send_modify(|count| *count += 1);
        let result = async {
            on_start(reservation.clone()).await?;
            let created = if lock(&self.inner).closed {
                Err("Shell creation interrupted before starting".to_string())
            } else {
                self.create(
                    CreateOptions {
                        shell: Some(reservation.shell.clone()),
                        cwd: Some(reservation.cwd.clone()),
                        ..options
                    },
                    Some(&reservation),
                )
            };
            if created.is_err() {
                on_cancel(reservation.id.clone()).await;
            }
            created
        }
        .await;
        self.startups.send_modify(|count| *count -= 1);
        result
    }

    pub fn create(
        &self,
        options: CreateOptions,
        reservation: Option<&Reservation>,
    ) -> Result<ShellInfo, String> {
        let slot = {
            let mut inner = lock(&self.inner);
            if inner.closed {
                return Err("Shell service is closed".into());
            }
            let evicting = inner
                .evicting
                .iter()
                .filter(|id| inner.sessions.contains_key(*id))
                .count();
            let exited = if inner.sessions.len() + inner.pending - evicting >= self.max_sessions {
                let exited = inner
                    .sessions
                    .values()
                    .map(|session| session.info())
                    .find(|info| !info.running && !inner.evicting.contains(&info.id))
                    .map(|info| info.id);
                if exited.is_none() {
                    return Err(format!(
                        "Shell session limit reached: {}",
                        self.max_sessions
                    ));
                }
                exited
            } else {
                None
            };
            inner.pending += 1;
            inner.evicting.extend(exited.clone());
            Slot {
                inner: &self.inner,
                exited,
            }
        };
        let cwd = display(&self.paths.resolve(options.cwd.as_deref().unwrap_or("."))?);
        let shell = options.shell.clone().unwrap_or_else(pty::default_shell);
        let args = options.args.clone().unwrap_or_else(pty::default_shell_args);
        let cols = valid_dimension(options.cols.unwrap_or(120.0), "cols")?;
        let rows = valid_dimension(options.rows.unwrap_or(30.0), "rows")?;

        let spawned = pty::spawn(&SpawnOptions {
            shell: &shell,
            args: &args,
            cwd: &cwd,
            env: options.env.as_ref(),
            cols,
            rows,
        })?;

        let info = ShellInfo {
            id: reservation
                .map(|reservation| reservation.id.clone())
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            shell,
            cwd,
            pid: spawned.pid,
            running: true,
            exit_code: None,
            signal: None,
            created_at: reservation
                .map(|reservation| reservation.created_at.clone())
                .unwrap_or_else(iso_now),
        };
        let session = Arc::new(Session {
            info: Mutex::new(info.clone()),
            buffer: Mutex::new(Buffer {
                output: Vec::new(),
                start: 0,
                end: 0,
            }),
            changed: Notify::new(),
            pty: spawned.pty,
            closing: AtomicBool::new(false),
            chunks_read: AtomicU64::new(0),
            chunks_buffered: AtomicU64::new(0),
        });
        if let Some(reason) = spawned.exec_failure {
            // Buffered directly: output written just before a PTY hangup can
            // be lost.
            session.append(&format!("execvp(3) failed.: {reason}\r\n"));
        }
        let (drained_tx, drained_rx) = std::sync::mpsc::channel::<()>();
        spawn_reader(session.clone(), spawned.output, drained_tx);
        spawn_exit_watcher(
            session.clone(),
            spawned.child,
            drained_rx,
            self.on_exit.clone(),
        );
        let replaced = {
            let mut inner = lock(&self.inner);
            if inner.closed {
                Err(())
            } else {
                let evicted = slot
                    .exited
                    .as_ref()
                    .and_then(|id| inner.sessions.shift_remove(id));
                inner.sessions.insert(info.id.clone(), session.clone());
                Ok(evicted)
            }
        };
        drop(slot);
        match replaced {
            Err(()) => {
                session.closing.store(true, Ordering::SeqCst);
                kill(&session);
                Err("Shell service is closed".into())
            }
            Ok(evicted) => {
                if let Some(evicted) = evicted {
                    evicted.closing.store(true, Ordering::SeqCst);
                    if lock(&evicted.info).running {
                        kill(&evicted);
                    }
                }
                Ok(info)
            }
        }
    }

    fn get(&self, id: &str) -> Result<Arc<Session>, String> {
        lock(&self.inner)
            .sessions
            .get(id)
            .cloned()
            .ok_or_else(|| format!("Unknown shell session: {id}"))
    }

    pub fn write(&self, id: &str, data: &str) -> Result<(), String> {
        let session = self.get(id)?;
        if !lock(&session.info).running {
            return Err(format!("Shell session has exited: {id}"));
        }
        session
            .pty
            .write(data.as_bytes())
            .map_err(|error| error.to_string())
    }

    pub fn resize(&self, id: &str, cols: f64, rows: f64) -> Result<(), String> {
        let session = self.get(id)?;
        let cols = valid_dimension(cols, "cols")?;
        let rows = valid_dimension(rows, "rows")?;
        session.pty.resize(cols, rows)
    }

    pub async fn read(&self, options: ReadOptions) -> Result<Value, String> {
        let session = self.get(&options.id)?;
        let (start, end) = {
            let buffer = lock(&session.buffer);
            (buffer.start, buffer.end)
        };
        let requested = options.cursor.unwrap_or(start as f64);
        if requested.fract() != 0.0 || requested < 0.0 {
            return Err("cursor must be a non-negative integer".into());
        }
        if requested > end as f64 {
            return Err("cursor is beyond the available shell output".into());
        }
        let requested = requested as usize;
        let wait_ms = options.wait_ms.unwrap_or(0.0);
        if wait_ms.fract() != 0.0 || !(0.0..=30_000.0).contains(&wait_ms) {
            return Err("waitMs must be an integer from 0 to 30000".into());
        }
        if wait_ms > 0.0 {
            let notified = session.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let idle = requested >= lock(&session.buffer).end && lock(&session.info).running;
            if idle {
                let _ = tokio::time::timeout(Duration::from_millis(wait_ms as u64), notified).await;
            }
        }
        // Read before the buffer: once `running` is false, the buffer is final.
        let info = session.info();
        // Copied out so the output reader is not held up while this converts.
        let (cursor, output, truncated) = {
            let buffer = lock(&session.buffer);
            let cursor = requested.max(buffer.start);
            let available = &buffer.output[cursor - buffer.start..];
            let output = available[..available.len().min(MAX_READ_UNITS)].to_vec();
            let truncated = requested < buffer.start || available.len() > MAX_READ_UNITS;
            (cursor, output, truncated)
        };
        let mut result = Map::new();
        result.insert("id".into(), json!(options.id));
        result.insert("output".into(), json!(String::from_utf16_lossy(&output)));
        result.insert("cursor".into(), json!(cursor + output.len()));
        result.insert("truncated".into(), json!(truncated));
        result.insert("running".into(), json!(info.running));
        if let Some(exit_code) = info.exit_code {
            result.insert("exitCode".into(), json!(exit_code));
        }
        if let Some(signal) = info.signal {
            result.insert("signal".into(), json!(signal));
        }
        Ok(Value::Object(result))
    }

    pub fn close(&self, id: &str) -> Result<(), String> {
        let session = self.get(id)?;
        session.closing.store(true, Ordering::SeqCst);
        if lock(&session.info).running {
            kill(&session);
        }
        lock(&self.inner).sessions.shift_remove(id);
        Ok(())
    }

    pub fn list(&self) -> Vec<ShellInfo> {
        let mut sessions: Vec<ShellInfo> = lock(&self.inner)
            .sessions
            .values()
            .map(|session| session.info())
            .collect();
        sessions.sort_by(|left, right| {
            crate::collate::locale_compare(&left.created_at, &right.created_at)
        });
        sessions
    }

    pub async fn read_output(
        &self,
        id: &str,
        cursor: Option<usize>,
        wait_ms: Option<u64>,
    ) -> Result<Value, String> {
        let session = self.get(id)?;
        let notified = session.changed.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let idle = lock(&session.buffer).at_end(cursor) && session.info().running;
        if idle {
            let _ = tokio::time::timeout(
                Duration::from_millis(wait_ms.unwrap_or(0).min(15000)),
                notified,
            )
            .await;
        }
        let info = session.info();
        let page = lock(&session.buffer).page(cursor)?;
        Ok(page.json(info.running, info.exit_code, info.signal))
    }

    pub async fn close_all(&self) {
        let ids: Vec<String> = {
            let mut inner = lock(&self.inner);
            inner.closed = true;
            inner.sessions.keys().cloned().collect()
        };
        for id in ids {
            let _ = self.close(&id);
        }
        let mut startups = self.startups.subscribe();
        let _ = startups.wait_for(|count| *count == 0).await;
    }
}

fn kill(session: &Session) {
    session.pty.hangup();
}

fn spawn_reader(
    session: Arc<Session>,
    mut reader: Box<dyn Read + Send>,
    drained: std::sync::mpsc::Sender<()>,
) {
    std::thread::spawn(move || {
        let mut decoder = Utf8Decoder::default();
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(count) => {
                    session.chunks_read.fetch_add(1, Ordering::SeqCst);
                    session.append(&decoder.write(&chunk[..count]));
                    session.chunks_buffered.fetch_add(1, Ordering::SeqCst);
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        session.append(&decoder.end());
        let _ = drained.send(());
    });
}

fn spawn_exit_watcher(
    session: Arc<Session>,
    mut child: Box<dyn pty::Child>,
    drained: std::sync::mpsc::Receiver<()>,
    on_exit: Option<ExitHook>,
) {
    std::thread::spawn(move || {
        let (exit_code, signal) = child.wait();
        wait_for_output(&session, &drained);
        drop(child);
        let info = {
            let mut info = lock(&session.info);
            info.running = false;
            info.exit_code = exit_code;
            info.signal = signal;
            info.clone()
        };
        session.changed.notify_waiters();
        if !session.closing.load(Ordering::SeqCst)
            && let Some(on_exit) = on_exit
        {
            on_exit(info, session.output());
        }
    });
}

const EXIT_POLL: Duration = Duration::from_millis(20);
const MAX_EXIT_DRAIN: Duration = Duration::from_secs(2);

/// Blocks after the shell exits until its output is buffered, so a read that
/// reports `running: false` already holds everything the shell wrote.
fn wait_for_output(session: &Session, drained: &std::sync::mpsc::Receiver<()>) {
    let reader_running = wait_until_settled(session, drained);
    session.pty.release_terminal();
    if reader_running {
        let _ = drained.recv_timeout(pty::EXIT_DRAIN);
    }
}

/// Returns false once the reader has hit EOF, so everything is buffered.
fn wait_until_settled(session: &Session, drained: &std::sync::mpsc::Receiver<()>) -> bool {
    use std::sync::mpsc::RecvTimeoutError;
    let started = std::time::Instant::now();
    let mut last_read = session.chunks_read.load(Ordering::SeqCst);
    let mut settled_polls = 0;
    loop {
        match drained.recv_timeout(EXIT_POLL) {
            Ok(()) | Err(RecvTimeoutError::Disconnected) => return false,
            Err(RecvTimeoutError::Timeout) => {}
        }
        if started.elapsed() >= MAX_EXIT_DRAIN {
            return true;
        }
        // Without a pending count, closing the terminal and waiting for EOF
        // is all that can be done.
        let Some(pending) = session.pty.pending_output() else {
            return true;
        };
        // A chunk the reader took from the terminal can still be waiting for
        // the buffer lock, which readers of a large buffer hold for a while.
        let buffered = session.chunks_buffered.load(Ordering::SeqCst);
        let read = session.chunks_read.load(Ordering::SeqCst);
        let settled = pending == 0 && read == buffered && read == last_read;
        last_read = read;
        settled_polls = if settled { settled_polls + 1 } else { 0 };
        if settled_polls >= 2 {
            return true;
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn inspector_paginates_all_retained_utf16_output() {
        let mut buffer = Buffer::new();
        assert!(buffer.at_end(None));
        assert!(buffer.at_end(Some(0)));
        buffer.append(&"😀".repeat(MAX_BUFFER_UNITS), MAX_BUFFER_UNITS);
        assert!(!buffer.at_end(None));
        assert!(!buffer.at_end(Some(0)));
        let first = buffer.read(None, false, Some(0), None).unwrap();
        assert_eq!(first["startCursor"], MAX_BUFFER_UNITS);
        assert_eq!(first["hasMore"], true);
        assert_eq!(first, buffer.read(Some(0), false, Some(0), None).unwrap());
        let stale = buffer.read(Some(1), false, Some(0), None).unwrap();
        assert_eq!(stale["truncated"], true);
        let mut cursor = None;
        let mut full = String::new();
        loop {
            let page = buffer.read(cursor, false, Some(0), None).unwrap();
            full.push_str(page["output"].as_str().unwrap());
            cursor = Some(page["cursor"].as_u64().unwrap() as usize);
            if page["hasMore"] == false {
                break;
            }
        }
        assert_eq!(full, "😀".repeat(MAX_BUFFER_UNITS / 2));
        assert_eq!(
            buffer.read(cursor, false, Some(0), None).unwrap()["output"],
            ""
        );
        assert!(
            buffer
                .read(Some(buffer.end + 1), false, None, None)
                .is_err()
        );
    }

    fn service() -> (tempfile::TempDir, ShellService) {
        let directory = tempfile::tempdir().unwrap();
        let service = ShellService::new(MachinePathResolver::new(directory.path()), 2, None);
        (directory, service)
    }

    #[tokio::test]
    async fn future_cursor_fails_without_waiting() {
        let (_directory, service) = service();
        let info = service
            .create(
                CreateOptions {
                    shell: Some("/bin/sh".into()),
                    args: Some(vec!["-c".into(), "sleep 30".into()]),
                    ..Default::default()
                },
                None,
            )
            .unwrap();
        let read = tokio::time::timeout(
            Duration::from_secs(1),
            service.read_output(&info.id, Some(5), Some(15_000)),
        )
        .await
        .expect("a cursor past the end must not long-poll");
        assert!(read.is_err());
        service.close(&info.id).unwrap();
    }

    #[tokio::test]
    async fn empty_running_shell_waits_for_first_output() {
        let (_directory, service) = service();
        for cursor in [Some(0), None] {
            let info = service
                .create(
                    CreateOptions {
                        shell: Some("/bin/sh".into()),
                        args: Some(vec!["-c".into(), "sleep 30".into()]),
                        ..Default::default()
                    },
                    None,
                )
                .unwrap();
            let session = service.get(&info.id).unwrap();
            let read = service.read_output(&info.id, cursor, Some(15000));
            tokio::pin!(read);
            assert!(
                tokio::time::timeout(Duration::from_millis(25), &mut read)
                    .await
                    .is_err(),
                "an empty running shell must wait for output"
            );
            session.append("first output");
            let output = tokio::time::timeout(Duration::from_secs(1), &mut read)
                .await
                .expect("first output must wake the read before wait_ms expires")
                .unwrap();
            assert_eq!(output["output"], "first output");
            assert_eq!(output["cursor"], 12);
            assert_eq!(output["running"], true);
            service.close(&info.id).unwrap();
        }
    }

    #[tokio::test]
    async fn runs_commands_and_reports_exit() {
        let (_directory, service) = service();
        let info = service
            .create(
                CreateOptions {
                    shell: Some("/bin/sh".into()),
                    args: Some(vec![]),
                    ..Default::default()
                },
                None,
            )
            .unwrap();
        service
            .write(&info.id, "printf 'hi%s\\n' there; exit 3\n")
            .unwrap();
        let mut output = String::new();
        let mut cursor = 0.0;
        for _ in 0..50 {
            let result = service
                .read(ReadOptions {
                    id: info.id.clone(),
                    cursor: Some(cursor),
                    wait_ms: Some(200.0),
                })
                .await
                .unwrap();
            output.push_str(result["output"].as_str().unwrap());
            cursor = result["cursor"].as_f64().unwrap();
            if result["running"] == false {
                assert_eq!(result["exitCode"], 3);
                assert_eq!(result["signal"], 0);
                break;
            }
        }
        assert!(output.contains("hithere"), "{output}");
        assert_eq!(
            service
                .read(ReadOptions {
                    id: info.id.clone(),
                    cursor: Some(cursor + 1.0),
                    wait_ms: None
                })
                .await
                .unwrap_err(),
            "cursor is beyond the available shell output"
        );
        assert_eq!(
            service.write(&info.id, "x").unwrap_err(),
            format!("Shell session has exited: {}", info.id)
        );
    }

    #[tokio::test]
    async fn enforces_limits_and_validation() {
        let (_directory, service) = service();
        let options = CreateOptions {
            shell: Some("/bin/sh".into()),
            args: Some(vec![]),
            ..Default::default()
        };
        assert_eq!(
            service
                .create(
                    CreateOptions {
                        cols: Some(0.0),
                        ..options.clone()
                    },
                    None
                )
                .unwrap_err(),
            "cols must be an integer from 1 to 1000"
        );
        let first = service.create(options.clone(), None).unwrap();
        service.create(options.clone(), None).unwrap();
        assert_eq!(
            service.create(options.clone(), None).unwrap_err(),
            "Shell session limit reached: 2"
        );
        assert_eq!(
            service.resize(&first.id, 80.0, 1001.0).unwrap_err(),
            "rows must be an integer from 1 to 1000"
        );
        service.close(&first.id).unwrap();
        assert_eq!(
            service.close(&first.id).unwrap_err(),
            format!("Unknown shell session: {}", first.id)
        );
        service.close_all().await;
        assert_eq!(
            service.create(options, None).unwrap_err(),
            "Shell service is closed"
        );
    }

    #[test]
    fn concurrent_creates_respect_the_session_limit() {
        let (_directory, service) = service();
        let created = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..8)
                .map(|_| {
                    scope.spawn(|| {
                        service.create(
                            CreateOptions {
                                shell: Some("/bin/sh".into()),
                                args: Some(vec!["-c".into(), "sleep 5".into()]),
                                ..CreateOptions::default()
                            },
                            None,
                        )
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| handle.join().unwrap())
                .filter(Result::is_ok)
                .count()
        });
        assert_eq!(created, 2);
        assert_eq!(service.list().len(), 2);
        for info in service.list() {
            service.close(&info.id).unwrap();
        }
    }

    /// Reads the way a model script does: no cursor, until `running` is false.
    async fn read_until_exit(service: &ShellService, id: &str) -> String {
        loop {
            let result = service
                .read(ReadOptions {
                    id: id.into(),
                    cursor: None,
                    wait_ms: Some(5_000.0),
                })
                .await
                .unwrap();
            if result["running"] == false {
                return result["output"].as_str().unwrap().into();
            }
        }
    }

    #[tokio::test]
    async fn keeps_the_last_output_of_a_short_lived_command() {
        let (_directory, service) = service();
        for length in [58_667usize, 58_668, 232_115, 232_116] {
            // A background job keeps the terminal open past the shell's exit.
            let script = format!("sleep 1 & head -c {length} /dev/zero | tr '\\0' A; echo =");
            let info = service
                .create(
                    CreateOptions {
                        shell: Some("/bin/sh".into()),
                        args: Some(vec!["-c".into(), script]),
                        ..Default::default()
                    },
                    None,
                )
                .unwrap();
            let output = read_until_exit(&service, &info.id).await;
            let line: String = output.chars().filter(|c| !c.is_whitespace()).collect();
            assert_eq!(line.len(), length + 1, "{length}");
            assert!(line.ends_with("A="), "{length}");
            service.close(&info.id).unwrap();
        }
    }

    struct LaggingPty {
        pending: Option<usize>,
        released: Arc<AtomicBool>,
    }

    impl Pty for LaggingPty {
        fn write(&self, _: &[u8]) -> std::io::Result<()> {
            Ok(())
        }
        fn resize(&self, _: u16, _: u16) -> Result<(), String> {
            Ok(())
        }
        fn hangup(&self) {}
        fn pending_output(&self) -> Option<usize> {
            self.pending
        }
        fn release_terminal(&self) {
            self.released.store(true, Ordering::SeqCst);
        }
    }

    fn lagging_session(pending: Option<usize>, released: &Arc<AtomicBool>) -> Arc<Session> {
        Arc::new(Session {
            info: Mutex::new(ShellInfo {
                id: "lagging".into(),
                shell: String::new(),
                cwd: String::new(),
                pid: 1,
                running: true,
                exit_code: None,
                signal: None,
                created_at: String::new(),
            }),
            buffer: Mutex::new(Buffer {
                output: Vec::new(),
                start: 0,
                end: 0,
            }),
            changed: Notify::new(),
            pty: Box::new(LaggingPty {
                pending,
                released: released.clone(),
            }),
            closing: AtomicBool::new(false),
            chunks_read: AtomicU64::new(1),
            chunks_buffered: AtomicU64::new(0),
        })
    }

    #[test]
    fn exit_waits_for_a_chunk_still_on_its_way_to_the_buffer() {
        let released = Arc::new(AtomicBool::new(false));
        let session = lagging_session(Some(0), &released);
        session.append("AAAA");
        let (drained_tx, drained_rx) = std::sync::mpsc::channel::<()>();
        // The terminal is empty, but the reader's last chunk waits on the
        // buffer lock longer than the old fixed drain allowed.
        let reader = {
            let session = session.clone();
            std::thread::spawn(move || {
                std::thread::sleep(pty::EXIT_DRAIN * 3);
                session.append("==\n");
                session.chunks_buffered.fetch_add(1, Ordering::SeqCst);
                drained_tx
            })
        };
        wait_for_output(&session, &drained_rx);
        assert_eq!(session.output(), "AAAA==\n");
        assert!(released.load(Ordering::SeqCst));
        drop(reader.join().unwrap());
    }

    #[test]
    fn exit_releases_the_terminal_without_a_pending_count() {
        let released = Arc::new(AtomicBool::new(false));
        let session = lagging_session(None, &released);
        let (drained_tx, drained_rx) = std::sync::mpsc::channel::<()>();
        // The reader only reaches EOF once the terminal is released.
        let reader = {
            let session = session.clone();
            let released = released.clone();
            std::thread::spawn(move || {
                while !released.load(Ordering::SeqCst) {
                    std::thread::sleep(EXIT_POLL);
                }
                session.append("tail");
                let _ = drained_tx.send(());
            })
        };
        wait_for_output(&session, &drained_rx);
        assert_eq!(session.output(), "tail");
        reader.join().unwrap();
    }

    #[test]
    fn exit_releases_the_terminal_after_the_reader_stops_early() {
        let released = Arc::new(AtomicBool::new(false));
        let session = lagging_session(Some(0), &released);
        let (drained_tx, drained_rx) = std::sync::mpsc::channel::<()>();
        drained_tx.send(()).unwrap();
        wait_for_output(&session, &drained_rx);
        assert!(released.load(Ordering::SeqCst));
    }
}
