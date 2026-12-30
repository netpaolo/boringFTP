import * as vscode from 'vscode';
import { LogLevel, setLogSink, writeChannel } from './log';
import { page } from './webviewUtil';

export type OpStatus = 'running' | 'done' | 'failed' | 'cancelled';

interface LineDto {
  t: number;
  level: LogLevel;
  msg: string;
}

interface OpDto {
  kind: 'op';
  id: number;
  title: string;
  server?: string;
  status: OpStatus;
  /** Current phase (e.g. "reading remote folders..."), shown instead of the current file. */
  phase?: string;
  t0: number;
  t1?: number;
  filesTotal: number;
  filesDone: number;
  filesFailed: number;
  bytesTotal: number;
  bytesDone: number;
  current?: { name: string; size: number; bytes: number };
  summary?: string;
  cancellable: boolean;
  lines: LineDto[];
}

interface LogDto {
  kind: 'log';
  id: number;
  t: number;
  level: LogLevel;
  msg: string;
}

type Entry = OpDto | LogDto;

const MAX_ENTRIES = 300;
const MAX_LINES = 1000;
const FLUSH_MS = 120;

type Reporter = vscode.Progress<{ message?: string; increment?: number }>;

/** An operation (upload, download, deletion...) shown in the File Transfer panel. */
export class Operation {
  private readonly cts = new vscode.CancellationTokenSource();
  private reporter?: Reporter;
  private completedBytes = 0;
  /** Files in progress (more than one with parallel transfers). */
  private readonly active = new Map<number, { name: string; size: number; bytes: number }>();
  private nextFileId = 1;
  private lastFileId = 0;
  /** Total lines produced and lines already sent to the webview. */
  totalLines = 0;
  sentLines = 0;

  constructor(
    private readonly monitor: TransferMonitor,
    readonly dto: OpDto,
  ) {}

  get token(): vscode.CancellationToken {
    return this.cts.token;
  }

  get cancelled(): boolean {
    return this.cts.token.isCancellationRequested;
  }

  get finished(): boolean {
    return this.dto.status !== 'running';
  }

  get filesDone(): number {
    return this.dto.filesDone;
  }

  get filesFailed(): number {
    return this.dto.filesFailed;
  }

  cancel(): void {
    if (this.finished || this.cancelled) return;
    this.cts.cancel();
    this.dto.phase = 'cancelling...';
    this.dto.cancellable = false;
    this.changed();
  }

  /** Attaches a VS Code progress indicator (notification or status bar) and its cancellation token. */
  bind(progress: Reporter, token?: vscode.CancellationToken): void {
    this.reporter = progress;
    token?.onCancellationRequested(() => this.cancel());
  }

  setTitle(title: string): void {
    this.dto.title = title;
    this.changed();
  }

  setPhase(text: string | undefined): void {
    this.dto.phase = text;
    if (text) this.reporter?.report({ message: text });
    this.changed();
  }

  setTotals(files: number, bytes: number): void {
    this.dto.filesTotal = files;
    this.dto.bytesTotal = bytes;
    this.changed();
  }

  /**
   * Starts a file and returns its id, to pass to fileProgress/fileDone
   * when several files are in progress at once (without an id, the last one started is used).
   */
  fileStart(name: string, size: number): number {
    const id = this.nextFileId++;
    this.active.set(id, { name, size, bytes: 0 });
    this.lastFileId = id;
    this.dto.phase = undefined;
    this.reporter?.report({ message: name, increment: this.dto.filesTotal ? 100 / this.dto.filesTotal : undefined });
    this.refreshCurrent();
    return id;
  }

  fileProgress(bytes: number, id = this.lastFileId): void {
    const cur = this.active.get(id);
    if (!cur) return;
    cur.bytes = cur.size ? Math.min(bytes, cur.size) : bytes;
    this.refreshCurrent();
  }

  /** Ends a file; size = bytes actually transferred. */
  fileDone(ok: boolean, size?: number, id = this.lastFileId): void {
    const cur = this.active.get(id);
    this.active.delete(id);
    if (ok) {
      this.dto.filesDone++;
      const n = size ?? cur?.size ?? 0;
      this.completedBytes += n;
      // The actual size may differ from the estimated one.
      if (cur && cur.size !== n) this.dto.bytesTotal += n - cur.size;
    } else {
      this.dto.filesFailed++;
      if (cur) this.dto.bytesTotal = Math.max(0, this.dto.bytesTotal - cur.size);
    }
    this.refreshCurrent();
  }

  /** Updates transferred bytes and the file shown: the most recent one in progress, with the count of the others. */
  private refreshCurrent(): void {
    let inFlight = 0;
    let last: { name: string; size: number; bytes: number } | undefined;
    for (const f of this.active.values()) {
      inFlight += f.bytes;
      last = f;
    }
    this.dto.bytesDone = this.completedBytes + inFlight;
    const others = this.active.size - 1;
    this.dto.current = last && { ...last, name: others > 0 ? `${last.name} (+${others} in parallel)` : last.name };
    this.changed();
  }

  info(msg: string): void {
    this.line('info', msg);
  }

  warn(msg: string): void {
    this.line('warn', msg);
  }

  error(msg: string): void {
    this.line('error', msg);
  }

  private line(level: LogLevel, msg: string): void {
    writeChannel(level, msg);
    this.dto.lines.push({ t: Date.now(), level, msg });
    if (this.dto.lines.length > MAX_LINES) this.dto.lines.splice(0, this.dto.lines.length - MAX_LINES);
    this.totalLines++;
    this.changed();
  }

  /** Ends the operation. Without an explicit status, infers it from cancellation and errors. */
  finish(summary?: string, status?: OpStatus): void {
    if (this.finished) return;
    this.dto.status = status ?? (this.cancelled ? 'cancelled' : this.dto.filesFailed ? 'failed' : 'done');
    this.dto.t1 = Date.now();
    this.dto.summary = summary;
    this.active.clear();
    this.dto.current = undefined;
    this.dto.phase = undefined;
    this.dto.cancellable = false;
    this.reporter = undefined;
    this.cts.dispose();
    this.changed();
  }

  private changed(): void {
    this.monitor.markDirty(this.dto.id);
  }
}

/** "File Transfer" panel in the bottom area: operations newest first, older ones and log messages in collapsible groups. */
export class TransferMonitor implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = 'boringFtp.transfers';

  private entries: Entry[] = [];
  private readonly ops = new Map<number, Operation>();
  private view?: vscode.WebviewView;
  private ready = false;
  private readonly dirty = new Set<number>();
  private removed: number[] = [];
  private timer?: NodeJS.Timeout;
  private nextId = 1;
  private readonly disposables: vscode.Disposable[] = [];

  constructor() {
    this.disposables.push(vscode.window.registerWebviewViewProvider(TransferMonitor.viewId, this, { webviewOptions: { retainContextWhenHidden: true } }));
    setLogSink((level, msg) => this.logLine(level, msg));
  }

  /** Starts a new operation. */
  start(title: string, opts: { server?: string; cancellable?: boolean; files?: number; bytes?: number; phase?: string } = {}): Operation {
    const dto: OpDto = {
      kind: 'op',
      id: this.nextId++,
      title,
      server: opts.server,
      status: 'running',
      phase: opts.phase,
      t0: Date.now(),
      filesTotal: opts.files ?? 0,
      filesDone: 0,
      filesFailed: 0,
      bytesTotal: opts.bytes ?? 0,
      bytesDone: 0,
      cancellable: opts.cancellable ?? true,
      lines: [],
    };
    const op = new Operation(this, dto);
    this.ops.set(dto.id, op);
    this.push(dto);
    return op;
  }

  /** Shows the panel without taking focus from the editor. */
  async reveal(): Promise<void> {
    if (this.view) {
      this.view.show(true);
      return;
    }
    try {
      await vscode.commands.executeCommand(`${TransferMonitor.viewId}.open`, { preserveFocus: true });
    } catch {
      await vscode.commands.executeCommand(`${TransferMonitor.viewId}.focus`);
    }
  }

  /** Removes finished operations and messages from the panel. */
  clearFinished(): void {
    this.entries = this.entries.filter((e) => e.kind === 'op' && e.status === 'running');
    for (const [id, op] of this.ops) if (op.finished) this.ops.delete(id);
    this.dirty.clear();
    this.removed = [];
    this.sendReset();
  }

  markDirty(id: number): void {
    this.dirty.add(id);
    this.schedule();
  }

  private logLine(level: LogLevel, msg: string): void {
    this.push({ kind: 'log', id: this.nextId++, t: Date.now(), level, msg });
  }

  private push(e: Entry): void {
    this.entries.push(e);
    if (this.entries.length > MAX_ENTRIES) {
      const drop = this.entries.length - MAX_ENTRIES;
      const kept: Entry[] = [];
      let dropped = 0;
      for (const x of this.entries) {
        if (dropped < drop && !(x.kind === 'op' && x.status === 'running')) {
          dropped++;
          this.removed.push(x.id);
          this.dirty.delete(x.id);
          this.ops.delete(x.id);
        } else kept.push(x);
      }
      this.entries = kept;
    }
    this.markDirty(e.id);
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, FLUSH_MS);
  }

  private flush(): void {
    if (!this.view || !this.ready) return;
    const updates: unknown[] = [];
    for (const e of this.entries) {
      if (!this.dirty.has(e.id)) continue;
      if (e.kind === 'log') updates.push(e);
      else updates.push(this.opUpdate(e));
    }
    const removed = this.removed;
    this.dirty.clear();
    this.removed = [];
    if (updates.length || removed.length) void this.view.webview.postMessage({ type: 'update', entries: updates, removed });
  }

  /** Operation state with only the lines not yet sent. */
  private opUpdate(dto: OpDto): unknown {
    const op = this.ops.get(dto.id);
    const { lines, ...rest } = dto;
    let append: LineDto[] = [];
    if (op) {
      const fresh = Math.min(op.totalLines - op.sentLines, lines.length);
      append = fresh > 0 ? lines.slice(lines.length - fresh) : [];
      op.sentLines = op.totalLines;
    }
    return { ...rest, append };
  }

  private sendReset(): void {
    if (!this.view || !this.ready) return;
    for (const op of this.ops.values()) op.sentLines = op.totalLines;
    void this.view.webview.postMessage({ type: 'reset', entries: this.entries });
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    view.webview.options = { enableScripts: true };
    view.webview.html = this.html(view.webview);
    view.onDidDispose(() => {
      if (this.view === view) {
        this.view = undefined;
        this.ready = false;
      }
    });
    view.webview.onDidReceiveMessage((m: { type: string; id?: number }) => {
      if (m.type === 'ready') {
        this.ready = true;
        this.dirty.clear();
        this.removed = [];
        this.sendReset();
      } else if (m.type === 'cancel' && typeof m.id === 'number') {
        this.ops.get(m.id)?.cancel();
      } else if (m.type === 'clear') {
        this.clearFinished();
      } else if (m.type === 'showLog') {
        void vscode.commands.executeCommand('boringFtp.showLog');
      }
    });
  }

  dispose(): void {
    setLogSink(undefined);
    if (this.timer) clearTimeout(this.timer);
    for (const op of this.ops.values()) op.cancel();
    for (const d of this.disposables) d.dispose();
  }

  private html(webview: vscode.Webview): string {
    const css = `
body { background: var(--vscode-panel-background); font-family: var(--vscode-editor-font-family, var(--vscode-font-family)); font-size: var(--vscode-editor-font-size, var(--vscode-font-size)); }
#list { padding: 4px 0 8px; }
#empty { padding: 10px 14px; }
.log { padding: 1px 4px; white-space: pre-wrap; word-break: break-all; }
.group { margin: 6px 8px 0; }
.group.hidden { display: none; }
.ghead { display: flex; align-items: center; gap: 6px; cursor: pointer; user-select: none; min-height: 20px; padding: 0 6px; color: var(--vscode-descriptionForeground); }
.ghead:hover { color: var(--vscode-foreground); }
.group.open > .ghead > .tw { transform: rotate(90deg); }
.gcount { margin-left: auto; font-variant-numeric: tabular-nums; }
.gbody { display: none; }
.group.open > .gbody { display: block; }
#older > .op { margin: 4px 0; }
#logs { margin: 2px 0 0 16px; max-height: 50vh; overflow-y: auto; }
.time { color: var(--vscode-descriptionForeground); margin-right: 6px; font-variant-numeric: tabular-nums; }
.warn { color: var(--vscode-editorWarning-foreground); }
.error { color: var(--vscode-errorForeground); }
.op { margin: 4px 8px; padding: 4px 6px 5px; border-left: 2px solid var(--vscode-progressBar-background); background: var(--vscode-editorWidget-background, transparent); border-radius: 2px; }
.op.done { border-left-color: var(--vscode-testing-iconPassed, #73c991); }
.op.failed { border-left-color: var(--vscode-errorForeground); }
.op.cancelled { border-left-color: var(--vscode-descriptionForeground); }
.head { display: flex; align-items: center; gap: 6px; cursor: pointer; user-select: none; min-height: 20px; }
.tw { width: 10px; display: inline-block; color: var(--vscode-descriptionForeground); transition: transform .1s; }
.op.open .tw { transform: rotate(90deg); }
.sicon { width: 14px; text-align: center; flex: none; }
.done .sicon { color: var(--vscode-testing-iconPassed, #73c991); }
.failed .sicon { color: var(--vscode-errorForeground); }
.cancelled .sicon { color: var(--vscode-descriptionForeground); }
.spin { display: inline-block; width: 9px; height: 9px; border: 2px solid var(--vscode-progressBar-background); border-right-color: transparent; border-radius: 50%; animation: spin .8s linear infinite; vertical-align: -1px; }
@keyframes spin { to { transform: rotate(360deg); } }
.title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.stats { margin-left: auto; color: var(--vscode-descriptionForeground); white-space: nowrap; font-variant-numeric: tabular-nums; }
.cancel { padding: 0 6px; line-height: 18px; }
.bar { height: 3px; margin: 4px 0 2px 16px; background: var(--vscode-editorWidget-border, rgba(128,128,128,.25)); overflow: hidden; border-radius: 2px; }
.fill { height: 100%; width: 0; background: var(--vscode-progressBar-background); transition: width .15s linear; }
.done .fill { background: var(--vscode-testing-iconPassed, #73c991); }
.failed .fill { background: var(--vscode-errorForeground); }
.cancelled .fill { background: var(--vscode-descriptionForeground); }
.bar.indet .fill { width: 30% !important; animation: indet 1.2s ease-in-out infinite; }
@keyframes indet { from { margin-left: -30%; } to { margin-left: 100%; } }
.sub { margin-left: 16px; color: var(--vscode-descriptionForeground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sub:empty { display: none; }
.lines { display: none; margin: 4px 0 0 16px; max-height: 40vh; overflow-y: auto; }
.op.open .lines { display: block; }
.lines div { white-space: pre-wrap; word-break: break-all; }
.lines:empty::before { content: 'No details.'; color: var(--vscode-descriptionForeground); }
`;
    const body = `<div id="empty" class="muted">No operations. Uploads, downloads and deletions will appear here with their progress.</div>
<div id="list">
<div id="recent"></div>
<div id="olderG" class="group hidden"><div class="ghead"><span class="tw">▸</span><span class="gtitle">Completed transfers</span><span class="gcount"></span></div><div id="older" class="gbody"></div></div>
<div id="logG" class="group hidden"><div class="ghead"><span class="tw">▸</span><span class="gtitle">Log</span><span class="gcount"></span></div><div id="logs" class="gbody"></div></div>
</div>`;
    const script = `
const MAX_LINES = ${MAX_LINES};
const recent = document.getElementById('recent');
const older = document.getElementById('older');
const logs = document.getElementById('logs');
const olderG = document.getElementById('olderG');
const logG = document.getElementById('logG');
const empty = document.getElementById('empty');
const logLevels = new Map();
for (const g of [olderG, logG]) g.querySelector('.ghead').addEventListener('click', () => g.classList.toggle('open'));
const els = new Map();
const data = new Map();
const open = new Set();
const closed = new Set();

function size(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}
function dur(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return s + ' s';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ':' + String(s % 60).padStart(2, '0');
  return Math.floor(m / 60) + ':' + String(m % 60).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}
function hhmmss(t) {
  const d = new Date(t);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((x) => String(x).padStart(2, '0')).join(':');
}
function lineEl(l) {
  const div = document.createElement('div');
  if (l.level !== 'info') div.className = l.level;
  const time = document.createElement('span');
  time.className = 'time';
  time.textContent = hhmmss(l.t);
  div.append(time, l.msg);
  return div;
}
// Inserts node into parent keeping the newest entries (higher id) first.
function insertSorted(parent, node, id) {
  for (const c of parent.children) {
    if (c !== node && Number(c.dataset.id) < id) { parent.insertBefore(node, c); return; }
  }
  parent.appendChild(node);
}
// Running operations stay on top, and so do finished ones until a new operation starts:
// then they go into the collapsed "Completed transfers" group.
function placeAll() {
  let lastStart = 0;
  for (const op of data.values()) if (op.t0 > lastStart) lastStart = op.t0;
  for (const [id, op] of data) {
    const onTop = op.status === 'running' || (op.t1 || 0) >= lastStart;
    const target = onTop ? recent : older;
    const v = els.get(id);
    if (v && v.root.parentNode !== target) insertSorted(target, v.root, id);
  }
  refreshGroups();
}
function refreshGroups() {
  const n = older.childElementCount;
  olderG.classList.toggle('hidden', n === 0);
  let failed = 0, cancelled = 0;
  for (const op of data.values()) { if (op.status === 'failed') failed++; else if (op.status === 'cancelled') cancelled++; }
  const oc = olderG.querySelector('.gcount');
  const oparts = [String(n)];
  if (failed) oparts.push(failed + ' failed');
  if (cancelled) oparts.push(cancelled + ' cancelled');
  oc.textContent = oparts.join(' · ');
  oc.className = 'gcount' + (failed ? ' error' : '');
  let warns = 0, errors = 0;
  for (const l of logLevels.values()) { if (l === 'warn') warns++; else if (l === 'error') errors++; }
  logG.classList.toggle('hidden', logLevels.size === 0);
  const c = logG.querySelector('.gcount');
  const parts = [String(logLevels.size)];
  if (errors) parts.push(errors + (errors === 1 ? ' error' : ' errors'));
  if (warns) parts.push(warns + (warns === 1 ? ' warning' : ' warnings'));
  c.textContent = parts.join(' · ');
  c.className = 'gcount' + (errors ? ' error' : warns ? ' warn' : '');
  empty.style.display = els.size ? 'none' : '';
}
function el(tag, cls, parent) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (parent) parent.appendChild(e);
  return e;
}

function upsert(en, reset) {
  if (en.kind === 'log') {
    if (els.has(en.id)) return;
    const d = lineEl(en);
    d.classList.add('log');
    d.dataset.id = String(en.id);
    insertSorted(logs, d, en.id);
    els.set(en.id, { root: d });
    logLevels.set(en.id, en.level);
    return;
  }
  const prev = data.get(en.id);
  let lines, added;
  if (reset || !prev) {
    lines = (en.lines || []).concat(en.append || []);
    added = lines;
  } else {
    lines = prev.lines.concat(en.append || []);
    added = en.append || [];
  }
  const dropped = Math.max(0, lines.length - MAX_LINES);
  if (dropped) lines = lines.slice(dropped);
  const op = Object.assign({}, en, { lines });
  delete op.append;
  data.set(en.id, op);
  let v = els.get(en.id);
  if (!v) {
    const root = el('div', 'op');
    const head = el('div', 'head', root);
    v = { root };
    v.tw = el('span', 'tw', head); v.tw.textContent = '▸';
    v.icon = el('span', 'sicon', head);
    v.title = el('span', 'title', head);
    v.stats = el('span', 'stats', head);
    v.cancel = el('button', 'icon cancel', head); v.cancel.textContent = '✕'; v.cancel.title = 'Cancel';
    v.cancel.addEventListener('click', (ev) => { ev.stopPropagation(); vscode.postMessage({ type: 'cancel', id: en.id }); });
    head.addEventListener('click', () => {
      const isOpen = root.classList.toggle('open');
      if (isOpen) { open.add(en.id); closed.delete(en.id); } else { open.delete(en.id); closed.add(en.id); }
    });
    v.bar = el('div', 'bar', root);
    v.fill = el('div', 'fill', v.bar);
    v.sub = el('div', 'sub', root);
    v.lines = el('div', 'lines', root);
    root.dataset.id = String(en.id);
    insertSorted(recent, root, en.id);
    els.set(en.id, v);
  }
  if (reset || !prev) {
    v.lines.textContent = '';
    for (const l of lines) v.lines.appendChild(lineEl(l));
  } else {
    const stick = v.lines.scrollHeight - v.lines.scrollTop - v.lines.clientHeight < 20;
    for (const l of added) v.lines.appendChild(lineEl(l));
    while (v.lines.childElementCount > MAX_LINES) v.lines.firstChild.remove();
    if (stick) v.lines.scrollTop = v.lines.scrollHeight;
  }
  // Errors open the details, unless the user has closed them.
  if (op.filesFailed > 0 || op.status === 'failed') { if (!closed.has(en.id)) open.add(en.id); }
  v.root.classList.toggle('open', open.has(en.id));
  render(op, v);
}

function render(op, v) {
  v.root.classList.remove('running', 'done', 'failed', 'cancelled');
  v.root.classList.add(op.status);
  v.icon.innerHTML = '';
  if (op.status === 'running') el('span', 'spin', v.icon);
  else v.icon.textContent = op.status === 'done' ? '✓' : op.status === 'failed' ? '✗' : '⊘';
  v.title.textContent = op.title;
  v.title.title = op.title + (op.server ? ' — ' + op.server : '');
  v.cancel.style.display = op.status === 'running' && op.cancellable ? '' : 'none';

  const running = op.status === 'running';
  let frac = null;
  if (!running) frac = 1;
  else if (op.bytesTotal > 0) frac = op.bytesDone / op.bytesTotal;
  else if (op.filesTotal > 0) frac = (op.filesDone + op.filesFailed) / op.filesTotal;
  v.bar.classList.toggle('indet', frac === null);
  if (frac !== null) v.fill.style.width = (Math.max(0, Math.min(1, frac)) * 100).toFixed(1) + '%';

  const elapsed = (op.t1 || Date.now()) - op.t0;
  const parts = [];
  if (op.filesTotal > 1 || (!running && op.filesTotal > 0)) parts.push((op.filesDone + op.filesFailed) + '/' + op.filesTotal + (op.filesTotal === 1 ? ' file' : ' files'));
  if (op.bytesTotal > 0) parts.push(running ? size(op.bytesDone) + ' / ' + size(op.bytesTotal) : size(op.bytesDone));
  if (op.bytesDone > 0 && elapsed > 500) parts.push(size(Math.round(op.bytesDone * 1000 / elapsed)) + '/s');
  if (op.filesFailed) parts.push(op.filesFailed + (op.filesFailed === 1 ? ' error' : ' errors'));
  parts.push(dur(elapsed));
  v.stats.textContent = parts.join(' · ');

  let sub = '';
  if (running) {
    if (op.phase) sub = op.phase;
    else if (op.current) {
      sub = op.current.name;
      if (op.current.size > 0) sub += ' — ' + Math.floor(op.current.bytes * 100 / op.current.size) + '% of ' + size(op.current.size);
    }
  } else sub = op.summary || '';
  if (op.server) sub = sub ? op.server + ' · ' + sub : op.server;
  v.sub.textContent = sub;
}

function remove(id) {
  const v = els.get(id);
  if (v) v.root.remove();
  els.delete(id);
  data.delete(id);
  logLevels.delete(id);
  open.delete(id);
  closed.delete(id);
}

window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.type === 'reset') {
    recent.textContent = '';
    older.textContent = '';
    logs.textContent = '';
    els.clear();
    data.clear();
    logLevels.clear();
    for (const en of m.entries) upsert(en, true);
  } else if (m.type === 'update') {
    for (const id of m.removed || []) remove(id);
    for (const en of m.entries) upsert(en, false);
  }
  placeAll();
});

// Updates elapsed time and speed of running operations.
setInterval(() => {
  for (const [id, op] of data) if (op.status === 'running') render(op, els.get(id));
  placeAll();
}, 1000);

vscode.postMessage({ type: 'ready' });
`;
    return page(webview, 'File Transfer', css, body, script);
  }
}
