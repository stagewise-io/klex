//! Shared, bounded attribution for successful MCP filesystem mutations.
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::json;
use tokio::sync::{Notify, watch};

use crate::logger::Logger;

const CAPACITY: usize = 5_000;
/// Edits are attribution only, so up to this much is lost on a crash in
/// exchange for keeping disk writes off the tool-call path.
const PERSIST_DEBOUNCE: Duration = Duration::from_secs(5);
/// A failed write is retried, backing off up to `MAX_RETRY` so a full disk
/// logs a few lines rather than one every debounce.
const FIRST_RETRY: Duration = Duration::from_secs(30);
const MAX_RETRY: Duration = Duration::from_secs(300);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotEdit {
    pub path: PathBuf,
    pub principal_id: String,
    pub edited_at: String,
    pub operation: String,
}

struct State {
    entries: Vec<BotEdit>,
    version: u64,
    persisted: u64,
}

pub struct BotEditLedger {
    file: PathBuf,
    state: Mutex<State>,
    /// Held across a whole write so an older snapshot never replaces a newer one.
    writing: Mutex<()>,
    changed: Notify,
    debounce: Duration,
    first_retry: Duration,
    logger: Logger,
    stop: watch::Sender<bool>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn persist(path: &Path, value: &impl Serialize) -> std::io::Result<()> {
    use std::io::Write;
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("Missing parent"))?;
    std::fs::create_dir_all(parent)?;
    let temp = parent.join(format!(".inspector-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        serde_json::to_writer(&mut file, value)?;
        file.flush()?;
        file.sync_all()?;
        std::fs::rename(&temp, path)
    })();
    let _ = std::fs::remove_file(temp);
    result
}

/// Loads a rebuildable inspector cache. A file that no longer parses is moved
/// aside so the daemon still starts.
pub(crate) fn load<T: DeserializeOwned + Default>(
    file: &Path,
    logger: &Logger,
) -> std::io::Result<T> {
    let bytes = match std::fs::read(file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(T::default()),
        Err(error) => return Err(error),
    };
    match serde_json::from_slice(&bytes) {
        Ok(value) => Ok(value),
        Err(error) => {
            let aside = file.with_extension("json.corrupt");
            let moved = std::fs::rename(file, &aside);
            logger.warn(
                json!({
                    "file": crate::paths::display(file),
                    "error": error.to_string(),
                    "movedTo": moved.is_ok().then(|| crate::paths::display(&aside)),
                }),
                "Discarded unreadable inspector cache",
            );
            Ok(T::default())
        }
    }
}

impl BotEditLedger {
    pub fn open(data_dir: &Path, logger: Logger) -> std::io::Result<Self> {
        let file = data_dir.join("file-edits.json");
        let mut entries: Vec<BotEdit> = load(&file, &logger)?;
        entries.sort_by(|a, b| a.edited_at.cmp(&b.edited_at));
        entries.drain(..entries.len().saturating_sub(CAPACITY));
        Ok(Self {
            file,
            state: Mutex::new(State {
                entries,
                version: 0,
                persisted: 0,
            }),
            writing: Mutex::new(()),
            changed: Notify::new(),
            debounce: PERSIST_DEBOUNCE,
            first_retry: FIRST_RETRY,
            logger,
            stop: watch::channel(false).0,
            task: Mutex::new(None),
        })
    }

    /// Writes recorded edits in the background, at most once per debounce.
    pub fn spawn_persister(self: &Arc<Self>) {
        let ledger = self.clone();
        let mut stopping = self.stop.subscribe();
        let task = tokio::spawn(async move {
            let mut retry: Option<Duration> = None;
            loop {
                if retry.is_none() {
                    tokio::select! {
                        biased;
                        _ = stopping.changed() => break,
                        () = ledger.changed.notified() => {}
                    }
                }
                tokio::select! {
                    biased;
                    _ = stopping.changed() => break,
                    () = tokio::time::sleep(retry.unwrap_or(ledger.debounce)) => {}
                }
                retry = if ledger.flush_logged().await {
                    None
                } else {
                    Some(retry.map_or(ledger.first_retry, |delay| (delay * 2).min(MAX_RETRY)))
                };
            }
        });
        *lock(&self.task) = Some(task);
    }

    /// Stops the persister and writes any edits it had not written yet.
    pub async fn close(self: &Arc<Self>) {
        self.stop.send_replace(true);
        let task = lock(&self.task).take();
        if let Some(task) = task {
            let _ = task.await;
        }
        self.flush_logged().await;
    }

    async fn flush_logged(self: &Arc<Self>) -> bool {
        let ledger = self.clone();
        let result = tokio::task::spawn_blocking(move || ledger.flush())
            .await
            .unwrap_or_else(|e| Err(std::io::Error::other(e)));
        if let Err(error) = &result {
            self.logger.error(
                json!({"error": error.to_string()}),
                "Bot edit ledger persistence failed",
            );
        }
        result.is_ok()
    }

    fn flush(&self) -> std::io::Result<()> {
        let _writing = lock(&self.writing);
        let (version, entries) = {
            let state = lock(&self.state);
            if state.version == state.persisted {
                return Ok(());
            }
            (state.version, state.entries.clone())
        };
        persist(&self.file, &entries)?;
        lock(&self.state).persisted = version;
        Ok(())
    }

    pub fn record(&self, path: PathBuf, principal_id: &str, operation: &str) {
        {
            let mut state = lock(&self.state);
            state.entries.retain(|entry| entry.path != path);
            state.entries.push(BotEdit {
                path,
                principal_id: principal_id.into(),
                edited_at: crate::time::iso_now(),
                operation: operation.into(),
            });
            if state.entries.len() > CAPACITY {
                state.entries.remove(0);
            }
            state.version += 1;
        }
        self.changed.notify_one();
    }

    pub fn lookup(&self, path: &Path, directory: bool) -> Option<BotEdit> {
        lock(&self.state)
            .entries
            .iter()
            .rev()
            .find(|entry| entry.path == path || (directory && entry.path.starts_with(path)))
            .cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(dir: &Path) -> BotEditLedger {
        BotEditLedger::open(dir, Logger::silent()).unwrap()
    }

    fn len(ledger: &BotEditLedger) -> usize {
        lock(&ledger.state).entries.len()
    }

    #[test]
    fn records_reloads_and_looks_up_descendants() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = open(dir.path());
        ledger.record(PathBuf::from("/work/folder"), "one", "mkdir");
        ledger.record(PathBuf::from("/work/folder/a"), "two", "write");
        ledger.record(PathBuf::from("/work/folder-other/b"), "three", "delete");
        assert_eq!(
            ledger
                .lookup(Path::new("/work/folder"), true)
                .unwrap()
                .principal_id,
            "two"
        );
        assert_eq!(
            ledger
                .lookup(Path::new("/work/folder"), false)
                .unwrap()
                .principal_id,
            "one"
        );
        ledger.record(PathBuf::from("/work/folder/a"), "one", "multiEdit");
        ledger.flush().unwrap();
        let loaded = open(dir.path());
        assert_eq!(len(&loaded), 3);
        let edit = loaded.lookup(Path::new("/work/folder/a"), false).unwrap();
        assert_eq!(edit.operation, "multiEdit");
        assert!(crate::time::parse_iso(&edit.edited_at).is_some());
    }

    #[test]
    fn caps_loaded_and_updated_paths() {
        let dir = tempfile::tempdir().unwrap();
        let entries: Vec<_> = (0..CAPACITY + 10)
            .map(|i| BotEdit {
                path: PathBuf::from(format!("/work/{i}")),
                principal_id: "bot".into(),
                edited_at: crate::time::iso(i as i64),
                operation: "write".into(),
            })
            .collect();
        persist(&dir.path().join("file-edits.json"), &entries).unwrap();
        let ledger = open(dir.path());
        assert_eq!(len(&ledger), CAPACITY);
        assert!(ledger.lookup(Path::new("/work/9"), false).is_none());
        ledger.record(PathBuf::from("/new"), "bot", "write");
        assert!(ledger.lookup(Path::new("/work/10"), false).is_none());
        ledger.flush().unwrap();
        assert_eq!(len(&open(dir.path())), CAPACITY);
    }

    #[tokio::test]
    async fn persists_in_the_background_after_the_debounce() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file-edits.json");
        let mut ledger = open(dir.path());
        ledger.debounce = Duration::from_millis(100);
        let ledger = Arc::new(ledger);
        ledger.spawn_persister();
        for i in 0..20 {
            ledger.record(PathBuf::from(format!("/work/{i}")), "bot", "write");
        }
        assert!(!file.exists(), "recording must not write synchronously");
        for _ in 0..100 {
            if file.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(len(&open(dir.path())), 20);
        ledger.close().await;
    }

    #[tokio::test]
    async fn close_writes_pending_edits_without_waiting_for_the_debounce() {
        let dir = tempfile::tempdir().unwrap();
        let mut ledger = open(dir.path());
        ledger.debounce = Duration::from_secs(3600);
        let ledger = Arc::new(ledger);
        ledger.spawn_persister();
        ledger.record(PathBuf::from("/work/a"), "bot", "write");
        tokio::time::timeout(Duration::from_secs(5), ledger.close())
            .await
            .unwrap();
        assert_eq!(len(&open(dir.path())), 1);
    }

    #[tokio::test]
    async fn persistence_failures_do_not_fail_recording() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let ledger = Arc::new(open(&data));
        std::fs::write(&data, "not a directory").unwrap();
        ledger.record(PathBuf::from("/work/a"), "bot", "write");
        assert!(ledger.flush().is_err());
        ledger.close().await;
        assert!(ledger.lookup(Path::new("/work/a"), false).is_some());
    }

    #[tokio::test]
    async fn retries_a_failed_write_without_another_edit() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let mut ledger = open(&data);
        ledger.debounce = Duration::from_millis(20);
        ledger.first_retry = Duration::from_millis(50);
        let ledger = Arc::new(ledger);
        std::fs::write(&data, "not a directory").unwrap();
        ledger.spawn_persister();
        ledger.record(PathBuf::from("/work/a"), "bot", "write");
        tokio::time::sleep(Duration::from_millis(100)).await;
        std::fs::remove_file(&data).unwrap();
        for _ in 0..100 {
            if data.join("file-edits.json").exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(len(&open(&data)), 1);
        ledger.close().await;
    }

    #[test]
    fn moves_an_unreadable_file_aside_and_starts_empty() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file-edits.json");
        std::fs::write(&file, "{trunc").unwrap();
        let ledger = open(dir.path());
        assert_eq!(len(&ledger), 0);
        assert!(!file.exists());
        assert_eq!(
            std::fs::read_to_string(dir.path().join("file-edits.json.corrupt")).unwrap(),
            "{trunc"
        );
        ledger.record(PathBuf::from("/work/a"), "bot", "write");
        ledger.flush().unwrap();
        assert_eq!(len(&open(dir.path())), 1);
    }
}
