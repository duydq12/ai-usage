use crate::ledger::{FileSnapshot, HistoryLedger, ModelSnapshot};
use crate::models::{ModelUsage, PartialModelPricing, TokenCounts, ToolId, ToolUsage};
use crate::pricing::{calculate_cost_usd, resolve_model_pricing};
use crate::time_utils::{compute_active_time_ms, parse_iso8601_ms};
use rayon::prelude::*;
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

#[derive(Debug, Clone)]
struct StepEntry {
    model: String,
    tokens: TokenCounts,
}

#[derive(Debug, Clone)]
struct FileCache {
    byte_offset: u64,
    mtime: Option<SystemTime>,
    remainder: String,
    entries: HashMap<String, StepEntry>,
    timestamps_ms: Vec<u64>,
    last_model: Option<String>,
    last_timestamp: Option<String>,
}

#[derive(Debug, Clone)]
struct ConversationRow {
    conversation_id: String,
    workspace_uris: String,
    parent_conversation_id: String,
}

pub struct AntigravityProvider {
    file_cache: HashMap<PathBuf, FileCache>,
    db_cache: Option<(String, Vec<ConversationRow>)>,
    base_dir_override: Option<PathBuf>,
}

impl AntigravityProvider {
    pub fn new(base_dir_override: Option<PathBuf>) -> Self {
        Self {
            file_cache: HashMap::new(),
            db_cache: None,
            base_dir_override,
        }
    }

    pub fn set_base_dir(&mut self, dir: Option<PathBuf>) {
        if self.base_dir_override != dir {
            self.base_dir_override = dir;
            self.file_cache.clear();
            self.db_cache = None;
        }
    }

    fn base_dir(&self) -> PathBuf {
        if let Some(ref d) = self.base_dir_override {
            return d.clone();
        }
        dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".gemini")
            .join("antigravity")
    }

    fn db_path(&self) -> PathBuf {
        self.base_dir().join("conversation_summaries.db")
    }

    fn transcript_path(&self, conversation_id: &str) -> PathBuf {
        self.base_dir()
            .join("brain")
            .join(conversation_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl")
    }

    fn db_signature(&self, db_path: &Path) -> Option<String> {
        let meta = fs::metadata(db_path).ok()?;
        let db_mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let wal_path = PathBuf::from(format!("{}-wal", db_path.display()));
        let (wal_mtime, wal_size) = fs::metadata(&wal_path)
            .ok()
            .map(|m| {
                let t = m
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                (t, m.len())
            })
            .unwrap_or((0, 0));
        Some(format!("{}:{}:{}:{}", db_mtime, meta.len(), wal_mtime, wal_size))
    }

    fn load_rows(&mut self) -> Vec<ConversationRow> {
        let db_path = self.db_path();
        let Some(sig) = self.db_signature(&db_path) else {
            return Vec::new();
        };

        if let Some((ref cached_sig, ref rows)) = self.db_cache {
            if cached_sig == &sig {
                return rows.clone();
            }
        }

        let rows = query_db(&db_path).unwrap_or_default();
        self.db_cache = Some((sig, rows.clone()));
        rows
    }

    fn find_matching_ids_with_ws(&mut self, workspace_paths: &[String]) -> Vec<(String, String)> {
        let rows = self.load_rows();
        if rows.is_empty() {
            return Vec::new();
        }

        let normalized_ws: Vec<PathBuf> = workspace_paths
            .iter()
            .map(|w| fs::canonicalize(w).unwrap_or_else(|_| PathBuf::from(w)))
            .collect();

        let mut matched: HashMap<String, String> = HashMap::new();
        for row in &rows {
            let Ok(uris) = serde_json::from_str::<Vec<String>>(&row.workspace_uris) else {
                continue;
            };
            for uri in uris {
                if let Some(local) = uri_to_local_path(&uri) {
                    let resolved = fs::canonicalize(&local).unwrap_or(local);
                    if let Some(ws) = normalized_ws
                        .iter()
                        .find(|ws| resolved == **ws || resolved.starts_with(ws))
                    {
                        matched.insert(
                            row.conversation_id.clone(),
                            ws.to_string_lossy().into_owned(),
                        );
                        break;
                    }
                }
            }
        }

        let mut added = true;
        while added {
            added = false;
            for row in &rows {
                if !row.parent_conversation_id.is_empty()
                    && !matched.contains_key(&row.conversation_id)
                {
                    if let Some(ws_key) = matched.get(&row.parent_conversation_id).cloned() {
                        matched.insert(row.conversation_id.clone(), ws_key);
                        added = true;
                    }
                }
            }
        }

        matched.into_iter().collect()
    }

    pub fn watch_paths(&mut self, workspace_paths: &[String]) -> Vec<String> {
        let mut paths = Vec::new();
        let base = self.base_dir();
        if base.exists() {
            paths.push(base.to_string_lossy().into_owned());
        }
        for (id, _) in self.find_matching_ids_with_ws(workspace_paths) {
            let tpath = self.transcript_path(&id);
            if let Some(parent) = tpath.parent() {
                if parent.exists() {
                    paths.push(parent.to_string_lossy().into_owned());
                }
            }
        }
        paths
    }

    pub fn get_usage(
        &mut self,
        workspace_paths: &[String],
        custom_pricing: &HashMap<String, PartialModelPricing>,
        idle_cap_ms: u64,
        ledger: &mut HistoryLedger,
    ) -> ToolUsage {
        let ws_keys: HashSet<String> = workspace_paths
            .iter()
            .map(|w| {
                fs::canonicalize(w)
                    .unwrap_or_else(|_| PathBuf::from(w))
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();

        let ids = self.find_matching_ids_with_ws(workspace_paths);
        let tasks: Vec<(String, PathBuf, Option<FileCache>)> = ids
            .into_iter()
            .map(|(id, ws_key)| {
                let p = self.transcript_path(&id);
                let cached = self.file_cache.remove(&p);
                (ws_key, p, cached)
            })
            .collect();

        let updated: Vec<(String, PathBuf, Option<FileCache>)> = tasks
            .into_par_iter()
            .map(|(ws_key, path, existing)| {
                let next = update_transcript_file(&path, existing);
                (ws_key, path, next)
            })
            .collect();

        let mut models: HashMap<String, ModelUsage> = HashMap::new();
        let mut sessions: u64 = 0;
        let mut archived_sessions: u64 = 0;
        let mut archived_active_time_ms: u64 = 0;
        let mut last_updated_at: Option<String> = None;
        let mut all_timestamps: Vec<u64> = Vec::new();
        let mut live_file_paths: HashSet<String> = HashSet::new();

        for (ws_key, path, cache_opt) in updated {
            let Some(cache) = cache_opt else {
                continue;
            };
            let path_str = path.to_string_lossy().into_owned();
            live_file_paths.insert(path_str.clone());

            if !cache.timestamps_ms.is_empty() {
                all_timestamps.extend_from_slice(&cache.timestamps_ms);
            }

            let mtime_ms = system_time_to_ms(cache.mtime);
            let need_snapshot =
                !ledger.is_up_to_date(ToolId::Antigravity, &path_str, cache.byte_offset, mtime_ms);
            let mut snap_models: Option<HashMap<String, ModelSnapshot>> = if need_snapshot {
                Some(HashMap::new())
            } else {
                None
            };

            if !cache.entries.is_empty() {
                sessions += 1;
                if let Some(ref ts) = cache.last_timestamp {
                    if last_updated_at.as_ref().map_or(true, |cur| ts > cur) {
                        last_updated_at = Some(ts.clone());
                    }
                }
                for entry in cache.entries.values() {
                    let m = models.entry(entry.model.clone()).or_insert_with(|| ModelUsage {
                        model: entry.model.clone(),
                        tokens: TokenCounts::default(),
                        total_tokens: 0,
                        cost_usd: 0.0,
                        requests: 0,
                        pricing: None,
                    });
                    m.tokens.add_assign(&entry.tokens);
                    m.requests += 1;

                    if let Some(ref mut sm) = snap_models {
                        let s = sm.entry(entry.model.clone()).or_default();
                        s.input += entry.tokens.input;
                        s.output += entry.tokens.output;
                        s.cache_read += entry.tokens.cache_read;
                        s.cache_write += entry.tokens.cache_write;
                        s.requests += 1;
                    }
                }
            }

            if let Some(sm) = snap_models {
                let file_active_ms = if !cache.timestamps_ms.is_empty() {
                    let mut ts_copy = cache.timestamps_ms.clone();
                    compute_active_time_ms(&mut ts_copy, idle_cap_ms)
                } else {
                    0
                };
                ledger.upsert(FileSnapshot {
                    tool: ToolId::Antigravity,
                    project_key: ws_key,
                    file_path: path_str,
                    is_top_level: true,
                    size: cache.byte_offset,
                    mtime_ms,
                    models: sm,
                    active_time_ms: file_active_ms,
                    last_timestamp: cache.last_timestamp.clone(),
                    deleted: false,
                });
            }

            self.file_cache.insert(path, cache);
        }

        // Include archived conversations removed from DB/disk
        let archived =
            ledger.sync_and_get_archived(ToolId::Antigravity, &ws_keys, &live_file_paths);
        for snap in archived {
            if !snap.models.is_empty() {
                sessions += 1;
                archived_sessions += 1;
                archived_active_time_ms += snap.active_time_ms;
            }
            if let Some(ref ts) = snap.last_timestamp {
                if last_updated_at.as_ref().map_or(true, |cur| ts > cur) {
                    last_updated_at = Some(ts.clone());
                }
            }
            for (model_name, ms) in snap.models {
                let m = models.entry(model_name.clone()).or_insert_with(|| ModelUsage {
                    model: model_name,
                    tokens: TokenCounts::default(),
                    total_tokens: 0,
                    cost_usd: 0.0,
                    requests: 0,
                    pricing: None,
                });
                let tok = ms.to_tokens();
                m.tokens.add_assign(&tok);
                m.requests += ms.requests;
            }
        }

        let mut totals = TokenCounts::default();
        let mut total_cost_usd = 0.0;
        for m in models.values_mut() {
            m.total_tokens = m.tokens.total();
            let pricing = resolve_model_pricing(&m.model, custom_pricing);
            m.cost_usd = calculate_cost_usd(&m.tokens, &pricing);
            m.pricing = Some(pricing);
            totals.add_assign(&m.tokens);
            total_cost_usd += m.cost_usd;
        }

        let active_time_ms =
            compute_active_time_ms(&mut all_timestamps, idle_cap_ms) + archived_active_time_ms;

        ToolUsage {
            tool: ToolId::Antigravity,
            display_name: "Antigravity".to_string(),
            enabled: true,
            available: self.db_path().exists() || archived_sessions > 0,
            sessions,
            archived_sessions,
            models,
            total_tokens: totals.total(),
            totals,
            total_cost_usd,
            active_time_ms,
            last_updated_at,
        }
    }
}

fn system_time_to_ms(t: Option<SystemTime>) -> u64 {
    t.and_then(|st| st.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn query_db(db_path: &Path) -> rusqlite::Result<Vec<ConversationRow>> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let mut stmt = conn.prepare(
        "SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok(ConversationRow {
                conversation_id: row.get(0)?,
                workspace_uris: row.get(1)?,
                parent_conversation_id: row.get(2)?,
            })
        })?
        .filter_map(Result::ok)
        .collect();
    Ok(rows)
}

fn uri_to_local_path(uri: &str) -> Option<PathBuf> {
    if uri.is_empty() {
        return None;
    }
    if let Some(stripped) = uri.strip_prefix("file://") {
        Some(PathBuf::from(stripped))
    } else {
        Some(PathBuf::from(uri))
    }
}

fn update_transcript_file(path: &Path, existing: Option<FileCache>) -> Option<FileCache> {
    let meta = fs::metadata(path).ok()?;
    let size = meta.len();
    let mtime = meta.modified().ok();

    if let Some(ref cache) = existing {
        if cache.byte_offset == size && cache.mtime == mtime {
            return existing;
        }
    }

    let mut cache = match existing {
        Some(c) if size >= c.byte_offset => c,
        _ => FileCache {
            byte_offset: 0,
            mtime,
            remainder: String::new(),
            entries: HashMap::new(),
            timestamps_ms: Vec::new(),
            last_model: None,
            last_timestamp: None,
        },
    };

    if size > cache.byte_offset {
        let mut file = File::open(path).ok()?;
        file.seek(SeekFrom::Start(cache.byte_offset)).ok()?;
        let to_read = (size - cache.byte_offset) as usize;
        let mut buf = Vec::with_capacity(to_read);
        file.take(to_read as u64).read_to_end(&mut buf).ok()?;

        let chunk = String::from_utf8_lossy(&buf);
        let mut combined = String::with_capacity(cache.remainder.len() + chunk.len());
        combined.push_str(&cache.remainder);
        combined.push_str(&chunk);

        let mut lines = combined.split('\n').peekable();
        let mut new_remainder = String::new();
        let mut idx = 0usize;
        while let Some(line) = lines.next() {
            if lines.peek().is_none() {
                new_remainder = line.to_string();
                break;
            }
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                parse_transcript_line(trimmed, &mut cache, idx);
            }
            idx += 1;
        }

        cache.remainder = new_remainder;
        cache.byte_offset = size;
        cache.mtime = mtime;
    }

    Some(cache)
}

fn parse_transcript_line(line: &str, cache: &mut FileCache, idx: usize) {
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return;
    };
    if let Some(ts) = val.get("created_at").and_then(|t| t.as_str()) {
        if let Some(ms) = parse_iso8601_ms(ts) {
            cache.timestamps_ms.push(ms);
        }
        if cache.last_timestamp.as_deref().map_or(true, |cur| ts > cur) {
            cache.last_timestamp = Some(ts.to_string());
        }
    }
    let input = val.get("input_tokens").and_then(|v| v.as_u64());
    let output = val.get("output_tokens").and_then(|v| v.as_u64());
    let cache_read = val.get("cache_read_tokens").and_then(|v| v.as_u64());
    if input.is_none() && output.is_none() && cache_read.is_none() {
        return;
    }

    let explicit_model = val.get("model").and_then(|m| m.as_str()).filter(|s| !s.is_empty());
    if let Some(m) = explicit_model {
        cache.last_model = Some(m.to_string());
    }
    let model = explicit_model
        .map(|s| s.to_string())
        .or_else(|| cache.last_model.clone())
        .unwrap_or_else(|| "unknown".to_string());
    let key = val
        .get("step_index")
        .and_then(|s| s.as_u64())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("{}:{idx}", cache.byte_offset));

    let tokens = TokenCounts {
        input: input.unwrap_or(0),
        output: output.unwrap_or(0),
        cache_read: cache_read.unwrap_or(0),
        cache_write: 0,
    };

    if let Some(ts) = val.get("created_at").and_then(|t| t.as_str()) {
        if cache.last_timestamp.as_deref().map_or(true, |cur| ts > cur) {
            cache.last_timestamp = Some(ts.to_string());
        }
    }

    cache.entries.insert(key, StepEntry { model, tokens });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn test_antigravity_workspace_and_transcript() {
        let tmp = std::env::temp_dir().join(format!(
            "ai_usage_rust_ag_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let repo = "/tmp/rust/ag-repo";
        let other = "/tmp/rust/other-repo";
        let db_path = tmp.join("conversation_summaries.db");

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute(
                "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL, parent_conversation_id TEXT NOT NULL DEFAULT '')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES ('c1', ?1, '')",
                [serde_json::to_string(&vec![format!("file://{repo}")]).unwrap()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES ('c-child', '[]', 'c1')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES ('c-other', ?1, '')",
                [serde_json::to_string(&vec![format!("file://{other}")]).unwrap()],
            )
            .unwrap();
        }

        for (cid, input, cache_read, output) in [
            ("c1", 1000, 2000, 300),
            ("c-child", 500, 0, 100),
            ("c-other", 99999, 0, 99999),
        ] {
            let dir = tmp.join("brain").join(cid).join(".system_generated").join("logs");
            fs::create_dir_all(&dir).unwrap();
            let mut f = File::create(dir.join("transcript.jsonl")).unwrap();
            writeln!(
                f,
                r#"{{"step_index":1,"model":"gemini-4-hydrogen-medium","input_tokens":{input},"cache_read_tokens":{cache_read},"output_tokens":{output}}}"#
            )
            .unwrap();
        }

        let ledger_path = tmp.join("history.json");
        let mut ledger = HistoryLedger::load(ledger_path.clone());
        let mut provider = AntigravityProvider::new(Some(tmp.clone()));
        let usage = provider.get_usage(&[repo.to_string()], &HashMap::new(), 300_000, &mut ledger);
        assert_eq!(usage.sessions, 2);
        assert_eq!(usage.archived_sessions, 0);
        assert_eq!(usage.totals.input, 1500);
        assert_eq!(usage.totals.cache_read, 2000);
        assert_eq!(usage.totals.output, 400);
        assert_eq!(usage.total_tokens, 3900);
        ledger.save_if_dirty();

        // Simulate deleting transcript c1 from disk
        fs::remove_dir_all(tmp.join("brain").join("c1")).unwrap();
        let mut fresh_ledger = HistoryLedger::load(ledger_path);
        let mut fresh_provider = AntigravityProvider::new(Some(tmp.clone()));
        let after = fresh_provider.get_usage(&[repo.to_string()], &HashMap::new(), 300_000, &mut fresh_ledger);
        assert_eq!(after.sessions, 2);
        assert_eq!(after.archived_sessions, 1);
        assert_eq!(after.total_tokens, 3900);

        let _ = fs::remove_dir_all(&tmp);
    }
}
