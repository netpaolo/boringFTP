import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import { ConfigManager } from './config';
import { PART_SUFFIX, TransferService } from './transfer';

/** Wait after the last change before uploading: groups saves and bursts of changes (git, builds). */
const BATCH_DELAY_MS = 300;
/** A file system event this close to a save or rename in VS Code is its echo. */
const SAVE_ECHO_MS = 2000;

/** Automatic upload on save and propagation of deletions/renames to the default server. */
export class AutoUploader implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly reasons = new Map<string, vscode.TextDocumentSaveReason>();
  /** Files waiting to be uploaded (local paths). */
  private readonly pending = new Set<string>();
  private timer?: NodeJS.Timeout;
  /** Last editor save for each file, to ignore the file system event that follows it. */
  private readonly savedAt = new Map<string, number>();
  /** Targets of renames made in VS Code and already applied on the server (files or folders). */
  private readonly renamedAt = new Map<string, number>();
  private watcher?: vscode.FileSystemWatcher;
  private watchedRoot?: string;
  /** Files not to upload automatically (saved by an explicit upload). */
  readonly suppressed = new Set<string>();

  constructor(
    private readonly config: ConfigManager,
    private readonly transfer: TransferService,
  ) {
    this.disposables.push(
      vscode.workspace.onWillSaveTextDocument((e) => this.reasons.set(e.document.uri.toString(), e.reason)),
      vscode.workspace.onDidSaveTextDocument((doc) => this.onSaved(doc)),
      vscode.workspace.onDidDeleteFiles((e) => void this.onDeleted(e)),
      vscode.workspace.onWillRenameFiles((e) => {
        if (!this.config.current.renameRemoteOnLocalRename) return;
        for (const f of e.files) if (f.newUri.scheme === 'file') this.renamedAt.set(f.newUri.fsPath, Date.now());
      }),
      vscode.workspace.onDidRenameFiles((e) => void this.onRenamed(e)),
      config.onDidChange(() => this.updateWatcher()),
    );
    this.updateWatcher();
  }

  /** Watching files changed outside VS Code is active only with upload "Always" and its own option. */
  private updateWatcher(): void {
    const cfg = this.config.current;
    const root = this.config.workspaceRoot;
    const want = cfg.uploadOnSave === 'always' && cfg.uploadExternalChanges && root ? root.fsPath : undefined;
    if (want === this.watchedRoot) return;
    this.watcher?.dispose();
    this.watcher = undefined;
    this.watchedRoot = want;
    if (!want || !root) return;
    const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, '**/*'), false, false, true);
    w.onDidCreate((uri) => void this.onExternalChange(uri));
    w.onDidChange((uri) => void this.onExternalChange(uri));
    this.watcher = w;
  }

  private onSaved(doc: vscode.TextDocument): void {
    const key = doc.uri.toString();
    const reason = this.reasons.get(key);
    this.reasons.delete(key);
    if (doc.uri.scheme !== 'file') return;
    this.savedAt.set(doc.uri.fsPath, Date.now());
    const cfg = this.config.current;
    if (cfg.uploadOnSave === 'never') return;
    if (this.suppressed.has(doc.uri.fsPath)) return;
    if (cfg.uploadOnSave === 'explicit' && reason !== undefined && reason !== vscode.TextDocumentSaveReason.Manual) return;
    if (this.eligible(doc.uri.fsPath)) this.schedule(doc.uri.fsPath);
  }

  /** File created or changed outside the editor (git, builds, terminal, other programs). */
  private async onExternalChange(uri: vscode.Uri): Promise<void> {
    if (uri.scheme !== 'file') return;
    const p = uri.fsPath;
    if (p.endsWith(PART_SUFFIX) || this.suppressed.has(p) || this.transfer.isOwnLocalWrite(p)) return;
    const saved = this.savedAt.get(p);
    if (saved !== undefined) {
      if (Date.now() - saved < SAVE_ECHO_MS) return;
      this.savedAt.delete(p);
    }
    if (this.isRenameEcho(p) || !this.eligible(p)) return;
    // Not folders: the files inside them produce their own events.
    const st = await fs.stat(p).catch(() => undefined);
    if (st?.isFile()) this.schedule(p);
  }

  /** The path is (or is inside) the target of a recent rename, already applied on the server. */
  private isRenameEcho(fsPath: string): boolean {
    const now = Date.now();
    let echo = false;
    for (const [target, t] of this.renamedAt) {
      if (now - t > SAVE_ECHO_MS) this.renamedAt.delete(target);
      else if (fsPath === target || fsPath.startsWith(target + path.sep)) echo = true;
    }
    return echo;
  }

  /** The file must be uploaded to the default server: it is mapped, not excluded and not the configuration file. */
  private eligible(fsPath: string): boolean {
    if (this.config.configUri && fsPath === this.config.configUri.fsPath) return false;
    const server = this.config.defaultServer;
    if (!server) return false;
    let mapper;
    try {
      mapper = this.transfer.mapper;
    } catch {
      return false;
    }
    return !mapper.isLocalExcluded(server, fsPath) && !!mapper.localToRemote(server, fsPath);
  }

  private schedule(fsPath: string): void {
    this.pending.add(fsPath);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), BATCH_DELAY_MS);
  }

  private flush(): void {
    this.timer = undefined;
    const files = [...this.pending];
    this.pending.clear();
    const server = this.config.defaultServer;
    if (!server || !files.length) return;
    void this.transfer.upload(
      server,
      files.map((p) => vscode.Uri.file(p)),
      { auto: true },
    );
  }

  private async onDeleted(e: vscode.FileDeleteEvent): Promise<void> {
    const server = this.config.defaultServer;
    if (!server || !this.config.current.deleteRemoteOnLocalDelete) return;
    for (const uri of e.files) if (uri.scheme === 'file') await this.transfer.deleteRemoteFor(server, uri.fsPath, false);
  }

  private async onRenamed(e: vscode.FileRenameEvent): Promise<void> {
    const server = this.config.defaultServer;
    if (!server || !this.config.current.renameRemoteOnLocalRename) return;
    for (const f of e.files) {
      if (f.oldUri.scheme === 'file' && f.newUri.scheme === 'file') await this.transfer.renameRemoteFor(server, f.oldUri.fsPath, f.newUri.fsPath);
    }
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
    this.watcher?.dispose();
    if (this.timer) clearTimeout(this.timer);
  }
}
