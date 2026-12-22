use crate::ledger::{FileSnapshot, HistoryLedger, ModelSnapshot};
use crate::models::{ModelUsage, PartialModelPricing, TokenCounts, ToolId, ToolUsage};
use crate::pricing::{calculate_cost_usd, resolve_model_pricing};
use crate::time_utils::{compute_active_time_ms, parse_iso8601_ms};
use rayon::prelude::*;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use walkdir::WalkDir;

#[derive(Debug, Clone)]
struct RequestEntry {
    model: String,
    tokens: TokenCounts,
}

#[derive(Debug, Clone)]
struct FileCache {
    byte_offset: u64,
    mtime: Option<SystemTime>,
    remainder: String,
    entries: HashMap<String, RequestEntry>,
    timestamps_ms: Vec<u64>,
    last_timestamp: Option<String>,
}

pub struct ClaudeProvider {
    file_cache: HashMap<PathBuf, FileCache>,
    projects_dir_override: Option<PathBuf>,
}

impl ClaudeProvider {
    pub fn new(projects_dir_override: Option<PathBuf>) -> Self {
        Self {
            file_cache: HashMap::new(),
            projects_dir_override,
        }
    }

    pub fn set_projects_dir(&mut self, dir: Option<PathBuf>) {
        if self.projects_dir_override != dir {
            self.projects_dir_override = dir;
            self.file_cache.clear();
        }
    }

    fn projects_dir(&self) -> PathBuf {
        if let Some(ref d) = self.projects_dir_override {
            return d.clone();
        }
        dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".claude")
            .join("projects")
    }

    fn candidate_project_keys(&self, workspace_paths: &[String]) -> HashSet<String> {
        let mut keys = HashSet::new();
        for ws in workspace_paths {
            let resolved = fs::canonicalize(ws).unwrap_or_else(|_| PathBuf::from(ws));
            let s = resolved.to_string_lossy();
            let enc1: String = s
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' })
                .collect();
            let enc2 = s.replace('/', "-");
            keys.insert(enc1);
            keys.insert(enc2);
        }
        keys
    }

    fn find_matching_project_dirs(&self, workspace_paths: &[String]) -> Vec<(String, PathBuf)> {
        let base = self.projects_dir();
        if !base.exists() {
            return Vec::new();
        }

        let mut dirs_found: HashMap<String, PathBuf> = HashMap::new();
        for enc in self.candidate_project_keys(workspace_paths) {
            let candidate = base.join(&enc);
            if candidate.exists() {
                dirs_found.insert(enc, candidate);
            }
        }
        dirs_found.into_iter().collect()
    }

    pub fn watch_paths(&self, workspace_paths: &[String]) -> Vec<String> {
        let matched = self.find_matching_project_dirs(workspace_paths);
        if !matched.is_empty() {
            return matched
                .into_iter()
                .map(|(_, p)| p.to_string_lossy().into_owned())
                .collect();
        }
        let base = self.projects_dir();
        if base.exists() {
            vec![base.to_string_lossy().into_owned()]
        } else {
            Vec::new()
        }
    }

    pub fn get_usage(
        &mut self,
        workspace_paths: &[String],
        custom_pricing: &HashMap<String, PartialModelPricing>,
        idle_cap_ms: u64,
        ledger: &mut HistoryLedger,
    ) -> ToolUsage {
        let project_keys = self.candidate_project_keys(workspace_paths);
        let project_dirs = self.find_matching_project_dirs(workspace_paths);
        let mut all_files: Vec<(String, PathBuf, bool)> = Vec::new();

        for (proj_key, dir) in &project_dirs {
            for entry in WalkDir::new(dir).into_iter().filter_map(Result::ok) {
                if entry.file_type().is_file()
                    && entry.path().extension().and_then(|e| e.to_str()) == Some("jsonl")
                {
                    let is_top_level = entry.path().parent() == Some(dir.as_path());
                    all_files.push((proj_key.clone(), entry.into_path(), is_top_level));
                }
            }
        }

        // Pull existing caches out for parallel update
        let tasks: Vec<(String, PathBuf, bool, Option<FileCache>)> = all_files
            .into_iter()
            .map(|(pk, p, top)| {
                let cached = self.file_cache.remove(&p);
                (pk, p, top, cached)
            })
            .collect();

        let updated: Vec<(String, PathBuf, bool, Option<FileCache>)> = tasks
            .into_par_iter()
            .map(|(pk, path, is_top, existing)| {
                let next = update_claude_file(&path, existing);
                (pk, path, is_top, next)
            })
            .collect();

        let mut models: HashMap<String, ModelUsage> = HashMap::new();
        let mut sessions: u64 = 0;
        let mut archived_sessions: u64 = 0;
        let mut archived_active_time_ms: u64 = 0;
        let mut last_updated_at: Option<String> = None;
        let mut all_timestamps: Vec<u64> = Vec::new();
        let mut live_file_paths: HashSet<String> = HashSet::new();

        for (proj_key, path, is_top, cache_opt) in updated {
            let Some(cache) = cache_opt else {
                continue;
            };
            let path_str = path.to_string_lossy().into_owned();
            live_file_paths.insert(path_str.clone());

            if !cache.timestamps_ms.is_empty() {
                all_timestamps.extend_from_slice(&cache.timestamps_ms);
            }

            let mtime_ms = system_time_to_ms(cache.mtime);
            let need_snapshot = !ledger.is_up_to_date(ToolId::Claude, &path_str, cache.byte_offset, mtime_ms);
            let mut snap_models: Option<HashMap<String, ModelSnapshot>> = if need_snapshot {
                Some(HashMap::new())
            } else {
                None
            };

            if !cache.entries.is_empty() {
                if is_top {
                    sessions += 1;
                }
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
                let file_active_ms = if is_top && !cache.timestamps_ms.is_empty() {
                    let mut ts_copy = cache.timestamps_ms.clone();
                    compute_active_time_ms(&mut ts_copy, idle_cap_ms)
                } else {
                    0
                };
                ledger.upsert(FileSnapshot {
                    tool: ToolId::Claude,
                    project_key: proj_key,
                    file_path: path_str,
                    is_top_level: is_top,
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

        // Include archived sessions that were cleaned/deleted from disk
        let archived = ledger.sync_and_get_archived(ToolId::Claude, &project_keys, &live_file_paths);
        for snap in archived {
            if snap.is_top_level && !snap.models.is_empty() {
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
            tool: ToolId::Claude,
            display_name: "Claude Code".to_string(),
            enabled: true,
            available: !project_dirs.is_empty() || archived_sessions > 0 || self.projects_dir().exists(),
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

fn update_claude_file(path: &Path, existing: Option<FileCache>) -> Option<FileCache> {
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
                parse_claude_line(trimmed, &mut cache, idx);
            }
            idx += 1;
        }

        cache.remainder = new_remainder;
        cache.byte_offset = size;
        cache.mtime = mtime;
    }

    Some(cache)
}

fn parse_claude_line(line: &str, cache: &mut FileCache, idx: usize) {
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return;
    };
    if let Some(ts) = val.get("timestamp").and_then(|t| t.as_str()) {
        if let Some(ms) = parse_iso8601_ms(ts) {
            cache.timestamps_ms.push(ms);
        }
        if cache.last_timestamp.as_deref().map_or(true, |cur| ts > cur) {
            cache.last_timestamp = Some(ts.to_string());
        }
    }
    let Some(msg) = val.get("message").and_then(|m| m.as_object()) else {
        return;
    };
    let Some(usage) = msg.get("usage").and_then(|u| u.as_object()) else {
        return;
    };

    let model = msg
        .get("model")
        .and_then(|m| m.as_str())
        .unwrap_or("unknown")
        .to_string();

    if model == "<synthetic>" {
        return;
    }

    let msg_id = msg.get("id").and_then(|s| s.as_str()).unwrap_or("");
    let req_id = val.get("requestId").and_then(|s| s.as_str()).unwrap_or("");
    let key = if !msg_id.is_empty() || !req_id.is_empty() {
        format!("{msg_id}:{req_id}")
    } else if let Some(uuid) = val.get("uuid").and_then(|s| s.as_str()) {
        uuid.to_string()
    } else {
        format!("{}:{idx}", cache.byte_offset)
    };

    let tokens = TokenCounts {
        input: usage.get("input_tokens").and_then(|v| v.as_u64()).unwrap_or(0),
        output: usage.get("output_tokens").and_then(|v| v.as_u64()).unwrap_or(0),
        cache_read: usage
            .get("cache_read_input_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
        cache_write: usage
            .get("cache_creation_input_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0),
    };

    if let Some(ts) = val.get("timestamp").and_then(|t| t.as_str()) {
        if cache.last_timestamp.as_deref().map_or(true, |cur| ts > cur) {
            cache.last_timestamp = Some(ts.to_string());
        }
    }

    if tokens.total() == 0 {
        return;
    }

    cache.entries.insert(key, RequestEntry { model, tokens });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn test_claude_dedup_and_incremental() {
        let tmp = std::env::temp_dir().join(format!(
            "ai_usage_rust_claude_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        let repo_path = "/tmp/rust/test-repo";
        let encoded: String = repo_path
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' })
            .collect();
        let proj = tmp.join(encoded);
        let sub = proj.join("s1").join("subagents");
        fs::create_dir_all(&sub).unwrap();

        let main_file = proj.join("s1.jsonl");
        let mut f = File::create(&main_file).unwrap();
        writeln!(
            f,
            r#"{{"requestId":"r1","timestamp":"2026-12-07T10:00:00Z","message":{{"id":"m1","model":"claude-sonnet-5-5","usage":{{"input_tokens":100,"output_tokens":50,"cache_read_input_tokens":1000,"cache_creation_input_tokens":200}}}}}}"#
        )
        .unwrap();
        writeln!(
            f,
            r#"{{"requestId":"r1","timestamp":"2026-12-07T10:00:01Z","message":{{"id":"m1","model":"claude-sonnet-5-5","usage":{{"input_tokens":100,"output_tokens":150,"cache_read_input_tokens":1000,"cache_creation_input_tokens":200}}}}}}"#
        )
        .unwrap();

        let mut sf = File::create(sub.join("a1.jsonl")).unwrap();
        writeln!(
            sf,
            r#"{{"requestId":"r2","message":{{"id":"m2","model":"claude-opus-5","usage":{{"input_tokens":50,"output_tokens":25}}}}}}"#
        )
        .unwrap();

        let ledger_path = tmp.join("history.json");
        let mut ledger = HistoryLedger::load(ledger_path.clone());
        let mut provider = ClaudeProvider::new(Some(tmp.clone()));
        let pricing = HashMap::new();
        let u1 = provider.get_usage(&[repo_path.to_string()], &pricing, 300_000, &mut ledger);
        assert_eq!(u1.sessions, 1);
        assert_eq!(u1.archived_sessions, 0);
        assert_eq!(u1.total_tokens, 100 + 150 + 1000 + 200 + 75);
        assert_eq!(u1.active_time_ms, 1000);

        let mut f_app = fs::OpenOptions::new().append(true).open(&main_file).unwrap();
        writeln!(
            f_app,
            r#"{{"requestId":"r3","message":{{"id":"m3","model":"claude-sonnet-5-5","usage":{{"input_tokens":10,"output_tokens":20}}}}}}"#
        )
        .unwrap();

        let u2 = provider.get_usage(&[repo_path.to_string()], &pricing, 300_000, &mut ledger);
        assert_eq!(u2.total_tokens, u1.total_tokens + 30);
        ledger.save_if_dirty();

        // Simulate Claude cleaning up the entire project directory after 30 days
        fs::remove_dir_all(&proj).unwrap();

        let mut fresh_ledger = HistoryLedger::load(ledger_path);
        let mut fresh_provider = ClaudeProvider::new(Some(tmp.clone()));
        let u3 = fresh_provider.get_usage(&[repo_path.to_string()], &pricing, 300_000, &mut fresh_ledger);
        assert_eq!(u3.sessions, 1);
        assert_eq!(u3.archived_sessions, 1);
        assert_eq!(u3.total_tokens, u2.total_tokens);
        assert_eq!(u3.active_time_ms, 1000);

        let _ = fs::remove_dir_all(&tmp);
    }
}
