use ai_usage_core::ledger::{default_ledger_path, HistoryLedger};
use ai_usage_core::models::{
    PartialModelPricing, RepoUsageSummary, TokenCounts, ToolId, ToolUsage,
};
use ai_usage_core::providers::antigravity::AntigravityProvider;
use ai_usage_core::providers::claude::ClaudeProvider;
use ai_usage_core::providers::codex::codex_usage;
use clap::{Parser, Subcommand};
use serde::Deserialize;
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Parser)]
#[command(name = "ai-usage-core", about = "Realtime AI token usage & cost engine")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Scan repository usage once and print JSON
    Scan {
        #[arg(long = "workspace", required = true)]
        workspaces: Vec<String>,
        #[arg(long)]
        claude_dir: Option<PathBuf>,
        #[arg(long)]
        antigravity_dir: Option<PathBuf>,
        #[arg(long)]
        history_file: Option<PathBuf>,
        #[arg(long, default_value_t = true)]
        enable_claude: bool,
        #[arg(long, default_value_t = true)]
        enable_antigravity: bool,
        #[arg(long, default_value_t = false)]
        enable_codex: bool,
        #[arg(long)]
        pricing_json: Option<String>,
    },
    /// Run persistent NDJSON daemon over stdin/stdout (keeps incremental file caches in memory)
    Serve,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServeRequest {
    #[serde(default)]
    id: Option<u64>,
    workspaces: Vec<String>,
    #[serde(default)]
    claude_dir: Option<String>,
    #[serde(default)]
    antigravity_dir: Option<String>,
    #[serde(default)]
    history_file: Option<String>,
    #[serde(default = "default_true")]
    enable_claude: bool,
    #[serde(default = "default_true")]
    enable_antigravity: bool,
    #[serde(default)]
    enable_codex: bool,
    #[serde(default = "default_idle_timeout")]
    idle_timeout_minutes: u64,
    #[serde(default)]
    pricing: HashMap<String, PartialModelPricing>,
}

fn default_true() -> bool {
    true
}

fn default_idle_timeout() -> u64 {
    5
}

fn disabled_tool(tool: ToolId, display_name: &str) -> ToolUsage {
    ToolUsage {
        tool,
        display_name: display_name.to_string(),
        enabled: false,
        available: false,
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

fn compute_summary(
    claude: &mut ClaudeProvider,
    antigravity: &mut AntigravityProvider,
    ledger: &mut HistoryLedger,
    workspaces: &[String],
    enable_claude: bool,
    enable_antigravity: bool,
    enable_codex: bool,
    idle_cap_ms: u64,
    pricing: &HashMap<String, PartialModelPricing>,
) -> RepoUsageSummary {
    let mut tools = HashMap::new();
    let mut watch_paths = Vec::new();

    let claude_res = if enable_claude {
        watch_paths.extend(claude.watch_paths(workspaces));
        claude.get_usage(workspaces, pricing, idle_cap_ms, ledger)
    } else {
        disabled_tool(ToolId::Claude, "Claude Code")
    };

    let ag_res = if enable_antigravity {
        watch_paths.extend(antigravity.watch_paths(workspaces));
        antigravity.get_usage(workspaces, pricing, idle_cap_ms, ledger)
    } else {
        disabled_tool(ToolId::Antigravity, "Antigravity")
    };

    ledger.save_if_dirty();

    let codex_res = if enable_codex {
        codex_usage(true)
    } else {
        disabled_tool(ToolId::Codex, "Codex")
    };

    tools.insert("claude".to_string(), claude_res);
    tools.insert("antigravity".to_string(), ag_res);
    tools.insert("codex".to_string(), codex_res);

    let mut total_tokens = 0u64;
    let mut total_cost_usd = 0.0f64;
    let mut active_time_ms = 0u64;
    for t in tools.values() {
        if t.enabled {
            total_tokens += t.total_tokens;
            total_cost_usd += t.total_cost_usd;
            active_time_ms += t.active_time_ms;
        }
    }

    let updated_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    RepoUsageSummary {
        workspace_paths: workspaces.to_vec(),
        tools,
        total_tokens,
        total_cost_usd,
        active_time_ms,
        updated_at,
        watch_paths,
    }
}

fn main() {
    let cli = Cli::parse();
    match cli.command {
        Commands::Scan {
            workspaces,
            claude_dir,
            antigravity_dir,
            history_file,
            enable_claude,
            enable_antigravity,
            enable_codex,
            pricing_json,
        } => {
            let mut claude = ClaudeProvider::new(claude_dir);
            let mut ag = AntigravityProvider::new(antigravity_dir);
            let mut ledger = HistoryLedger::load(history_file.unwrap_or_else(default_ledger_path));
            let pricing: HashMap<String, PartialModelPricing> = pricing_json
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok())
                .unwrap_or_default();

            let summary = compute_summary(
                &mut claude,
                &mut ag,
                &mut ledger,
                &workspaces,
                enable_claude,
                enable_antigravity,
                enable_codex,
                5 * 60 * 1000,
                &pricing,
            );
            println!("{}", serde_json::to_string_pretty(&summary).unwrap());
        }
        Commands::Serve => {
            let stdin = io::stdin();
            let mut stdout = io::stdout();
            let mut claude = ClaudeProvider::new(None);
            let mut ag = AntigravityProvider::new(None);
            let mut ledger_path = default_ledger_path();
            let mut ledger = HistoryLedger::load(ledger_path.clone());

            for line in stdin.lock().lines() {
                let Ok(line) = line else { break };
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(req) = serde_json::from_str::<ServeRequest>(trimmed) else {
                    continue;
                };
                if let Some(custom_h) = req.history_file.filter(|s| !s.trim().is_empty()) {
                    let next = PathBuf::from(custom_h);
                    if next != ledger_path {
                        ledger_path = next;
                        ledger = HistoryLedger::load(ledger_path.clone());
                    }
                }
                claude.set_projects_dir(
                    req.claude_dir
                        .filter(|s| !s.trim().is_empty())
                        .map(PathBuf::from),
                );
                ag.set_base_dir(
                    req.antigravity_dir
                        .filter(|s| !s.trim().is_empty())
                        .map(PathBuf::from),
                );

                let idle_cap_ms = req.idle_timeout_minutes.max(1) * 60 * 1000;
                let summary = compute_summary(
                    &mut claude,
                    &mut ag,
                    &mut ledger,
                    &req.workspaces,
                    req.enable_claude,
                    req.enable_antigravity,
                    req.enable_codex,
                    idle_cap_ms,
                    &req.pricing,
                );

                let resp = serde_json::json!({
                    "id": req.id,
                    "summary": summary,
                });
                let _ = writeln!(stdout, "{}", resp);
                let _ = stdout.flush();
            }
        }
    }
}
