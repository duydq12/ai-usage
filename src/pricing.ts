import { ModelPricing, TokenCounts } from './types';

/**
 * Default pricing in USD per 1,000,000 tokens.
 * Users can override or add any model via `aiUsage.modelPricing` in VS Code settings.
 */
export const DEFAULT_MODEL_PRICING: Record<string, ModelPricing> = {
  // Anthropic Claude models
  'claude-opus-5': { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-opus-4': { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-3-opus': { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-sonnet-5': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-sonnet-4': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-3-7-sonnet': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-3-5-sonnet': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-fable-5': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-haiku-4': { input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 },
  'claude-3-5-haiku': { input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite: 1.0 },
  'claude-3-haiku': { input: 0.25, output: 1.25, cacheRead: 0.03, cacheWrite: 0.3 },

  // Google Gemini models (including Antigravity model IDs)
  'gemini-4-neon': { input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 0.0 },
  'gemini-4-hydrogen': { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 0.0 },
  'gemini-4-carbon': { input: 0.5, output: 3.0, cacheRead: 0.05, cacheWrite: 0.0 },
  'gemini-3.8-flash': { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0.0 },
  'gemini-2.5-pro': { input: 1.25, output: 10.0, cacheRead: 0.31, cacheWrite: 0.0 },
  'gemini-2.5-flash': { input: 0.15, output: 0.6, cacheRead: 0.0375, cacheWrite: 0.0 },
  'gemini-2.0-flash': { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.0 },

  // OpenAI / Codex models (for future Codex support)
  'gpt-5': { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 0.0 },
  'gpt-4.1': { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 0.0 },
  'gpt-4o': { input: 2.5, output: 10.0, cacheRead: 1.25, cacheWrite: 0.0 },
  'o3': { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 0.0 },
  'o4-mini': { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0.0 },
  'codex-mini': { input: 1.5, output: 6.0, cacheRead: 0.375, cacheWrite: 0.0 },
};

const FALLBACK_PRICING: ModelPricing = {
  input: 3.0,
  output: 15.0,
  cacheRead: 0.3,
  cacheWrite: 3.75,
};

export type PricingSource = 'custom' | 'remote' | 'builtin' | 'fallback';

export interface ResolvedPricing {
  pricing: ModelPricing;
  source: PricingSource;
}

/**
 * Resolve pricing for a model ID using priority:
 * User Override (custom) > Remote Catalog > Built-in Default > Fallback.
 */
export function resolveModelPricing(
  modelId: string,
  customPricing: Record<string, Partial<ModelPricing>> = {},
  remotePricing: Record<string, ModelPricing> = {}
): ModelPricing {
  return resolveModelPricingWithSource(modelId, customPricing, remotePricing).pricing;
}

export function resolveModelPricingWithSource(
  modelId: string,
  customPricing: Record<string, Partial<ModelPricing>> = {},
  remotePricing: Record<string, ModelPricing> = {}
): ResolvedPricing {
  const normalized = (modelId || '').toLowerCase().trim();

  // 1. Check user custom overrides (exact, then prefix)
  const customKeys = Object.keys(customPricing);
  if (customKeys.length > 0) {
    const exactCustomKey = customKeys.find(
      (k) => k.toLowerCase().trim() === normalized
    );
    const matchedCustomKey =
      exactCustomKey ?? findPrefixKeyInList(normalized, customKeys);
    if (matchedCustomKey) {
      const ov = customPricing[matchedCustomKey];
      if (ov) {
        const base =
          ov.input !== undefined &&
          ov.output !== undefined &&
          ov.cacheRead !== undefined &&
          ov.cacheWrite !== undefined
            ? FALLBACK_PRICING
            : resolveWithoutCustom(normalized, remotePricing).pricing;
        return {
          pricing: {
            input: ov.input ?? base.input,
            output: ov.output ?? base.output,
            cacheRead: ov.cacheRead ?? base.cacheRead,
            cacheWrite: ov.cacheWrite ?? base.cacheWrite,
          },
          source: 'custom',
        };
      }
    }
  }

  return resolveWithoutCustom(normalized, remotePricing);
}

function resolveWithoutCustom(
  normalized: string,
  remotePricing: Record<string, ModelPricing>
): ResolvedPricing {
  // 2. Check remote catalog (O(1) exact match first, then prefix)
  const exactRemote = remotePricing[normalized];
  if (exactRemote && typeof exactRemote.input === 'number') {
    return { pricing: exactRemote, source: 'remote' };
  }
  const remotePrefixKey = findPrefixKey(normalized, remotePricing);
  if (remotePrefixKey && remotePricing[remotePrefixKey]) {
    return { pricing: remotePricing[remotePrefixKey], source: 'remote' };
  }

  // 3. Check built-in default table (exact, then prefix)
  if (DEFAULT_MODEL_PRICING[normalized]) {
    return { pricing: DEFAULT_MODEL_PRICING[normalized], source: 'builtin' };
  }
  const builtinPrefixKey = findPrefixKey(normalized, DEFAULT_MODEL_PRICING);
  if (builtinPrefixKey) {
    return { pricing: DEFAULT_MODEL_PRICING[builtinPrefixKey], source: 'builtin' };
  }

  // 4. Fallback
  return { pricing: FALLBACK_PRICING, source: 'fallback' };
}

function findPrefixKeyInList(
  normalizedModel: string,
  keys: string[]
): string | undefined {
  let bestKey: string | undefined;
  let bestLen = 0;
  for (const rawKey of keys) {
    const k = rawKey.toLowerCase().trim();
    if (normalizedModel.startsWith(k) && k.length > bestLen) {
      bestKey = rawKey;
      bestLen = k.length;
    }
  }
  return bestKey;
}

function findPrefixKey(
  normalizedModel: string,
  table: Record<string, unknown>
): string | undefined {
  let bestKey = '';
  for (const key of Object.keys(table)) {
    if (normalizedModel.startsWith(key) && key.length > bestKey.length) {
      bestKey = key;
    }
  }
  return bestKey || undefined;
}

function findPrefixMatch(
  normalizedModel: string,
  table: Record<string, ModelPricing>
): ModelPricing | undefined {
  const key = findPrefixKey(normalizedModel, table);
  return key ? table[key] : undefined;
}

function isSupportedCoreMakerModel(bareKey: string, fullKey: string): boolean {
  if (fullKey.includes(':') || /^(us|eu|apac|global|au|jp|ca)\./.test(fullKey)) {
    return false;
  }
  const slashIdx = fullKey.indexOf('/');
  if (slashIdx > 0) {
    const provider = fullKey.slice(0, slashIdx);
    if (provider !== 'anthropic' && provider !== 'openai' && provider !== 'gemini' && provider !== 'google') {
      return false;
    }
  }
  if (bareKey.startsWith('ft:') || bareKey.includes('bedrock') || bareKey.includes('vertex')) {
    return false;
  }
  return (
    bareKey.startsWith('claude-') ||
    bareKey.startsWith('gemini-') ||
    bareKey.startsWith('gpt-') ||
    /^o[1-9](?:-|$)/.test(bareKey) ||
    bareKey.startsWith('codex-')
  );
}

/**
 * Parse a remote pricing JSON catalog.
 * Keeps only direct models from supported core makers (Anthropic/Claude, Google/Gemini, OpenAI/Codex).
 */
export function parseRemotePricingCatalog(
  raw: unknown
): Record<string, ModelPricing> {
  if (!raw || typeof raw !== 'object') {
    return {};
  }
  const result: Record<string, ModelPricing> = {};

  for (const [rawKey, entry] of Object.entries(raw as Record<string, any>)) {
    if (!entry || typeof entry !== 'object') continue;
    if (rawKey === 'sample_spec') continue;

    const cleanKey = rawKey.toLowerCase().trim();
    const slashIdx = cleanKey.indexOf('/');
    const bare =
      slashIdx > 0 && slashIdx < cleanKey.length - 1
        ? cleanKey.slice(slashIdx + 1)
        : cleanKey;

    if (!isSupportedCoreMakerModel(bare, cleanKey)) {
      continue;
    }

    let pricing: ModelPricing | null = null;

    if (
      typeof entry.input_cost_per_token === 'number' &&
      typeof entry.output_cost_per_token === 'number'
    ) {
      pricing = {
        input: round6(entry.input_cost_per_token * 1_000_000),
        output: round6(entry.output_cost_per_token * 1_000_000),
        cacheRead: round6((Number(entry.cache_read_input_token_cost) || 0) * 1_000_000),
        cacheWrite: round6(
          (Number(entry.cache_creation_input_token_cost) || 0) * 1_000_000
        ),
      };
    } else if (typeof entry.input === 'number' && typeof entry.output === 'number') {
      pricing = {
        input: entry.input,
        output: entry.output,
        cacheRead: Number(entry.cacheRead) || 0,
        cacheWrite: Number(entry.cacheWrite) || 0,
      };
    }

    if (!pricing) continue;

    // Prefer bare canonical key (e.g. "claude-sonnet-4-6" instead of "anthropic/claude-sonnet-4-6")
    if (!result[bare] || slashIdx < 0) {
      result[bare] = pricing;
    }
  }

  return result;
}

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

const VENDOR_PRIORITY: Record<string, number> = {
  anthropic: 0,
  google: 1,
  openai: 2,
  deepseek: 3,
  xai: 4,
  mistral: 5,
  qwen: 6,
  meta: 7,
  cohere: 8,
};

function detectVendor(key: string): string {
  const k = key.toLowerCase();
  const slash = k.indexOf('/');
  const prefix = slash > 0 ? k.slice(0, slash) : '';

  if (k.includes('claude') || prefix === 'anthropic') return 'anthropic';
  if (k.includes('gemini') || prefix === 'google' || prefix === 'vertex_ai') return 'google';
  if (
    k.startsWith('gpt-') ||
    k.includes('/gpt-') ||
    /^o[1-9](?:-|$)/.test(k) ||
    /\/o[1-9](?:-|$)/.test(k) ||
    k.includes('codex') ||
    prefix === 'openai'
  ) {
    return 'openai';
  }
  if (k.includes('deepseek')) return 'deepseek';
  if (k.includes('grok') || prefix === 'xai') return 'xai';
  if (k.includes('mistral') || k.includes('codestral') || k.includes('pixtral')) return 'mistral';
  if (k.includes('qwen')) return 'qwen';
  if (k.includes('llama') || prefix === 'meta') return 'meta';
  if (k.includes('command') || prefix === 'cohere') return 'cohere';

  return prefix || 'other';
}

function extractVersionAndDate(key: string): { version: number[]; date: number } {
  let k = key.toLowerCase();
  let date = 0;

  // Extract YYYY-MM-DD or YYYYMMDD release dates as secondary tie-breaker
  k = k.replace(/(20\d{2})[-_]?(\d{2})[-_]?(\d{2})/g, (_, y, m, d) => {
    const val = Number(`${y}${m}${d}`);
    if (val > date) date = val;
    return ' ';
  });

  // Strip provider prefix before '/' so e.g. 'vertex_ai/...' doesn't affect version
  const slash = k.indexOf('/');
  if (slash >= 0) {
    k = k.slice(slash + 1);
  }

  const matches = k.match(/\d+(?:\.\d+)?/g);
  const version: number[] = [];
  if (matches) {
    for (const m of matches) {
      for (const seg of m.split('.')) {
        const n = Number(seg);
        if (!Number.isNaN(n)) version.push(n);
      }
    }
  }
  return { version: version.length > 0 ? version : [0], date };
}

function compareTupleDesc(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    if (va !== vb) return vb - va;
  }
  return 0;
}

/**
 * Sort model keys grouped by vendor, with each vendor's newest models first
 * (by semantic version descending, then release date descending).
 */
export function sortModelKeysNewestFirst(keys: string[]): string[] {
  return [...keys].sort((a, b) => {
    const venA = detectVendor(a);
    const venB = detectVendor(b);
    if (venA !== venB) {
      const pa = VENDOR_PRIORITY[venA] ?? 100;
      const pb = VENDOR_PRIORITY[venB] ?? 100;
      if (pa !== pb) return pa - pb;
      return venA.localeCompare(venB);
    }

    const va = extractVersionAndDate(a);
    const vb = extractVersionAndDate(b);
    const verCmp = compareTupleDesc(va.version, vb.version);
    if (verCmp !== 0) return verCmp;
    if (va.date !== vb.date) return vb.date - va.date;

    return a.localeCompare(b);
  });
}

export function calculateCostUsd(tokens: TokenCounts, pricing: ModelPricing): number {
  const perMillion = 1_000_000;
  return (
    (tokens.input * pricing.input +
      tokens.output * pricing.output +
      tokens.cacheRead * pricing.cacheRead +
      tokens.cacheWrite * pricing.cacheWrite) /
    perMillion
  );
}

export function sumTokenCounts(tokens: TokenCounts): number {
  return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
}

export function emptyTokenCounts(): TokenCounts {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

export function formatTokens(count: number): string {
  if (count >= 1_000_000_000) {
    return `${(count / 1_000_000_000).toFixed(2)}B`;
  }
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(2)}M`;
  }
  if (count >= 1_000) {
    return `${(count / 1_000).toFixed(1)}K`;
  }
  return `${count}`;
}

export function formatUsd(usd: number): string {
  if (usd === 0) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 100) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(0)}`;
}

export function formatDuration(ms: number): string {
  if (!ms || ms < 1000) return '0m';
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours === 0) return `${mins}m`;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

export function computeActiveTimeMs(
  timestampsMs: number[],
  idleCapMs = 5 * 60 * 1000
): number {
  if (timestampsMs.length < 2) return 0;
  const sorted = [...timestampsMs].sort((a, b) => a - b);
  let total = 0;
  for (let i = 1; i < sorted.length; i++) {
    const diff = sorted[i] - sorted[i - 1];
    if (diff > 0 && diff <= idleCapMs) {
      total += diff;
    }
  }
  return total;
}
