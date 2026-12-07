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

    fn find_matching_project_dirs(&self, workspace_paths: &[String]) -> Vec<PathBuf> {
        let base = self.projects_dir();
        if !base.exists() {
            return Vec::new();
        }

        let mut dirs_found = HashSet::new();
        for ws in workspace_paths {
            let resolved = fs::canonicalize(ws).unwrap_or_else(|_| PathBuf::from(ws));
            let s = resolved.to_string_lossy();
            let enc1: String = s
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' })
                .collect();
            let enc2 = s.replace('/', "-");
            for enc in [enc1, enc2] {
                let candidate = base.join(enc);
                if candidate.exists() {
                    dirs_found.insert(candidate);
                }
            }
        }
        dirs_found.into_iter().collect()
    }

    pub fn watch_paths(&self, workspace_paths: &[String]) -> Vec<String> {
        let matched = self.find_matching_project_dirs(workspace_paths);
        if !matched.is_empty() {
            return matched
                .into_iter()
                .map(|p| p.to_string_lossy().into_owned())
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
    ) -> ToolUsage {
        let project_dirs = self.find_matching_project_dirs(workspace_paths);
        let mut all_files: Vec<(PathBuf, bool)> = Vec::new();

        for dir in &project_dirs {
            for entry in WalkDir::new(dir).into_iter().filter_map(Result::ok) {
                if entry.file_type().is_file()
                    && entry.path().extension().and_then(|e| e.to_str()) == Some("jsonl")
                {
                    let is_top_level = entry.path().parent() == Some(dir.as_path());
                    all_files.push((entry.into_path(), is_top_level));
                }
            }
        }

        // Pull existing caches out for parallel update
        let tasks: Vec<(PathBuf, bool, Option<FileCache>)> = all_files
            .into_iter()
            .map(|(p, top)| {
                let cached = self.file_cache.remove(&p);
                (p, top, cached)
            })
            .collect();

        let updated: Vec<(PathBuf, bool, Option<FileCache>)> = tasks
            .into_par_iter()
            .map(|(path, is_top, existing)| {
                let next = update_claude_file(&path, existing);
                (path, is_top, next)
            })
            .collect();

        let mut models: HashMap<String, ModelUsage> = HashMap::new();
        let mut sessions: u64 = 0;
        let mut last_updated_at: Option<String> = None;
        let mut all_timestamps: Vec<u64> = Vec::new();

        for (path, is_top, cache_opt) in updated {
            let Some(cache) = cache_opt else {
                continue;
            };
            if !cache.timestamps_ms.is_empty() {
                all_timestamps.extend_from_slice(&cache.timestamps_ms);
            }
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
                }
            }
            self.file_cache.insert(path, cache);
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

        let active_time_ms = compute_active_time_ms(&mut all_timestamps, idle_cap_ms);

        ToolUsage {
            tool: ToolId::Claude,
            display_name: "Claude Code".to_string(),
            enabled: true,
            available: !project_dirs.is_empty() || self.projects_dir().exists(),
            sessions,
            models,
            total_tokens: totals.total(),
            totals,
            total_cost_usd,
            active_time_ms,
            last_updated_at,
        }
    }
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

        let mut provider = ClaudeProvider::new(Some(tmp.clone()));
        let pricing = HashMap::new();
        let u1 = provider.get_usage(&[repo_path.to_string()], &pricing, 300_000);
        assert_eq!(u1.sessions, 1);
        assert_eq!(u1.total_tokens, 100 + 150 + 1000 + 200 + 75);
        assert_eq!(u1.active_time_ms, 1000);

        let mut f_app = fs::OpenOptions::new().append(true).open(&main_file).unwrap();
        writeln!(
            f_app,
            r#"{{"requestId":"r3","message":{{"id":"m3","model":"claude-sonnet-5-5","usage":{{"input_tokens":10,"output_tokens":20}}}}}}"#
        )
        .unwrap();

        let u2 = provider.get_usage(&[repo_path.to_string()], &pricing, 300_000);
        assert_eq!(u2.total_tokens, u1.total_tokens + 30);

        let _ = fs::remove_dir_all(&tmp);
    }
}
