import * as vscode from 'vscode';
import { UsageDetailPanel } from './detailPanel';
import { PricingSyncService } from './pricingSync';
import { UsageStatusBar } from './statusBar';
import { UsageTracker } from './tracker';

export function activate(context: vscode.ExtensionContext): void {
  const pricingSync = new PricingSyncService(context.globalStorageUri.fsPath);
  const tracker = new UsageTracker();
  const statusBar = new UsageStatusBar();

  tracker.setRemotePricing(pricingSync.getRemotePricing());

  const runPricingSync = async (force: boolean) => {
    const updated = await pricingSync.syncNow(force);
    if (updated) {
      tracker.setRemotePricing(pricingSync.getRemotePricing());
      await tracker.refresh();
    }
    return updated;
  };

  context.subscriptions.push(
    tracker,
    statusBar,
    tracker.onDidUpdate((summary) => {
      statusBar.update(summary);
      UsageDetailPanel.updateIfOpen(summary, pricingSync);
    }),
    vscode.commands.registerCommand('aiUsage.showDetails', async () => {
      const summary = tracker.getLastSummary() ?? (await tracker.refresh());
      UsageDetailPanel.show(summary, pricingSync);
    }),
    vscode.commands.registerCommand('aiUsage.refresh', async () => {
      await tracker.refresh();
    }),
    vscode.commands.registerCommand('aiUsage.syncPricing', async () => {
      const ok = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'AI Usage: Syncing remote model pricing...',
          cancellable: false,
        },
        () => runPricingSync(true)
      );
      const status = pricingSync.getStatus();
      if (ok) {
        UsageDetailPanel.notifySyncResult(
          true,
          `Synced ${status.modelCount} model prices`
        );
        void vscode.window.showInformationMessage(
          `AI Usage: Synced ${status.modelCount} model prices.`
        );
      } else {
        const msg = status.lastError
          ? `Sync failed: ${status.lastError}`
          : 'No updates found';
        UsageDetailPanel.notifySyncResult(false, msg);
        void vscode.window.showWarningMessage(
          `AI Usage: Pricing sync failed (${status.lastError ?? 'unknown error'}). Using cached/built-in rates.`
        );
      }
      const last = tracker.getLastSummary();
      if (last) {
        UsageDetailPanel.updateIfOpen(last, pricingSync);
      }
    }),
    vscode.commands.registerCommand('aiUsage.openSettings', () => {
      void vscode.commands.executeCommand(
        'workbench.action.openSettings',
        'aiUsage.modelPricing'
      );
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void tracker.refresh();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('aiUsage')) {
        statusBar.recreateIfAlignmentChanged();
        tracker.applyConfiguration();
        void tracker.refresh();
      }
    })
  );

  void tracker.refresh();
  void runPricingSync(false);
}

export function deactivate(): void {
  // Disposables are cleaned up via context.subscriptions
}
