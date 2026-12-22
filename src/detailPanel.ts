import * as path from 'path';
import * as vscode from 'vscode';
import {
  DEFAULT_MODEL_PRICING,
  formatDuration,
  formatTokens,
  formatUsd,
  resolveModelPricingWithSource,
  sortModelKeysNewestFirst,
} from './pricing';
import { PricingSyncService, PricingSyncStatus } from './pricingSync';
import { ModelPricing, RepoUsageSummary, ToolUsage } from './types';

export class UsageDetailPanel {
  private static currentPanel: UsageDetailPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];
  private initialized = false;

  private constructor(
    panel: vscode.WebviewPanel,
    initialSummary: RepoUsageSummary | null,
    pricingSync?: PricingSyncService
  ) {
    this.panel = panel;

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage(
      (msg) => {
        if (msg?.command === 'refresh') {
          void vscode.commands.executeCommand('aiUsage.refresh');
        } else if (msg?.command === 'openSettings') {
          void vscode.commands.executeCommand('aiUsage.openSettings');
        } else if (msg?.command === 'syncPricing') {
          void vscode.commands.executeCommand('aiUsage.syncPricing');
        }
      },
      null,
      this.disposables
    );

    if (initialSummary) {
      this.update(initialSummary, pricingSync);
    }
  }

  public static show(
    summary: RepoUsageSummary | null,
    pricingSync?: PricingSyncService
  ): UsageDetailPanel {
    if (UsageDetailPanel.currentPanel) {
      UsageDetailPanel.currentPanel.panel.reveal(vscode.ViewColumn.Beside);
      if (summary) {
        UsageDetailPanel.currentPanel.update(summary, pricingSync);
      }
      return UsageDetailPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      'aiUsageDetails',
      'AI Usage Breakdown',
      vscode.ViewColumn.Beside,
      { enableScripts: true }
    );

    UsageDetailPanel.currentPanel = new UsageDetailPanel(panel, summary, pricingSync);
    return UsageDetailPanel.currentPanel;
  }

  public static updateIfOpen(
    summary: RepoUsageSummary,
    pricingSync?: PricingSyncService
  ): void {
    if (UsageDetailPanel.currentPanel) {
      UsageDetailPanel.currentPanel.update(summary, pricingSync);
    }
  }

  public static notifySyncResult(ok: boolean, message: string): void {
    if (UsageDetailPanel.currentPanel) {
      void UsageDetailPanel.currentPanel.panel.webview.postMessage({
        type: 'syncResult',
        ok,
        message,
      });
    }
  }

  public update(summary: RepoUsageSummary, pricingSync?: PricingSyncService): void {
    const remotePricing = pricingSync?.getRemotePricing() ?? {};
    const syncStatus = pricingSync?.getStatus();
    const parts = renderParts(summary, remotePricing, syncStatus);

    if (!this.initialized) {
      this.initialized = true;
      this.panel.webview.html = renderShellHtml(parts);
    } else {
      void this.panel.webview.postMessage({ type: 'update', parts });
    }
  }

  public dispose(): void {
    UsageDetailPanel.currentPanel = undefined;
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }
}

interface RenderedParts {
  repoLabel: string;
  subtitle: string;
  totalTokens: string;
  totalCost: string;
  totalSessions: number;
  activeTime: string;
  toolsHtml: string;
  pricingSummary: string;
  pricingRowsHtml: string;
}

function renderParts(
  summary: RepoUsageSummary,
  remotePricing: Record<string, ModelPricing>,
  syncStatus?: PricingSyncStatus
): RenderedParts {
  const repoLabel =
    summary.workspacePaths.length > 0
      ? summary.workspacePaths.map((p) => path.basename(p)).join(', ')
      : 'No workspace open';
  const repoFull = summary.workspacePaths.join(', ');
  const updatedStr = new Date(summary.updatedAt).toLocaleTimeString();

  const syncInfo = syncStatus?.lastSyncedAt
    ? `Pricing synced ${new Date(syncStatus.lastSyncedAt).toLocaleTimeString()} (${syncStatus.modelCount} models)`
    : syncStatus?.lastError
      ? `Pricing sync failed (${syncStatus.lastError})`
      : 'Using built-in pricing';

  const cfg = vscode.workspace.getConfiguration('aiUsage');
  const customPricing = cfg.get<Record<string, Partial<ModelPricing>>>('modelPricing', {});

  const toolsHtml = Object.values(summary.tools)
    .map((tool) => renderToolSection(tool, customPricing, remotePricing))
    .join('');

  const { summaryText, rowsHtml } = renderPricingReferenceParts(
    customPricing,
    remotePricing
  );

  return {
    repoLabel,
    subtitle: `${repoFull} · Updated ${updatedStr} · ${syncInfo}`,
    totalTokens: formatTokens(summary.totalTokens),
    totalCost: formatUsd(summary.totalCostUsd),
    totalSessions: Object.values(summary.tools).reduce(
      (s, t) => s + (t.enabled ? t.sessions : 0),
      0
    ),
    activeTime: formatDuration(summary.activeTimeMs),
    toolsHtml,
    pricingSummary: summaryText,
    pricingRowsHtml: rowsHtml,
  };
}

function renderShellHtml(parts: RenderedParts): string {

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AI Usage Breakdown</title>
  <style>
    body {
      font-family: var(--vscode-font-family);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      padding: 20px;
      margin: 0;
      line-height: 1.5;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
      margin-bottom: 20px;
      border-bottom: 1px solid var(--vscode-panel-border);
      padding-bottom: 14px;
    }
    .title { font-size: 18px; font-weight: 600; margin: 0; }
    .subtitle { font-size: 12px; opacity: 0.75; margin-top: 4px; word-break: break-all; }
    .actions { display: flex; gap: 8px; flex-shrink: 0; }
    button {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: none;
      padding: 6px 12px;
      border-radius: 4px;
      cursor: pointer;
      font-size: 12px;
    }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    .cards {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 12px;
      margin-bottom: 24px;
    }
    .card {
      background: var(--vscode-sideBar-background);
      border: 1px solid var(--vscode-panel-border);
      border-radius: 6px;
      padding: 12px 14px;
    }
    .card-label { font-size: 11px; text-transform: uppercase; opacity: 0.7; }
    .card-value { font-size: 20px; font-weight: 600; margin-top: 4px; }
    .tool-section {
      margin-bottom: 24px;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 6px;
      overflow: hidden;
    }
    .tool-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 10px 14px;
      background: var(--vscode-sideBar-background);
      border-bottom: 1px solid var(--vscode-panel-border);
    }
    .tool-name { font-weight: 600; font-size: 14px; }
    .badge {
      font-size: 11px;
      padding: 2px 8px;
      border-radius: 10px;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
    }
    .tool-meta { font-size: 12px; opacity: 0.85; }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
    }
    th, td {
      text-align: right;
      padding: 8px 12px;
      border-bottom: 1px solid var(--vscode-panel-border);
    }
    th:first-child, td:first-child, th.left, td.left { text-align: left; }
    th { opacity: 0.75; font-weight: 600; }
    tr:last-child td { border-bottom: none; }
    .empty { padding: 14px; font-size: 12px; opacity: 0.7; }
    code { font-family: var(--vscode-editor-font-family); }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h1 class="title" id="repo-title">AI Usage — ${escapeHtml(parts.repoLabel)}</h1>
      <div class="subtitle" id="repo-subtitle">${escapeHtml(parts.subtitle)}</div>
    </div>
    <div class="actions">
      <button onclick="send('refresh')">Refresh</button>
      <button class="secondary" id="sync-btn" onclick="triggerSync()">Sync Pricing</button>
      <button class="secondary" onclick="send('openSettings')">Model Pricing</button>
    </div>
  </div>
  <div id="sync-banner" style="display:none;margin-bottom:14px;padding:8px 12px;border-radius:4px;font-size:12px;border:1px solid var(--vscode-panel-border);background:var(--vscode-sideBar-background);"></div>

  <div class="cards">
    <div class="card">
      <div class="card-label">Total Tokens</div>
      <div class="card-value" id="total-tokens">${parts.totalTokens}</div>
    </div>
    <div class="card">
      <div class="card-label">Estimated Cost</div>
      <div class="card-value" id="total-cost">${parts.totalCost}</div>
    </div>
    <div class="card">
      <div class="card-label">Total Sessions</div>
      <div class="card-value" id="total-sessions">${parts.totalSessions}</div>
    </div>
    <div class="card">
      <div class="card-label">Active Time</div>
      <div class="card-value" id="active-time">${parts.activeTime}</div>
    </div>
  </div>

  <div id="tools-container">${parts.toolsHtml}</div>

  <details class="tool-section" id="pricing-ref" style="margin-top:16px;">
    <summary class="tool-header" style="cursor:pointer;">
      <span class="tool-name" id="pricing-summary">${escapeHtml(parts.pricingSummary)}</span>
      <span class="tool-meta">Click to expand · Sync Pricing or edit via Model Pricing</span>
    </summary>
    <table>
      <thead>
        <tr>
          <th class="left">Model / Prefix</th>
          <th>Input</th>
          <th>Output</th>
          <th>Cache Read</th>
          <th>Cache Write</th>
        </tr>
      </thead>
      <tbody id="pricing-rows">${parts.pricingRowsHtml}</tbody>
    </table>
  </details>

  <script>
    const vscode = acquireVsCodeApi();
    function send(command) {
      vscode.postMessage({ command });
    }
    function triggerSync() {
      const btn = document.getElementById('sync-btn');
      const banner = document.getElementById('sync-banner');
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Syncing...';
      }
      if (banner) {
        banner.style.display = 'block';
        banner.textContent = 'Syncing remote model pricing...';
      }
      vscode.postMessage({ command: 'syncPricing' });
    }
    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'syncResult') {
        const btn = document.getElementById('sync-btn');
        const banner = document.getElementById('sync-banner');
        if (btn) {
          btn.disabled = false;
          btn.textContent = 'Sync Pricing';
        }
        if (banner) {
          banner.style.display = 'block';
          banner.textContent = (msg.ok ? '✓ ' : '⚠ ') + msg.message;
        }
        return;
      }
      if (msg.type !== 'update' || !msg.parts) return;
      const p = msg.parts;
      document.getElementById('repo-title').textContent = 'AI Usage — ' + p.repoLabel;
      document.getElementById('repo-subtitle').textContent = p.subtitle;
      document.getElementById('total-tokens').textContent = p.totalTokens;
      document.getElementById('total-cost').textContent = p.totalCost;
      document.getElementById('total-sessions').textContent = String(p.totalSessions);
      document.getElementById('active-time').textContent = p.activeTime;
      document.getElementById('tools-container').innerHTML = p.toolsHtml;
      document.getElementById('pricing-summary').textContent = p.pricingSummary;
      document.getElementById('pricing-rows').innerHTML = p.pricingRowsHtml;
    });
  </script>
</body>
</html>`;
}

function renderToolSection(
  tool: ToolUsage,
  customPricing: Record<string, Partial<ModelPricing>>,
  remotePricing: Record<string, ModelPricing>
): string {
  const archivedNote =
    tool.archivedSessions && tool.archivedSessions > 0
      ? `, ${tool.archivedSessions} archived`
      : '';
  const statusBadge = !tool.enabled
    ? 'Disabled'
    : tool.totalTokens > 0
      ? `${tool.sessions} sessions${archivedNote} · ${formatDuration(tool.activeTimeMs)}`
      : 'No repo usage';

  const models = Object.values(tool.models).sort((a, b) => b.costUsd - a.costUsd);
  const body =
    !tool.enabled
      ? `<div class="empty">Disabled in settings (<code>aiUsage.enabledTools</code>).</div>`
      : models.length === 0
        ? `<div class="empty">No token usage recorded for this repository yet.</div>`
        : `<table>
            <thead>
              <tr>
                <th class="left">Model</th>
                <th class="left">Rate ($/1M: In / Out / CR / CW)</th>
                <th>Reqs</th>
                <th>Input</th>
                <th>Output</th>
                <th>Cache Read</th>
                <th>Cache Write</th>
                <th>Total</th>
                <th>Cost</th>
              </tr>
            </thead>
            <tbody>
              ${models
                .map((m) => {
                  const resolved = resolveModelPricingWithSource(
                    m.model,
                    customPricing,
                    remotePricing
                  );
                  const p = m.pricing ?? resolved.pricing;
                  const rateStr = `$${p.input} / $${p.output} / $${p.cacheRead} / $${p.cacheWrite}`;
                  const sourceBadge =
                    resolved.source === 'fallback'
                      ? ' <span class="badge" title="Model not found in catalog; using fallback estimate">Fallback</span>'
                      : resolved.source === 'custom'
                        ? ' <span class="badge">Custom</span>'
                        : '';
                  return `<tr>
                    <td class="left"><code>${escapeHtml(m.model)}</code>${sourceBadge}</td>
                    <td class="left" style="opacity:0.8;font-size:11px;white-space:nowrap;">${escapeHtml(rateStr)}</td>
                    <td>${m.requests}</td>
                    <td>${formatTokens(m.tokens.input)}</td>
                    <td>${formatTokens(m.tokens.output)}</td>
                    <td>${formatTokens(m.tokens.cacheRead)}</td>
                    <td>${formatTokens(m.tokens.cacheWrite)}</td>
                    <td><strong>${formatTokens(m.totalTokens)}</strong></td>
                    <td><strong>${formatUsd(m.costUsd)}</strong></td>
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table>`;

  return `<div class="tool-section">
    <div class="tool-header">
      <div>
        <span class="tool-name">${escapeHtml(tool.displayName)}</span>
        <span class="badge">${escapeHtml(statusBadge)}</span>
      </div>
      <div class="tool-meta">
        <strong>${formatTokens(tool.totalTokens)}</strong> tok · <strong>${formatUsd(tool.totalCostUsd)}</strong>
      </div>
    </div>
    ${body}
  </div>`;
}

function isCanonicalDisplayKey(key: string): boolean {
  const k = key.toLowerCase();
  if (k.includes('/') || k.includes(':')) return false;
  if (/^(us|eu|apac|global|au|jp|ca)\./.test(k)) return false;
  if (k.startsWith('anthropic.') || k.startsWith('amazon.') || k.startsWith('meta.')) {
    return false;
  }
  return true;
}

function renderPricingReferenceParts(
  customPricing: Record<string, Partial<ModelPricing>>,
  remotePricing: Record<string, ModelPricing>
): { summaryText: string; rowsHtml: string } {
  const allKeys = new Set<string>([
    ...Object.keys(DEFAULT_MODEL_PRICING),
    ...Object.keys(customPricing),
  ]);

  for (const k of Object.keys(remotePricing)) {
    if (isCanonicalDisplayKey(k)) {
      allKeys.add(k);
    }
  }

  const sorted = sortModelKeysNewestFirst(Array.from(allKeys));
  const rowsHtml = sorted
    .map((key) => {
      const resolved = resolveModelPricingWithSource(key, customPricing, remotePricing);
      const p = resolved.pricing;
      const badge =
        resolved.source === 'custom'
          ? '<span class="badge">Custom</span>'
          : resolved.source === 'remote'
            ? '<span class="badge">Remote</span>'
            : '';
      return `<tr>
        <td class="left"><code>${escapeHtml(key)}</code> ${badge}</td>
        <td>$${p.input}</td>
        <td>$${p.output}</td>
        <td>$${p.cacheRead}</td>
        <td>$${p.cacheWrite}</td>
      </tr>`;
    })
    .join('');

  return {
    summaryText: `Model Pricing Reference ($ / 1M tokens) — ${sorted.length} models`,
    rowsHtml,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
