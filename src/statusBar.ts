import * as path from 'path';
import * as vscode from 'vscode';
import { formatDuration, formatTokens, formatUsd } from './pricing';
import { RepoUsageSummary } from './types';

export class UsageStatusBar implements vscode.Disposable {
  private item: vscode.StatusBarItem;

  constructor() {
    this.item = this.createItem();
    this.item.text = '$(pulse) AI: ...';
    this.item.tooltip = 'Loading AI token usage...';
    this.item.show();
  }

  private createItem(): vscode.StatusBarItem {
    const cfg = vscode.workspace.getConfiguration('aiUsage');
    const align =
      cfg.get<string>('statusBarAlignment', 'right') === 'left'
        ? vscode.StatusBarAlignment.Left
        : vscode.StatusBarAlignment.Right;

    const item = vscode.window.createStatusBarItem(align, 100);
    item.command = 'aiUsage.showDetails';
    return item;
  }

  public recreateIfAlignmentChanged(): void {
    const cfg = vscode.workspace.getConfiguration('aiUsage');
    const desired =
      cfg.get<string>('statusBarAlignment', 'right') === 'left'
        ? vscode.StatusBarAlignment.Left
        : vscode.StatusBarAlignment.Right;

    if (this.item.alignment !== desired) {
      const prevText = this.item.text;
      const prevTooltip = this.item.tooltip;
      this.item.dispose();
      this.item = this.createItem();
      this.item.text = prevText;
      this.item.tooltip = prevTooltip;
      this.item.show();
    }
  }

  public update(summary: RepoUsageSummary): void {
    if (summary.workspacePaths.length === 0) {
      this.item.text = '$(pulse) AI: No repo';
      this.item.tooltip = 'Open a folder or repository to track AI token usage.';
      return;
    }

    const cfg = vscode.workspace.getConfiguration('aiUsage');
    const showCost = cfg.get<boolean>('showCost', true);

    const tokStr = formatTokens(summary.totalTokens);
    const costStr = formatUsd(summary.totalCostUsd);
    this.item.text = showCost
      ? `$(pulse) ${tokStr} tok · ${costStr}`
      : `$(pulse) ${tokStr} tok`;

    this.item.tooltip = buildTooltip(summary);
  }

  public dispose(): void {
    this.item.dispose();
  }
}

function buildTooltip(summary: RepoUsageSummary): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.isTrusted = true;

  const repoNames = summary.workspacePaths.map((p) => path.basename(p)).join(', ');
  md.appendMarkdown(`**AI Usage — ${repoNames}**\n\n`);
  md.appendMarkdown(
    `Total: **${formatTokens(summary.totalTokens)} tokens** (${formatUsd(summary.totalCostUsd)}) · Active: **${formatDuration(summary.activeTimeMs)}**\n\n`
  );
  md.appendMarkdown(`---\n\n`);

  for (const tool of Object.values(summary.tools)) {
    if (!tool.enabled) continue;
    const archivedNote =
      tool.archivedSessions && tool.archivedSessions > 0
        ? `, ${tool.archivedSessions} archived`
        : '';
    md.appendMarkdown(
      `**${tool.displayName}**: ${formatTokens(tool.totalTokens)} tok · ${formatUsd(tool.totalCostUsd)} _(${tool.sessions} sessions${archivedNote} · ${formatDuration(tool.activeTimeMs)})_\n\n`
    );

    const sortedModels = Object.values(tool.models).sort(
      (a, b) => b.costUsd - a.costUsd
    );
    for (const m of sortedModels.slice(0, 5)) {
      md.appendMarkdown(
        `- \`${m.model}\`: ${formatTokens(m.totalTokens)} tok (${formatUsd(m.costUsd)})\n`
      );
    }
    if (sortedModels.length > 0) {
      md.appendMarkdown('\n');
    }
  }

  md.appendMarkdown(`---\n_Click to open detailed breakdown_`);
  return md;
}
