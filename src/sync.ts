import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import { ServerConfig } from './config';
import { ConnectionManager } from './connections';
import { RemoteCache } from './remoteCache';
import { SyncStateStore } from './syncState';
import { SyncAction, SyncStatus, decideSync } from './syncDecision';
import { DownloadJob, LocalFile, RemoteFile, TransferService, UploadJob } from './transfer';
import { errorMessage, log } from './log';
import { page } from './webviewUtil';

type Action = SyncAction;
type Status = SyncStatus;

interface SyncRow {
  rel: string;
  status: Status;
  action: Action;
  local?: { size: number; mtime: number };
  remote?: { size: number; mtime: number };
}

/** "Sync with Deployed" dialog: compares a local folder with its remote counterpart. */
export class SyncPanel {
  private panel?: vscode.WebviewPanel;
  private rows: SyncRow[] = [];
  private localFiles = new Map<string, LocalFile>();
  private remoteFiles = new Map<string, RemoteFile>();

  private constructor(
    private readonly server: ServerConfig,
    private readonly localRoot: string,
    private readonly remoteRoot: string,
    private readonly transfer: TransferService,
    private readonly connections: ConnectionManager,
    private readonly cache: RemoteCache,
    private readonly state: SyncStateStore,
  ) {}

  static async open(
    server: ServerConfig,
    localRoot: string,
    transfer: TransferService,
    connections: ConnectionManager,
    cache: RemoteCache,
    state: SyncStateStore,
  ): Promise<void> {
    const mapper = transfer.mapper;
    const st = await fs.stat(localRoot).catch(() => undefined);
    if (st && !st.isDirectory()) localRoot = path.dirname(localRoot);
    const remoteRoot = mapper.localToRemote(server, localRoot);
    if (!remoteRoot) {
      void vscode.window.showWarningMessage(`${mapper.relLocal(localRoot) || localRoot} is not mapped on "${server.name}".`);
      return;
    }
    const p = new SyncPanel(server, localRoot, remoteRoot, transfer, connections, cache, state);
    if (await p.scan()) p.show();
  }

  private async scan(): Promise<boolean> {
    const mapper = this.transfer.mapper;
    let ok = true;
    const op = this.transfer.monitor.start(`Comparing ${this.remoteRoot}`, { server: this.server.name, phase: 'reading local files...' });
    await this.transfer.track(op, false,
      async () => {
        const token = op.token;
        try {
          const local = await this.transfer.walkLocal(this.server, this.localRoot, token);
          op.info(`[${this.server.name}] ${local.length} local files in ${this.localRoot}`);
          op.setPhase('reading remote files...');
          const remoteExists = await this.connections.get(this.server).run((c) => c.stat(this.remoteRoot));
          const remote = remoteExists ? await this.transfer.walkRemote(this.server, this.remoteRoot, token, (d) => op.setPhase(`reading ${d}`)) : [];
          if (token.isCancellationRequested) {
            ok = false;
            op.finish('Cancelled');
            return;
          }
          op.info(`[${this.server.name}] ${remote.length} remote files in ${this.remoteRoot}`);
          this.localFiles = new Map(local.map((f) => [path.relative(this.localRoot, f.fsPath).split(path.sep).join('/'), f]));
          this.remoteFiles = new Map();
          for (const f of remote) {
            const rel = path.posix.relative(this.remoteRoot, f.path);
            if (mapper.isLocalExcluded(this.server, path.join(this.localRoot, ...rel.split('/')))) continue;
            this.remoteFiles.set(rel, f);
          }
          this.rows = this.compare();
          op.finish(`${this.rows.length} differences found`);
        } catch (err) {
          ok = false;
          op.error(`[${this.server.name}] compare failed: ${errorMessage(err)}`);
          op.finish(errorMessage(err), 'failed');
          void vscode.window.showErrorMessage(`Sync with "${this.server.name}" failed: ${errorMessage(err)}`);
        }
      },
    );
    return ok;
  }

  private compare(): SyncRow[] {
    const rows: SyncRow[] = [];
    const all = new Set([...this.localFiles.keys(), ...this.remoteFiles.keys()]);
    for (const rel of [...all].sort()) {
      const l = this.localFiles.get(rel);
      const r = this.remoteFiles.get(rel);
      const local = l && { size: l.size, mtime: l.mtime };
      const remote = r && { size: r.entry.size, mtime: r.entry.mtime };
      const d = decideSync(local, remote, r && this.state.get(this.server.id, r.path));
      if (d.kind === 'differs') rows.push({ rel, status: d.status, action: d.action, local, remote });
      else if (d.kind === 'sameUntracked') {
        // No history: same size = treated as equal; tracked from now on.
        this.state.set(this.server.id, r!.path, { lm: l!.mtime, ls: l!.size, rm: r!.entry.mtime, rs: r!.entry.size });
      }
    }
    return rows;
  }

  private show(): void {
    const rel = this.transfer.mapper.relLocal(this.localRoot) || '(progetto)';
    this.panel = vscode.window.createWebviewPanel('boringFtp.sync', `Sync: ${rel} ↔ ${this.server.name}`, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });
    this.panel.webview.html = this.html();
    this.panel.webview.onDidReceiveMessage((m) => void this.onMessage(m));
  }

  private post(): void {
    void this.panel?.webview.postMessage({
      type: 'rows',
      rows: this.rows,
      server: this.server.name,
      local: this.transfer.mapper.relLocal(this.localRoot) || '.',
      remote: this.remoteRoot,
    });
  }

  private async onMessage(m: { type: string; rel?: string; actions?: Record<string, Action> }): Promise<void> {
    switch (m.type) {
      case 'ready':
        this.post();
        break;
      case 'diff': {
        const r = this.remoteFiles.get(m.rel!);
        const l = this.localFiles.get(m.rel!);
        if (r && l) await this.transfer.openDiff(this.server, vscode.Uri.file(l.fsPath), r.path);
        break;
      }
      case 'open': {
        const l = this.localFiles.get(m.rel!);
        if (l) await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(l.fsPath), { preview: true, viewColumn: vscode.ViewColumn.Beside });
        break;
      }
      case 'refresh':
        if (await this.scan()) this.post();
        break;
      case 'sync':
        await this.execute(m.actions ?? {});
        if (await this.scan()) this.post();
        break;
    }
  }

  private async execute(actions: Record<string, Action>): Promise<void> {
    const uploads: UploadJob[] = [];
    const downloads: DownloadJob[] = [];
    const delLocal: string[] = [];
    const delRemote: string[] = [];
    for (const row of this.rows) {
      const action = actions[row.rel] ?? row.action;
      const l = this.localFiles.get(row.rel);
      const r = this.remoteFiles.get(row.rel);
      const localPath = path.join(this.localRoot, ...row.rel.split('/'));
      const remotePath = path.posix.join(this.remoteRoot, row.rel);
      if (action === 'upload' && l) uploads.push({ local: l.fsPath, remote: remotePath });
      else if (action === 'download' && r) downloads.push({ remote: r.path, local: localPath, entry: r.entry });
      else if (action === 'deleteLocal' && l) delLocal.push(l.fsPath);
      else if (action === 'deleteRemote' && r) delRemote.push(r.path);
    }
    const total = uploads.length + downloads.length + delLocal.length + delRemote.length;
    if (!total) {
      void vscode.window.showInformationMessage('No action selected.');
      return;
    }
    if (delLocal.length || delRemote.length) {
      const ok = await vscode.window.showWarningMessage(
        `${delLocal.length} local file(s) and ${delRemote.length} remote file(s) will be deleted. Continue?`,
        { modal: true },
        'Delete and Sync',
      );
      if (ok !== 'Delete and Sync') return;
    }
    if (uploads.length) await this.transfer.runUploads(this.server, uploads, { skipRemoteCheck: true });
    if (downloads.length) await this.transfer.runDownloads(this.server, downloads);
    if (!delLocal.length && !delRemote.length) return;
    const op = this.transfer.monitor.start(`Deleting ${delLocal.length + delRemote.length} files`, { server: this.server.name, files: delLocal.length + delRemote.length });
    await this.transfer.track(op, false, async () => {
      for (const p of delLocal) {
        if (op.cancelled) return;
        op.fileStart(p, 0);
        try {
          await vscode.workspace.fs.delete(vscode.Uri.file(p), { useTrash: true });
          op.fileDone(true, 0);
          op.info(`deleted locally ${p}`);
        } catch (err) {
          op.fileDone(false);
          op.error(`local delete failed ${p}: ${errorMessage(err)}`);
        }
      }
      const conn = this.connections.get(this.server);
      for (const p of delRemote) {
        if (op.cancelled) return;
        op.fileStart(p, 0);
        try {
          await conn.run((c) => c.deleteFile(p));
          this.state.delete(this.server.id, p);
          this.cache.invalidatePath(this.server.id, p);
          op.fileDone(true, 0);
          op.info(`[${this.server.name}] deleted ${p}`);
        } catch (err) {
          op.fileDone(false);
          op.error(`[${this.server.name}] delete failed ${p}: ${errorMessage(err)}`);
        }
      }
    });
    op.finish(`${op.filesDone} deleted${op.filesFailed ? `, ${op.filesFailed} failed` : ''}${op.cancelled ? ', cancelled' : ''}`);
  }

  private html(): string {
    const css = `
header { position: sticky; top: 0; background: var(--vscode-editor-background); padding: 10px 16px; border-bottom: 1px solid var(--vscode-panel-border); z-index: 1; }
header h2 { margin: 0 0 4px; font-size: 1.1em; font-weight: 600; }
.toolbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 8px; }
.toolbar .spacer { flex: 1; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: 3px 8px; white-space: nowrap; }
th { position: sticky; top: 0; font-weight: 600; color: var(--vscode-descriptionForeground); border-bottom: 1px solid var(--vscode-panel-border); }
tbody tr:hover { background: var(--vscode-list-hoverBackground); }
td.path { white-space: normal; word-break: break-all; width: 40%; }
td.num { text-align: right; font-variant-numeric: tabular-nums; }
.st { display: inline-block; padding: 0 6px; border-radius: 8px; font-size: .9em; }
.localOnly, .localNewer { color: var(--vscode-gitDecoration-addedResourceForeground); }
.remoteOnly, .remoteNewer { color: var(--vscode-gitDecoration-modifiedResourceForeground); }
.conflict { color: var(--vscode-gitDecoration-conflictingResourceForeground, var(--vscode-errorForeground)); font-weight: 600; }
.different { color: var(--vscode-gitDecoration-renamedResourceForeground); }
.empty { padding: 40px; text-align: center; }
.wrap { padding: 0 8px 16px; }
`;
    const body = `
<header>
  <h2 id="title">Sync</h2>
  <div class="muted" id="subtitle"></div>
  <div class="toolbar">
    <label class="muted">Filter <input id="filter" placeholder="path..." /></label>
    <button class="secondary" id="allUp" title="Set Upload for all local files">All → Upload</button>
    <button class="secondary" id="allDown" title="Set Download for all remote files">All ← Download</button>
    <button class="secondary" id="allSkip">Skip All</button>
    <span class="spacer"></span>
    <span class="muted" id="summary"></span>
    <button class="secondary" id="refresh">Refresh</button>
    <button id="sync">Sync</button>
  </div>
</header>
<div class="wrap">
  <table>
    <thead><tr><th>Path</th><th>Status</th><th>Local</th><th>Remote</th><th>Action</th><th></th></tr></thead>
    <tbody id="rows"></tbody>
  </table>
  <div class="empty muted" id="empty" hidden>No differences: local and remote are in sync.</div>
</div>`;
    const script = `
const LABELS = { localOnly: 'Local only', remoteOnly: 'Remote only', localNewer: 'Local changed', remoteNewer: 'Remote changed', conflict: 'Conflict', different: 'Different' };
let rows = [];
const actions = {};
const $ = (id) => document.getElementById(id);
function fmtSize(n) { if (n == null) return ''; if (n < 1024) return n + ' B'; if (n < 1048576) return (n/1024).toFixed(1) + ' KB'; return (n/1048576).toFixed(1) + ' MB'; }
function fmtDate(t) { return t ? new Date(t).toLocaleString() : ''; }
function info(x) { return x ? fmtSize(x.size) + ' · ' + fmtDate(x.mtime) : '—'; }
function options(r) {
  const o = [['skip', '— Skip']];
  if (r.local) o.push(['upload', '→ Upload']);
  if (r.remote) o.push(['download', '← Download']);
  if (r.local && !r.remote) o.push(['deleteLocal', '✕ Delete local']);
  if (r.remote && !r.local) o.push(['deleteRemote', '✕ Delete remote']);
  return o;
}
function render() {
  const f = $('filter').value.toLowerCase();
  const tb = $('rows');
  tb.textContent = '';
  let shown = 0;
  for (const r of rows) {
    if (f && !r.rel.toLowerCase().includes(f)) continue;
    shown++;
    const tr = document.createElement('tr');
    const td = (text, cls) => { const c = document.createElement('td'); if (cls) c.className = cls; c.textContent = text; tr.appendChild(c); return c; };
    const p = td(r.rel, 'path'); p.title = r.rel;
    const s = td(''); const span = document.createElement('span'); span.className = 'st ' + r.status; span.textContent = LABELS[r.status]; s.appendChild(span);
    td(info(r.local), 'muted'); td(info(r.remote), 'muted');
    const a = td(''); const sel = document.createElement('select');
    for (const [v, l] of options(r)) { const op = document.createElement('option'); op.value = v; op.textContent = l; sel.appendChild(op); }
    sel.value = actions[r.rel] || r.action;
    sel.onchange = () => { actions[r.rel] = sel.value; summary(); };
    a.appendChild(sel);
    const b = td('');
    if (r.local && r.remote) { const btn = document.createElement('button'); btn.className = 'icon'; btn.textContent = '⇄ Diff'; btn.title = 'Compare'; btn.onclick = () => vscode.postMessage({ type: 'diff', rel: r.rel }); b.appendChild(btn); }
    else if (r.local) { const btn = document.createElement('button'); btn.className = 'icon'; btn.textContent = 'Open'; btn.onclick = () => vscode.postMessage({ type: 'open', rel: r.rel }); b.appendChild(btn); }
    tb.appendChild(tr);
  }
  $('empty').hidden = rows.length > 0;
  summary();
}
function summary() {
  let up = 0, down = 0, del = 0;
  for (const r of rows) { const a = actions[r.rel] || r.action; if (a === 'upload') up++; else if (a === 'download') down++; else if (a.startsWith('delete')) del++; }
  $('summary').textContent = '↑ ' + up + '  ↓ ' + down + (del ? '  ✕ ' + del : '');
  $('sync').disabled = up + down + del === 0;
}
function setAll(kind) { for (const r of rows) { if (kind === 'skip') actions[r.rel] = 'skip'; else if (kind === 'upload' && r.local) actions[r.rel] = 'upload'; else if (kind === 'download' && r.remote) actions[r.rel] = 'download'; } render(); }
$('filter').oninput = render;
$('allUp').onclick = () => setAll('upload');
$('allDown').onclick = () => setAll('download');
$('allSkip').onclick = () => setAll('skip');
$('refresh').onclick = () => vscode.postMessage({ type: 'refresh' });
$('sync').onclick = () => { const a = {}; for (const r of rows) a[r.rel] = actions[r.rel] || r.action; vscode.postMessage({ type: 'sync', actions: a }); };
window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.type === 'rows') {
    rows = m.rows; for (const k of Object.keys(actions)) delete actions[k];
    $('title').textContent = 'Sync with ' + m.server;
    $('subtitle').textContent = 'Local: ' + m.local + '   ↔   Remote: ' + m.remote + '   (' + rows.length + ' differences)';
    render();
  }
});
vscode.postMessage({ type: 'ready' });
`;
    return page(this.panel!.webview, 'Sync', css, body, script);
  }
}
