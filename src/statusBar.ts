import * as vscode from 'vscode';
import { ConfigManager } from './config';
import { ConnectionManager } from './connections';
import { TransferService } from './transfer';

export class DeploymentStatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('boringFtp.status', vscode.StatusBarAlignment.Left, 50);
  /** Button on the right side of the status bar that opens the Remote Host view, wherever it is. */
  private readonly openItem = vscode.window.createStatusBarItem('boringFtp.openRemoteHost', vscode.StatusBarAlignment.Right, 100);

  constructor(
    private readonly config: ConfigManager,
    connections: ConnectionManager,
  ) {
    this.item.name = 'Deployment';
    this.item.command = 'boringFtp.statusMenu';
    this.openItem.name = 'Remote Host';
    this.openItem.text = '$(server-environment) Remote Host';
    this.openItem.tooltip = 'Open the Remote Host view';
    this.openItem.command = 'boringFtp.openRemoteHost';
    this.openItem.show();
    config.onDidChange(() => this.update());
    connections.onDidChange(() => this.update());
    this.update();
  }

  update(): void {
    const cfg = this.config.current;
    if (!cfg.servers.length) {
      this.item.hide();
      return;
    }
    const s = this.config.defaultServer;
    const auto = cfg.uploadOnSave !== 'never';
    this.item.text = `$(server-environment) ${s ? s.name : 'No server'}${auto ? ' $(sync)' : ''}`;
    const autoText = cfg.uploadOnSave === 'always' ? 'always' : cfg.uploadOnSave === 'explicit' ? 'on explicit save' : 'off';
    this.item.tooltip = new vscode.MarkdownString(
      `**Deployment**\n\nDefault server: ${s ? `**${s.name}** (${s.type.toUpperCase()} ${s.host})` : '_none_'}\n\nAutomatic upload: ${autoText}\n\n_Click for deployment actions_`,
    );
    this.item.show();
  }

  dispose(): void {
    this.item.dispose();
    this.openItem.dispose();
  }
}

/** Colors in the Explorer the paths excluded from deployment to the default server. */
export class ExcludedDecorationProvider implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.emitter.event;
  private readonly reg: vscode.Disposable;

  constructor(
    private readonly config: ConfigManager,
    private readonly transfer: TransferService,
  ) {
    this.reg = vscode.window.registerFileDecorationProvider(this);
    config.onDidChange(() => this.emitter.fire(undefined));
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== 'file') return undefined;
    const server = this.config.defaultServer;
    if (!server) return undefined;
    try {
      const mapper = this.transfer.mapper;
      if (mapper.relLocal(uri.fsPath) === undefined) return undefined;
      if (mapper.isLocalExcluded(server, uri.fsPath)) {
        return { tooltip: `Excluded from deployment on ${server.name}`, color: new vscode.ThemeColor('gitDecoration.ignoredResourceForeground'), propagate: false };
      }
    } catch {
      /* no workspace */
    }
    return undefined;
  }

  dispose(): void {
    this.reg.dispose();
    this.emitter.dispose();
  }
}
