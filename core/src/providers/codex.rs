use crate::models::{TokenCounts, ToolId, ToolUsage};
use std::collections::HashMap;
use std::path::PathBuf;

pub fn codex_usage(enabled: bool) -> ToolUsage {
    let codex_dir = dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".codex")
        .join("sessions");

    ToolUsage {
        tool: ToolId::Codex,
        display_name: "Codex".to_string(),
        enabled,
        available: codex_dir.exists(),
        sessions: 0,
        archived_sessions: 0,
        models: HashMap::new(),
        totals: TokenCounts::default(),
        total_tokens: 0,
        total_cost_usd: 0.0,
        active_time_ms: 0,
        last_updated_at: None,
    }
}
