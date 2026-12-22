import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  calculateCostUsd,
  computeActiveTimeMs,
  formatDuration,
  formatTokens,
  formatUsd,
  parseRemotePricingCatalog,
  resolveModelPricing,
  resolveModelPricingWithSource,
  sortModelKeysNewestFirst,
} = require('../out/pricing.js');
const { ClaudeProvider } = require('../out/providers/claudeProvider.js');
const { AntigravityProvider } = require('../out/providers/antigravityProvider.js');
const { HistoryLedger } = require('../out/ledger.js');

test('resolveModelPricing matches exact, longest prefix, and custom overrides', () => {
  const opus = resolveModelPricing('claude-opus-5-5');
  assert.equal(opus.input, 15.0);
  assert.equal(opus.output, 75.0);

  const flash = resolveModelPricing('gemini-3.8-flash-high');
  assert.equal(flash.input, 0.15);

  const overridden = resolveModelPricing('gemini-4-hydrogen-medium', {
    'gemini-4-hydrogen': { input: 2.5 },
  });
  assert.equal(overridden.input, 2.5);
  assert.equal(overridden.output, 10.0);

  const cost = calculateCostUsd(
    { input: 1_000_000, output: 500_000, cacheRead: 1_000_000, cacheWrite: 0 },
    { input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite: 0 }
  );
  assert.ok(Math.abs(cost - 7.2) < 1e-9);
});

test('parseRemotePricingCatalog keeps only core makers (Claude, Gemini, OpenAI) and handles priority', () => {
  const catalog = parseRemotePricingCatalog({
    sample_spec: { input_cost_per_token: 1 },
    'bedrock/anthropic.claude-sonnet-4': {
      input_cost_per_token: 0.000003,
      output_cost_per_token: 0.000015,
    },
    'deepseek/deepseek-chat': {
      input_cost_per_token: 0.000001,
      output_cost_per_token: 0.000002,
    },
    'anthropic/claude-sonnet-4-6': {
      input_cost_per_token: 0.000003,
      output_cost_per_token: 0.000015,
      cache_read_input_token_cost: 0.0000003,
      cache_creation_input_token_cost: 0.00000375,
    },
    'gpt-5-custom': {
      input: 4.5,
      output: 12.0,
      cacheRead: 0.5,
      cacheWrite: 0,
    },
  });

  assert.equal(catalog['bedrock/anthropic.claude-sonnet-4'], undefined);
  assert.equal(catalog['deepseek-chat'], undefined);
  assert.equal(catalog['claude-sonnet-4-6'].input, 3);
  assert.equal(catalog['claude-sonnet-4-6'].output, 15);
  assert.equal(catalog['gpt-5-custom'].input, 4.5);

  const r1 = resolveModelPricingWithSource('gpt-5-custom', {}, catalog);
  assert.equal(r1.source, 'remote');
  assert.equal(r1.pricing.input, 4.5);

  const r2 = resolveModelPricingWithSource(
    'gpt-5-custom',
    { 'gpt-5-custom': { input: 9.9 } },
    catalog
  );
  assert.equal(r2.source, 'custom');
  assert.equal(r2.pricing.input, 9.9);

  const r3 = resolveModelPricingWithSource('brand-new-unknown-model', {}, catalog);
  assert.equal(r3.source, 'fallback');
});

test('sortModelKeysNewestFirst groups by vendor with newest versions first', () => {
  const sorted = sortModelKeysNewestFirst([
    'gpt-4o',
    'claude-3-haiku',
    'claude-sonnet-4-20250514',
    'claude-sonnet-4-5',
    'gemini-2.5-flash',
    'claude-opus-5',
    'gpt-5',
    'gemini-4-hydrogen',
    'deepseek-v2',
    'deepseek-v3',
  ]);
  assert.deepEqual(sorted, [
    'claude-opus-5',
    'claude-sonnet-4-5',
    'claude-sonnet-4-20250514',
    'claude-3-haiku',
    'gemini-4-hydrogen',
    'gemini-2.5-flash',
    'gpt-5',
    'gpt-4o',
    'deepseek-v3',
    'deepseek-v2',
  ]);
});

test('formatting helpers format tokens, duration, and USD cleanly', () => {
  assert.equal(formatTokens(950), '950');
  assert.equal(formatTokens(12500), '12.5K');
  assert.equal(formatTokens(2_450_000), '2.45M');
  assert.equal(formatUsd(0), '$0.00');
  assert.equal(formatUsd(0.0042), '$0.0042');
  assert.equal(formatUsd(1.234), '$1.23');
  assert.equal(formatDuration(0), '0m');
  assert.equal(formatDuration(45_000), '45s');
  assert.equal(formatDuration(5_040_000), '1h 24m');

  const t1 = Date.parse('2026-12-07T10:00:00Z');
  const t2 = Date.parse('2026-12-07T10:01:30Z');
  const t3 = Date.parse('2026-12-07T10:20:00Z');
  const t4 = Date.parse('2026-12-07T10:22:00Z');
  assert.equal(computeActiveTimeMs([t3, t1, t4, t2], 5 * 60 * 1000), 210_000);
});

test('ClaudeProvider deduplicates streaming events, includes subagents, and tails incrementally', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-claude-'));
  try {
    const repoPath = '/tmp/my/test-repo';
    const encoded = repoPath.replace(/[^a-zA-Z0-9-]/g, '-');
    const projDir = path.join(tmp, encoded);
    const subDir = path.join(projDir, 'sess-1', 'subagents');
    fs.mkdirSync(subDir, { recursive: true });

    const mainFile = path.join(projDir, 'sess-1.jsonl');
    const subFile = path.join(subDir, 'agent-1.jsonl');

    // Duplicate (msg_1, req_1) where second line has higher output_tokens
    fs.writeFileSync(
      mainFile,
      [
        JSON.stringify({
          requestId: 'req_1',
          timestamp: '2026-12-07T10:00:00Z',
          message: {
            id: 'msg_1',
            model: 'claude-sonnet-5-5',
            usage: {
              input_tokens: 100,
              output_tokens: 50,
              cache_read_input_tokens: 1000,
              cache_creation_input_tokens: 200,
            },
          },
        }),
        JSON.stringify({
          requestId: 'req_1',
          timestamp: '2026-12-07T10:00:01Z',
          message: {
            id: 'msg_1',
            model: 'claude-sonnet-5-5',
            usage: {
              input_tokens: 100,
              output_tokens: 150,
              cache_read_input_tokens: 1000,
              cache_creation_input_tokens: 200,
            },
          },
        }),
      ].join('\n') + '\n'
    );

    fs.writeFileSync(
      subFile,
      JSON.stringify({
        requestId: 'req_sub',
        timestamp: '2026-12-07T10:01:00Z',
        message: {
          id: 'msg_sub',
          model: 'claude-opus-5',
          usage: {
            input_tokens: 50,
            output_tokens: 25,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      }) + '\n'
    );

    const ledgerPath = path.join(tmp, 'history.json');
    const ledger = new HistoryLedger(ledgerPath);
    const provider = new ClaudeProvider();
    provider.configure({ projectsDir: tmp });

    const usage1 = await provider.getUsage([repoPath], ledger);
    assert.equal(usage1.sessions, 1);
    assert.equal(usage1.archivedSessions, 0);
    assert.equal(usage1.models['claude-sonnet-5-5'].requests, 1);
    assert.equal(usage1.models['claude-sonnet-5-5'].tokens.output, 150);
    assert.equal(usage1.models['claude-opus-5'].totalTokens, 75);
    assert.equal(usage1.totalTokens, 100 + 150 + 1000 + 200 + 75);

    // Append new request incrementally
    fs.appendFileSync(
      mainFile,
      JSON.stringify({
        requestId: 'req_2',
        timestamp: '2026-12-07T10:02:00Z',
        message: {
          id: 'msg_2',
          model: 'claude-sonnet-5-5',
          usage: {
            input_tokens: 10,
            output_tokens: 20,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      }) + '\n'
    );

    const usage2 = await provider.getUsage([repoPath], ledger);
    assert.equal(usage2.models['claude-sonnet-5-5'].requests, 2);
    assert.equal(usage2.totalTokens, usage1.totalTokens + 30);
    ledger.saveIfDirty();
    provider.dispose();

    // Simulate Claude 30-day cleanup deleting the project directory
    fs.rmSync(projDir, { recursive: true, force: true });
    const freshLedger = new HistoryLedger(ledgerPath);
    const freshProvider = new ClaudeProvider();
    freshProvider.configure({ projectsDir: tmp });
    const usage3 = await freshProvider.getUsage([repoPath], freshLedger);
    assert.equal(usage3.sessions, 1);
    assert.equal(usage3.archivedSessions, 1);
    assert.equal(usage3.totalTokens, usage2.totalTokens);
    freshProvider.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AntigravityProvider matches workspace_uris and parses transcript.jsonl', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-usage-ag-'));
  try {
    const repoPath = '/tmp/my/ag-repo';
    const otherRepo = '/tmp/my/other-repo';
    const dbPath = path.join(tmp, 'conversation_summaries.db');

    execFileSync('python3', [
      '-c',
      `
import json, sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL, parent_conversation_id TEXT NOT NULL DEFAULT '')")
conn.execute("INSERT INTO conversation_summaries VALUES ('conv-1', ?, '')", (json.dumps(["file://" + sys.argv[2]]),))
conn.execute("INSERT INTO conversation_summaries VALUES ('conv-child', '[]', 'conv-1')")
conn.execute("INSERT INTO conversation_summaries VALUES ('conv-other', ?, '')", (json.dumps(["file://" + sys.argv[3]]),))
conn.commit()
`,
      dbPath,
      repoPath,
      otherRepo,
    ]);

    const t1Dir = path.join(tmp, 'brain', 'conv-1', '.system_generated', 'logs');
    const tChildDir = path.join(tmp, 'brain', 'conv-child', '.system_generated', 'logs');
    const tOtherDir = path.join(tmp, 'brain', 'conv-other', '.system_generated', 'logs');
    fs.mkdirSync(t1Dir, { recursive: true });
    fs.mkdirSync(tChildDir, { recursive: true });
    fs.mkdirSync(tOtherDir, { recursive: true });

    fs.writeFileSync(
      path.join(t1Dir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 1,
        model: 'gemini-4-hydrogen-medium',
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 300,
        created_at: '2026-12-07T10:00:00Z',
      }) + '\n'
    );

    fs.writeFileSync(
      path.join(tChildDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 1,
        model: 'gemini-4-hydrogen-medium',
        input_tokens: 500,
        cache_read_tokens: 0,
        output_tokens: 100,
        created_at: '2026-12-07T10:01:00Z',
      }) + '\n'
    );

    fs.writeFileSync(
      path.join(tOtherDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 1,
        model: 'gemini-4-hydrogen-medium',
        input_tokens: 99999,
        cache_read_tokens: 0,
        output_tokens: 99999,
      }) + '\n'
    );

    const ledgerPath = path.join(tmp, 'history.json');
    const ledger = new HistoryLedger(ledgerPath);
    const provider = new AntigravityProvider();
    provider.configure({ antigravityDir: tmp });

    const usage = await provider.getUsage([repoPath], ledger);
    assert.equal(usage.sessions, 2);
    assert.equal(usage.archivedSessions, 0);
    assert.equal(usage.totals.input, 1500);
    assert.equal(usage.totals.cacheRead, 2000);
    assert.equal(usage.totals.output, 400);
    assert.equal(usage.totalTokens, 3900);
    assert.ok(usage.totalCostUsd > 0);
    ledger.saveIfDirty();
    provider.dispose();

    // Simulate deleted transcript
    fs.rmSync(path.join(tmp, 'brain', 'conv-1'), { recursive: true, force: true });
    const freshLedger = new HistoryLedger(ledgerPath);
    const freshProvider = new AntigravityProvider();
    freshProvider.configure({ antigravityDir: tmp });
    const after = await freshProvider.getUsage([repoPath], freshLedger);
    assert.equal(after.sessions, 2);
    assert.equal(after.archivedSessions, 1);
    assert.equal(after.totalTokens, 3900);
    freshProvider.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
