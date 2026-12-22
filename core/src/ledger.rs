use crate::models::{TokenCounts, ToolId};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelSnapshot {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub requests: u64,
}

impl ModelSnapshot {
    pub fn to_tokens(&self) -> TokenCounts {
        TokenCounts {
            input: self.input,
            output: self.output,
            cache_read: self.cache_read,
            cache_write: self.cache_write,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileSnapshot {
    pub tool: ToolId,
    pub project_key: String,
    pub file_path: String,
    pub is_top_level: bool,
    pub size: u64,
    pub mtime_ms: u64,
    pub models: HashMap<String, ModelSnapshot>,
    #[serde(default)]
    pub active_time_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_timestamp: Option<String>,
    #[serde(default)]
    pub deleted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LedgerFile {
    version: u32,
    files: HashMap<String, FileSnapshot>,
}

pub struct HistoryLedger {
    path: Option<PathBuf>,
    files: HashMap<String, FileSnapshot>,
    dirty: bool,
}

pub fn default_ledger_path() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("ai-usage")
        .join("history.json")
}

fn entry_key(tool: ToolId, file_path: &str) -> String {
    let prefix = match tool {
        ToolId::Claude => "claude",
        ToolId::Antigravity => "antigravity",
        ToolId::Codex => "codex",
    };
    format!("{prefix}::{file_path}")
}

impl HistoryLedger {
    pub fn load(path: PathBuf) -> Self {
        let files = fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<LedgerFile>(&s).ok())
            .map(|lf| lf.files)
            .unwrap_or_default();

        Self {
            path: Some(path),
            files,
            dirty: false,
        }
    }

    pub fn disabled() -> Self {
        Self {
            path: None,
            files: HashMap::new(),
            dirty: false,
        }
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    pub fn is_up_to_date(&self, tool: ToolId, file_path: &str, size: u64, mtime_ms: u64) -> bool {
        let key = entry_key(tool, file_path);
        match self.files.get(&key) {
            Some(existing) => !existing.deleted && existing.size == size && existing.mtime_ms == mtime_ms,
            None => false,
        }
    }

    pub fn upsert(&mut self, snapshot: FileSnapshot) {
        if snapshot.models.is_empty() && snapshot.active_time_ms == 0 {
            return;
        }
        let key = entry_key(snapshot.tool, &snapshot.file_path);
        if self.files.get(&key) == Some(&snapshot) {
            return;
        }
        self.files.insert(key, snapshot);
        self.dirty = true;
    }

    /// Mark snapshots belonging to `project_keys` that are no longer present in `live_file_paths`
    /// as `deleted = true`, preserving their recorded tokens/cost/time.
    /// Returns all archived (missing-from-disk) snapshots for those `project_keys`.
    pub fn sync_and_get_archived(
        &mut self,
        tool: ToolId,
        project_keys: &HashSet<String>,
        live_file_paths: &HashSet<String>,
    ) -> Vec<FileSnapshot> {
        let mut archived = Vec::new();
        for snap in self.files.values_mut() {
            if snap.tool != tool || !project_keys.contains(&snap.project_key) {
                continue;
            }
            if !live_file_paths.contains(&snap.file_path) {
                if !snap.deleted {
                    snap.deleted = true;
                    self.dirty = true;
                }
                archived.push(snap.clone());
            }
        }
        archived
    }

    pub fn save_if_dirty(&mut self) {
        if !self.dirty {
            return;
        }
        let Some(ref path) = self.path else {
            self.dirty = false;
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let lf = LedgerFile {
            version: 1,
            files: self.files.clone(),
        };
        let Ok(json) = serde_json::to_string(&lf) else {
            return;
        };
        let tmp_path = path.with_extension("json.tmp");
        if fs::write(&tmp_path, json).is_ok() {
            if fs::rename(&tmp_path, path).is_ok() {
                self.dirty = false;
            } else {
                let _ = fs::remove_file(&tmp_path);
            }
        }
    }
}
