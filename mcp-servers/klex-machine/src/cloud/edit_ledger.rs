//! Shared, bounded attribution for successful MCP filesystem mutations.
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

const CAPACITY: usize = 5_000;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotEdit {
    pub path: PathBuf,
    pub principal_id: String,
    pub edited_at: String,
    pub operation: String,
}

pub struct BotEditLedger {
    file: PathBuf,
    entries: Mutex<Vec<BotEdit>>,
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

impl BotEditLedger {
    pub fn open(data_dir: &Path) -> std::io::Result<Self> {
        let file = data_dir.join("file-edits.json");
        let mut entries: Vec<BotEdit> = match std::fs::read(&file) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => return Err(error),
        };
        entries.sort_by(|a, b| a.edited_at.cmp(&b.edited_at));
        entries.drain(..entries.len().saturating_sub(CAPACITY));
        Ok(Self {
            file,
            entries: Mutex::new(entries),
        })
    }

    pub fn record(
        &self,
        path: PathBuf,
        principal_id: &str,
        operation: &str,
    ) -> std::io::Result<()> {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries.retain(|entry| entry.path != path);
        entries.push(BotEdit {
            path,
            principal_id: principal_id.into(),
            edited_at: crate::time::iso_now(),
            operation: operation.into(),
        });
        if entries.len() > CAPACITY {
            entries.remove(0);
        }
        persist(&self.file, &*entries)
    }

    pub fn lookup(&self, path: &Path, directory: bool) -> Option<BotEdit> {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .rev()
            .find(|entry| entry.path == path || (directory && entry.path.starts_with(path)))
            .cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn records_reloads_and_looks_up_descendants() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = BotEditLedger::open(dir.path()).unwrap();
        ledger
            .record(PathBuf::from("/work/folder"), "one", "mkdir")
            .unwrap();
        ledger
            .record(PathBuf::from("/work/folder/a"), "two", "write")
            .unwrap();
        ledger
            .record(PathBuf::from("/work/folder-other/b"), "three", "delete")
            .unwrap();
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
        ledger
            .record(PathBuf::from("/work/folder/a"), "one", "multiEdit")
            .unwrap();
        let loaded = BotEditLedger::open(dir.path()).unwrap();
        assert_eq!(loaded.entries.lock().unwrap().len(), 3);
        assert_eq!(
            loaded
                .lookup(Path::new("/work/folder/a"), false)
                .unwrap()
                .operation,
            "multiEdit"
        );
        assert!(
            crate::time::parse_iso(
                &loaded
                    .lookup(Path::new("/work/folder/a"), false)
                    .unwrap()
                    .edited_at
            )
            .is_some()
        );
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
        let ledger = BotEditLedger::open(dir.path()).unwrap();
        assert_eq!(ledger.entries.lock().unwrap().len(), CAPACITY);
        assert!(ledger.lookup(Path::new("/work/9"), false).is_none());
        ledger
            .record(PathBuf::from("/new"), "bot", "write")
            .unwrap();
        assert!(ledger.lookup(Path::new("/work/10"), false).is_none());
        assert_eq!(
            BotEditLedger::open(dir.path())
                .unwrap()
                .entries
                .lock()
                .unwrap()
                .len(),
            CAPACITY
        );
    }
}
