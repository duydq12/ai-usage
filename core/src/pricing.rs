use crate::models::{ModelPricing, PartialModelPricing, TokenCounts};
use std::collections::HashMap;

const FALLBACK_PRICING: ModelPricing = ModelPricing {
    input: 3.0,
    output: 15.0,
    cache_read: 0.3,
    cache_write: 3.75,
};

pub fn default_pricing_table() -> HashMap<String, ModelPricing> {
    let entries: &[(&str, f64, f64, f64, f64)] = &[
        // Anthropic Claude
        ("claude-opus-5", 15.0, 75.0, 1.5, 18.75),
        ("claude-opus-4", 15.0, 75.0, 1.5, 18.75),
        ("claude-3-opus", 15.0, 75.0, 1.5, 18.75),
        ("claude-sonnet-5", 3.0, 15.0, 0.3, 3.75),
        ("claude-sonnet-4", 3.0, 15.0, 0.3, 3.75),
        ("claude-3-7-sonnet", 3.0, 15.0, 0.3, 3.75),
        ("claude-3-5-sonnet", 3.0, 15.0, 0.3, 3.75),
        ("claude-fable-5", 3.0, 15.0, 0.3, 3.75),
        ("claude-haiku-4", 1.0, 5.0, 0.1, 1.25),
        ("claude-3-5-haiku", 0.8, 4.0, 0.08, 1.0),
        ("claude-3-haiku", 0.25, 1.25, 0.03, 0.3),
        // Google Gemini (including Antigravity)
        ("gemini-4-neon", 2.0, 12.0, 0.2, 0.0),
        ("gemini-4-hydrogen", 1.25, 10.0, 0.125, 0.0),
        ("gemini-4-carbon", 0.5, 3.0, 0.05, 0.0),
        ("gemini-3.8-flash", 0.15, 0.6, 0.015, 0.0),
        ("gemini-2.5-pro", 1.25, 10.0, 0.31, 0.0),
        ("gemini-2.5-flash", 0.15, 0.6, 0.0375, 0.0),
        ("gemini-2.0-flash", 0.1, 0.4, 0.025, 0.0),
        // OpenAI / Codex
        ("gpt-5", 1.25, 10.0, 0.125, 0.0),
        ("gpt-4.1", 2.0, 8.0, 0.5, 0.0),
        ("gpt-4o", 2.5, 10.0, 1.25, 0.0),
        ("o3", 2.0, 8.0, 0.5, 0.0),
        ("o4-mini", 1.1, 4.4, 0.275, 0.0),
        ("codex-mini", 1.5, 6.0, 0.375, 0.0),
    ];

    entries
        .iter()
        .map(|(k, input, output, cache_read, cache_write)| {
            (
                (*k).to_string(),
                ModelPricing {
                    input: *input,
                    output: *output,
                    cache_read: *cache_read,
                    cache_write: *cache_write,
                },
            )
        })
        .collect()
}

fn find_prefix_match<'a>(
    normalized: &str,
    table: &'a HashMap<String, ModelPricing>,
) -> Option<&'a ModelPricing> {
    let mut best_key = "";
    for key in table.keys() {
        if normalized.starts_with(key.as_str()) && key.len() > best_key.len() {
            best_key = key.as_str();
        }
    }
    if best_key.is_empty() {
        None
    } else {
        table.get(best_key)
    }
}

pub fn resolve_model_pricing(
    model_id: &str,
    custom_pricing: &HashMap<String, PartialModelPricing>,
) -> ModelPricing {
    let normalized = model_id.trim().to_lowercase();
    let mut merged = default_pricing_table();

    for (key, override_p) in custom_pricing {
        let norm_key = key.trim().to_lowercase();
        let base = find_prefix_match(&norm_key, &merged)
            .cloned()
            .unwrap_or(FALLBACK_PRICING);
        merged.insert(
            norm_key,
            ModelPricing {
                input: override_p.input.unwrap_or(base.input),
                output: override_p.output.unwrap_or(base.output),
                cache_read: override_p.cache_read.unwrap_or(base.cache_read),
                cache_write: override_p.cache_write.unwrap_or(base.cache_write),
            },
        );
    }

    if let Some(exact) = merged.get(&normalized) {
        return exact.clone();
    }

    find_prefix_match(&normalized, &merged)
        .cloned()
        .unwrap_or(FALLBACK_PRICING)
}

pub fn calculate_cost_usd(tokens: &TokenCounts, pricing: &ModelPricing) -> f64 {
    const PER_MILLION: f64 = 1_000_000.0;
    (tokens.input as f64 * pricing.input
        + tokens.output as f64 * pricing.output
        + tokens.cache_read as f64 * pricing.cache_read
        + tokens.cache_write as f64 * pricing.cache_write)
        / PER_MILLION
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_resolve_and_override() {
        let empty = HashMap::new();
        let opus = resolve_model_pricing("claude-opus-5-5", &empty);
        assert_eq!(opus.input, 15.0);
        assert_eq!(opus.output, 75.0);

        let mut custom = HashMap::new();
        custom.insert(
            "gemini-4-hydrogen".to_string(),
            PartialModelPricing {
                input: Some(2.5),
                ..Default::default()
            },
        );
        let hydro = resolve_model_pricing("gemini-4-hydrogen-medium", &custom);
        assert_eq!(hydro.input, 2.5);
        assert_eq!(hydro.output, 10.0);

        let cost = calculate_cost_usd(
            &TokenCounts {
                input: 1_000_000,
                output: 500_000,
                cache_read: 1_000_000,
                cache_write: 0,
            },
            &ModelPricing {
                input: 2.0,
                output: 10.0,
                cache_read: 0.2,
                cache_write: 0.0,
            },
        );
        assert!((cost - 7.2).abs() < 1e-9);
    }
}
