import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import { ConfigManager, DeploymentConfig, ServerConfig, newServer, DEFAULT_EXCLUDES } from './config';
import { ConnectionManager } from './connections';
import { errorMessage } from './log';
import { pickRemoteFolder } from './remotePicker';
import { page } from './webviewUtil';
import { OPTION_KEYS } from './optionsPanel';

interface SecretEdits {
  [serverId: string]: { password?: string | null; passphrase?: string | null };
}

type Msg =
  | { type: 'ready' }
  | { type: 'save'; config: DeploymentConfig; secrets: SecretEdits; close?: boolean }
  | { type: 'test'; server: ServerConfig; password?: string; passphrase?: string }
  | { type: 'browseLocal'; requestId: number; multiple?: boolean }
  | { type: 'browseKey'; requestId: number }
  | { type: 'browseRemote'; requestId: number; server: ServerConfig; password?: string; passphrase?: string; start: string }
  | { type: 'detectRoot'; requestId: number; server: ServerConfig; password?: string; passphrase?: string }
  | { type: 'openJson' };

/** "Deployment Configuration" panel: servers, connection, mappings and excluded paths. */
export class SettingsPanel {
  private static current?: SettingsPanel;
  private readonly panel: vscode.WebviewPanel;
  private selectId?: string;

  static show(config: ConfigManager, connections: ConnectionManager, opts: { selectId?: string; addNew?: boolean } = {}): void {
    if (!config.workspaceRoot) {
      void vscode.window.showWarningMessage('Open a folder to configure deployment.');
      return;
    }
    if (SettingsPanel.current) {
      SettingsPanel.current.panel.reveal();
      void SettingsPanel.current.sendInit(opts.selectId, opts.addNew);
      return;
    }
    SettingsPanel.current = new SettingsPanel(config, connections, opts);
  }

  private constructor(
    private readonly config: ConfigManager,
    private readonly connections: ConnectionManager,
    private readonly opts: { selectId?: string; addNew?: boolean },
  ) {
    this.selectId = opts.selectId;
    this.panel = vscode.window.createWebviewPanel('boringFtp.settings', 'Deployment', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });
    this.panel.iconPath = new vscode.ThemeIcon('server-environment');
    this.panel.webview.html = this.html();
    this.panel.webview.onDidReceiveMessage((m: Msg) => void this.onMessage(m));
    this.panel.onDidDispose(() => (SettingsPanel.current = undefined));
  }

  private async sendInit(selectId?: string, addNew?: boolean): Promise<void> {
    const cfg = this.config.current;
    const stored: Record<string, { password: boolean; passphrase: boolean }> = {};
    for (const s of cfg.servers) {
      stored[s.id] = {
        password: await this.config.hasStoredSecret(s, 'password'),
        passphrase: await this.config.hasStoredSecret(s, 'passphrase'),
      };
    }
    void this.panel.webview.postMessage({
      type: 'init',
      config: cfg,
      stored,
      selectId,
      newServer: addNew ? newServer(`Server ${cfg.servers.length + 1}`) : undefined,
      defaultExcludes: DEFAULT_EXCLUDES,
    });
  }

  private async onMessage(m: Msg): Promise<void> {
    switch (m.type) {
      case 'ready':
        await this.sendInit(this.selectId, this.opts.addNew);
        break;
      case 'save':
        try {
          const byId = new Map(m.config.servers.map((s) => [s.id, s]));
          // Plain-text passwords found in the JSON are moved to the Secret Storage.
          for (const s of m.config.servers) {
            if (s.password && m.secrets[s.id]?.password === undefined && !(await this.config.hasStoredSecret(s, 'password'))) {
              await this.config.setSecret(s, 'password', s.password);
            }
            delete s.password;
          }
          for (const [id, edits] of Object.entries(m.secrets)) {
            const server = byId.get(id);
            if (!server) continue;
            if (edits.password !== undefined) await this.config.setSecret(server, 'password', edits.password ?? undefined);
            if (edits.passphrase !== undefined) await this.config.setSecret(server, 'passphrase', edits.passphrase ?? undefined);
          }
          // Delete the secrets of removed servers.
          for (const s of this.config.servers) {
            if (!byId.has(s.id)) {
              await this.config.deleteSecret(s, 'password');
              await this.config.deleteSecret(s, 'passphrase');
            }
          }
          // Global options are edited in the "Deployment Options" window: here the current ones are kept.
          const live = this.config.current as unknown as Record<string, unknown>;
          for (const k of OPTION_KEYS) (m.config as unknown as Record<string, unknown>)[k] = live[k];
          await this.config.save(m.config);
          vscode.window.setStatusBarMessage('$(check) Deployment configuration saved', 3000);
          if (m.close) this.panel.dispose();
          else await this.sendInit();
        } catch (err) {
          void vscode.window.showErrorMessage(`Save failed: ${errorMessage(err)}`);
        }
        break;
      case 'test':
        await this.test(m.server, m.password ?? m.passphrase);
        break;
      case 'browseLocal': {
        const root = this.config.workspaceRoot!;
        const picked = await vscode.window.showOpenDialog({
          defaultUri: root,
          canSelectFiles: !!m.multiple,
          canSelectFolders: true,
          canSelectMany: !!m.multiple,
          openLabel: 'Select',
        });
        const rels = (picked ?? [])
          .map((u) => path.relative(root.fsPath, u.fsPath))
          .filter((r) => !r.startsWith('..') && !path.isAbsolute(r))
          .map((r) => r.split(path.sep).join('/'));
        if (picked?.length && !rels.length) void vscode.window.showWarningMessage('The path must be inside the workspace.');
        void this.panel.webview.postMessage({ type: 'browseResult', requestId: m.requestId, value: rels });
        break;
      }
      case 'detectRoot': {
        let value: string | undefined;
        let client;
        try {
          client = await this.connections.createClient(m.server, m.password ?? m.passphrase);
          await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Connecting to ${m.server.host}...` }, () => client!.connect());
          value = await client.homeDir();
        } catch (err) {
          void vscode.window.showErrorMessage(`Root path detection failed: ${errorMessage(err)}`);
        } finally {
          await client?.close().catch(() => undefined);
        }
        void this.panel.webview.postMessage({ type: 'browseResult', requestId: m.requestId, value });
        break;
      }
      case 'browseKey': {
        const picked = await vscode.window.showOpenDialog({
          defaultUri: vscode.Uri.file(path.join(os.homedir(), '.ssh')),
          canSelectFiles: true,
          openLabel: 'Use Key',
        });
        void this.panel.webview.postMessage({ type: 'browseResult', requestId: m.requestId, value: picked?.[0]?.fsPath });
        break;
      }
      case 'browseRemote': {
        let value: string | undefined;
        let client;
        try {
          client = await this.connections.createClient(m.server, m.password ?? m.passphrase);
          await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Connecting to ${m.server.host}...` }, () => client!.connect());
          value = await pickRemoteFolder((d) => client!.list(d), m.start || '/', m.server.name);
        } catch (err) {
          void vscode.window.showErrorMessage(`Connection failed: ${errorMessage(err)}`);
        } finally {
          await client?.close().catch(() => undefined);
        }
        void this.panel.webview.postMessage({ type: 'browseResult', requestId: m.requestId, value });
        break;
      }
      case 'openJson': {
        const uri = this.config.configUri;
        if (uri) {
          if (!this.config.servers.length) await this.config.save(this.config.current);
          await vscode.window.showTextDocument(uri);
        }
        break;
      }
    }
  }

  private async test(server: ServerConfig, secret?: string): Promise<void> {
    const post = (ok: boolean, text: string) => void this.panel.webview.postMessage({ type: 'testResult', ok, text });
    let client;
    try {
      client = await this.connections.createClient(server, secret || undefined);
      const t0 = Date.now();
      await client.connect();
      const root = server.rootPath || '/';
      const st = await client.stat(root);
      if (!st) {
        post(false, `Connected (${Date.now() - t0} ms), but the root path "${root}" does not exist.`);
      } else {
        const entries = await client.list(root);
        post(true, `Connected in ${Date.now() - t0} ms — ${entries.length} items in ${root}.`);
      }
    } catch (err) {
      post(false, errorMessage(err));
    } finally {
      await client?.close().catch(() => undefined);
    }
  }

  private html(): string {
    const css = `
body { display: flex; height: 100vh; overflow: hidden; }
#side { width: 240px; min-width: 200px; border-right: 1px solid var(--vscode-panel-border); display: flex; flex-direction: column; }
#side .tools { display: flex; gap: 2px; padding: 6px; border-bottom: 1px solid var(--vscode-panel-border); }
#list { flex: 1; overflow: auto; padding: 4px 0; }
.srv { padding: 5px 10px; cursor: pointer; display: flex; flex-direction: column; border-left: 2px solid transparent; }
.srv:hover { background: var(--vscode-list-hoverBackground); }
.srv.sel { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); border-left-color: var(--vscode-focusBorder); }
.srv .n { font-weight: 600; }
.srv .d { font-size: .9em; opacity: .8; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.srv .star { color: var(--vscode-charts-yellow); }
#main { flex: 1; display: flex; flex-direction: column; min-width: 0; }
#content { flex: 1; overflow: auto; padding: 12px 20px; }
.tabs { display: flex; gap: 0; border-bottom: 1px solid var(--vscode-panel-border); padding: 0 12px; }
.tab { padding: 8px 14px; cursor: pointer; border-bottom: 2px solid transparent; color: var(--vscode-descriptionForeground); background: none; border-radius: 0; }
.tab:hover { color: var(--vscode-foreground); background: none; }
.tab.active { color: var(--vscode-foreground); border-bottom-color: var(--vscode-focusBorder); }
.grid { display: grid; grid-template-columns: 170px minmax(200px, 520px); gap: 8px 12px; align-items: center; }
.grid label.l { text-align: right; color: var(--vscode-descriptionForeground); }
.row { display: flex; gap: 6px; align-items: center; }
.row input:not([type=checkbox]), .row select { flex: 1; min-width: 0; }
.grid > input, .grid > select { width: 100%; }
h3 { font-size: 1em; margin: 18px 0 8px; font-weight: 600; }
h3.first { margin-top: 0; }
.hint { font-size: .9em; color: var(--vscode-descriptionForeground); }
footer { display: flex; gap: 8px; justify-content: flex-end; padding: 10px 16px; border-top: 1px solid var(--vscode-panel-border); align-items: center; }
footer .spacer { flex: 1; }
table.map { border-collapse: collapse; width: 100%; max-width: 900px; }
table.map th { text-align: left; font-weight: 600; color: var(--vscode-descriptionForeground); padding: 4px; }
table.map td { padding: 3px 4px; }
table.map input { width: 100%; }
textarea { width: 100%; max-width: 700px; min-height: 140px; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); padding: 6px; box-sizing: border-box; }
#testResult { margin-left: 8px; }
#testResult.ok { color: var(--vscode-testing-iconPassed, var(--vscode-charts-green)); }
#testResult.err { color: var(--vscode-errorForeground); }
.empty { padding: 40px; color: var(--vscode-descriptionForeground); }
.dirty { color: var(--vscode-editorWarning-foreground); }
[hidden] { display: none !important; }
`;
    const body = `
<div id="side">
  <div class="tools">
    <button class="icon" id="add" title="Add server">＋</button>
    <button class="icon" id="remove" title="Remove server">－</button>
    <button class="icon" id="copy" title="Duplicate server">⧉</button>
    <button class="icon" id="makeDefault" title="Use as default server">★</button>
  </div>
  <div id="list"></div>
</div>
<div id="main">
  <div class="tabs" id="tabs">
    <button class="tab active" data-tab="connection">Connection</button>
    <button class="tab" data-tab="mappings">Mappings</button>
    <button class="tab" data-tab="excluded">Excluded Paths</button>
    <button class="tab" data-tab="advanced">Advanced</button>
  </div>
  <div id="content">
    <div class="empty" id="noServer" hidden>No server configured. Press ＋ to add one.</div>

    <section data-panel="connection">
      <div class="grid">
        <label class="l" for="name">Name</label><input id="name" data-k="name" />
        <label class="l" for="type">Type</label>
        <select id="type" data-k="type"><option value="sftp">SFTP</option><option value="ftp">FTP</option><option value="ftps">FTPS (FTP over TLS)</option></select>
        <label class="l ftps" for="ftpsMode">FTPS mode</label>
        <select class="ftps" id="ftpsMode" data-k="ftpsMode"><option value="explicit">Explicit (AUTH TLS)</option><option value="implicit">Implicit</option></select>
        <label class="l" for="host">Host</label>
        <div class="row"><input id="host" data-k="host" placeholder="ftp.example.com" /><label class="muted">Port</label><input id="port" data-k="port" type="number" style="max-width:90px; flex:none" /></div>
        <label class="l" for="username">User</label><input id="username" data-k="username" autocomplete="off" />
        <label class="l sftp" for="authMethod">Authentication</label>
        <select class="sftp" id="authMethod" data-k="authMethod"><option value="password">Password</option><option value="privateKey">Key pair (OpenSSH / PuTTY)</option><option value="agent">SSH agent</option></select>
        <label class="l pw" for="password">Password</label>
        <div class="row pw"><input id="password" type="password" autocomplete="new-password" /><button class="secondary" id="forgetPw" title="Delete the saved password">Forget</button></div>
        <label class="l key" for="privateKeyPath">Private key</label>
        <div class="row key"><input id="privateKeyPath" data-k="privateKeyPath" placeholder="~/.ssh/id_ed25519" /><button class="secondary" id="browseKey">…</button></div>
        <label class="l key" for="passphrase">Passphrase</label>
        <div class="row key"><input id="passphrase" type="password" autocomplete="new-password" /><button class="secondary" id="forgetPp">Forget</button></div>
        <label class="l" for="rootPath">Root path</label>
        <div class="row"><input id="rootPath" data-k="rootPath" placeholder="/var/www" /><button class="secondary" id="detectRoot" title="Use the user's home folder on the server">Detect</button><button class="secondary" id="browseRoot" title="Browse the server">…</button></div>
        <label class="l" for="webUrl">Web server URL</label><input id="webUrl" data-k="webUrl" placeholder="https://example.com" />
        <span></span>
        <div class="row" style="justify-content:flex-start"><button class="secondary" id="test">Test Connection</button><span id="testResult"></span></div>
        <span></span>
        <div class="hint">Passwords and passphrases are saved in the VS Code Secret Storage, never in the configuration file.</div>
      </div>
    </section>

    <section data-panel="mappings" hidden>
      <p class="hint">Map project folders to paths on the server. The deployment path is relative to the root path (<code id="rootHint"></code>).</p>
      <table class="map">
        <thead><tr><th style="width:45%">Local path (relative to the project)</th><th></th><th style="width:45%">Deployment path</th><th></th></tr></thead>
        <tbody id="mappings"></tbody>
      </table>
      <div style="margin-top:8px"><button class="secondary" id="addMapping">＋ Add Mapping</button></div>
    </section>

    <section data-panel="excluded" hidden>
      <h3>Excluded local paths</h3>
      <p class="hint">One per line, relative to the project. Globs are allowed (<code>**/*.log</code>); a name without "/" excludes that name at any depth.</p>
      <textarea id="excludedLocal" spellcheck="false"></textarea>
      <div class="row" style="margin-top:6px"><button class="secondary" id="addExcludedLocal">Add Path…</button><button class="secondary" id="defaultsExcluded">Add Defaults</button></div>
      <h3>Excluded remote paths</h3>
      <p class="hint">One per line: absolute (<code>/var/www/cache</code>) or relative to the root path (<code>uploads</code>).</p>
      <textarea id="excludedRemote" spellcheck="false"></textarea>
    </section>

    <section data-panel="advanced" hidden>
      <div class="grid">
        <label class="l" for="timeout">Timeout (ms)</label><input id="timeout" data-k="timeout" type="number" placeholder="30000" />
        <label class="l"></label><label><input type="checkbox" data-k="preserveTimestamps" /> Preserve file modification dates</label>
        <label class="l ftps"></label><label class="ftps"><input type="checkbox" data-k="ignoreCertificateErrors" /> Accept invalid / self-signed TLS certificates</label>
        <label class="l" for="filePermissions">Uploaded file permissions</label><input id="filePermissions" data-k="filePermissions" placeholder="e.g. 644 (empty = server default)" />
        <label class="l" for="folderPermissions">Created folder permissions</label><input id="folderPermissions" data-k="folderPermissions" placeholder="e.g. 755" />
        <label class="l" for="parallelTransfers">Parallel transfers</label><input id="parallelTransfers" data-k="parallelTransfers" type="number" min="1" max="10" placeholder="4" />
        <span></span><div class="hint">Simultaneous connections used to transfer several files (1 = one file at a time). Lower it if the server limits connections.</div>
      </div>
    </section>

  </div>
  <footer>
    <button class="secondary" id="openJson">Open JSON</button>
    <span class="spacer"></span>
    <span id="dirty" class="dirty" hidden>Unsaved changes</span>
    <button class="secondary" id="apply">Apply</button>
    <button id="ok">OK</button>
  </footer>
</div>`;
    const script = `
let cfg = { servers: [] }, stored = {}, sel = -1, tab = 'connection', secrets = {}, defaultExcludes = [], reqId = 0;
const pending = {};
const $ = (id) => document.getElementById(id);
const cur = () => cfg.servers[sel];
function dirty(v = true) { $('dirty').hidden = !v; }
function request(msg) { return new Promise((res) => { const id = ++reqId; pending[id] = res; vscode.postMessage({ ...msg, requestId: id }); }); }
function defaultPort(s) { return s.type === 'sftp' ? 22 : (s.type === 'ftps' && s.ftpsMode === 'implicit' ? 990 : 21); }
function secretFor(s) { const e = secrets[s.id] || {}; return s.authMethod === 'privateKey' && s.type === 'sftp' ? e.passphrase : e.password; }

function renderList() {
  const list = $('list'); list.textContent = '';
  cfg.servers.forEach((s, i) => {
    const d = document.createElement('div'); d.className = 'srv' + (i === sel ? ' sel' : '');
    const n = document.createElement('span'); n.className = 'n'; n.textContent = s.name || '(unnamed)';
    if (cfg.defaultServer === s.id) { const st = document.createElement('span'); st.className = 'star'; st.textContent = ' ★'; n.appendChild(st); }
    const ds = document.createElement('span'); ds.className = 'd'; ds.textContent = s.type.toUpperCase() + ' ' + (s.host || '');
    d.append(n, ds); d.onclick = () => { sel = i; render(); };
    list.appendChild(d);
  });
}
function show(cls, v) { document.querySelectorAll('.' + cls).forEach((e) => e.hidden = !v); }
function renderServer() {
  const s = cur();
  const has = !!s;
  $('noServer').hidden = has;
  document.querySelectorAll('section').forEach((sec) => sec.hidden = sec.dataset.panel !== tab || !has);
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
  ['remove', 'copy', 'makeDefault'].forEach((id) => $(id).disabled = !has);
  if (!has) return;
  document.querySelectorAll('[data-k]').forEach((el) => {
    const v = s[el.dataset.k];
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v ?? '';
  });
  if (!s.ftpsMode) $('ftpsMode').value = 'explicit';
  if (!s.authMethod) $('authMethod').value = 'password';
  $('port').placeholder = String(defaultPort(s));
  const sftp = s.type === 'sftp', am = s.authMethod || 'password';
  show('ftps', s.type === 'ftps'); show('sftp', sftp);
  show('pw', !sftp || am === 'password'); show('key', sftp && am === 'privateKey');
  const st = stored[s.id] || {}, e = secrets[s.id] || {};
  $('password').value = typeof e.password === 'string' ? e.password : '';
  $('password').placeholder = e.password === null ? '(will be deleted)' : st.password ? '•••••••• (saved)' : 'not saved: asked when connecting';
  $('passphrase').value = typeof e.passphrase === 'string' ? e.passphrase : '';
  $('passphrase').placeholder = e.passphrase === null ? '(will be deleted)' : st.passphrase ? '•••••••• (saved)' : 'none / asked if needed';
  $('forgetPw').disabled = !st.password; $('forgetPp').disabled = !st.passphrase;
  $('rootHint').textContent = s.rootPath || '/';
  $('excludedLocal').value = (s.excludedLocalPaths || []).join('\\n');
  $('excludedRemote').value = (s.excludedRemotePaths || []).join('\\n');
  renderMappings();
}
function renderMappings() {
  const s = cur(), tb = $('mappings'); tb.textContent = '';
  s.mappings.forEach((m, i) => {
    const tr = document.createElement('tr');
    const mk = (key, ph) => { const td = document.createElement('td'); const inp = document.createElement('input'); inp.value = m[key] || ''; inp.placeholder = ph; inp.oninput = () => { m[key] = inp.value; dirty(); }; td.appendChild(inp); return td; };
    const l = mk('localPath', '(project root)');
    const b1 = document.createElement('td'); const bl = document.createElement('button'); bl.className = 'secondary'; bl.textContent = '…'; bl.title = 'Choose local folder';
    bl.onclick = async () => { const r = await request({ type: 'browseLocal' }); if (r && r.length) { m.localPath = r[0]; dirty(); renderMappings(); } }; b1.appendChild(bl);
    const r = mk('deploymentPath', '/');
    const b2 = document.createElement('td'); b2.style.whiteSpace = 'nowrap';
    const br = document.createElement('button'); br.className = 'secondary'; br.textContent = '…'; br.title = 'Browse the server';
    br.onclick = async () => { const root = s.rootPath || '/'; const start = (root + '/' + (m.deploymentPath || '')).replace(/\\/+/g, '/');
      const v = await request({ type: 'browseRemote', server: s, password: secretFor(s), start });
      if (v) { let rel = v.startsWith(root) ? v.slice(root.length) : v; if (!rel.startsWith('/')) rel = '/' + rel; m.deploymentPath = rel; dirty(); renderMappings(); } };
    const del = document.createElement('button'); del.className = 'icon'; del.textContent = '✕'; del.title = 'Remove';
    del.onclick = () => { s.mappings.splice(i, 1); dirty(); renderMappings(); };
    b2.append(br, del);
    tr.append(l, b1, r, b2); tb.appendChild(tr);
  });
}
function render() { renderList(); renderServer(); }

document.querySelectorAll('[data-k]').forEach((el) => {
  const h = () => {
    const s = cur(); if (!s) return; const k = el.dataset.k;
    if (el.type === 'checkbox') s[k] = el.checked;
    else if (el.type === 'number') { if (el.value === '') delete s[k]; else s[k] = Number(el.value); }
    else { if (el.value === '' && ['webUrl','privateKeyPath','filePermissions','folderPermissions'].includes(k)) delete s[k]; else s[k] = el.value; }
    if (k === 'type' || k === 'ftpsMode') { delete s.port; }
    dirty();
    if (['type', 'authMethod', 'ftpsMode', 'name', 'host'].includes(k)) render();
  };
  el.addEventListener(el.tagName === 'SELECT' || el.type === 'checkbox' ? 'change' : 'input', h);
});
$('password').oninput = () => { const s = cur(); secrets[s.id] = { ...(secrets[s.id] || {}), password: $('password').value || undefined }; dirty(); };
$('passphrase').oninput = () => { const s = cur(); secrets[s.id] = { ...(secrets[s.id] || {}), passphrase: $('passphrase').value || undefined }; dirty(); };
$('forgetPw').onclick = () => { const s = cur(); secrets[s.id] = { ...(secrets[s.id] || {}), password: null }; dirty(); renderServer(); };
$('forgetPp').onclick = () => { const s = cur(); secrets[s.id] = { ...(secrets[s.id] || {}), passphrase: null }; dirty(); renderServer(); };
$('excludedLocal').oninput = () => { cur().excludedLocalPaths = $('excludedLocal').value.split('\\n').map((x) => x.trim()).filter(Boolean); dirty(); };
$('excludedRemote').oninput = () => { cur().excludedRemotePaths = $('excludedRemote').value.split('\\n').map((x) => x.trim()).filter(Boolean); dirty(); };
$('addExcludedLocal').onclick = async () => { const r = await request({ type: 'browseLocal', multiple: true }); if (r && r.length) { const s = cur(); s.excludedLocalPaths = [...new Set([...(s.excludedLocalPaths || []), ...r])]; dirty(); renderServer(); } };
$('defaultsExcluded').onclick = () => { const s = cur(); s.excludedLocalPaths = [...new Set([...(s.excludedLocalPaths || []), ...defaultExcludes])]; dirty(); renderServer(); };
$('addMapping').onclick = () => { cur().mappings.push({ localPath: '', deploymentPath: '/' }); dirty(); renderMappings(); };
$('browseKey').onclick = async () => { const v = await request({ type: 'browseKey' }); if (v) { cur().privateKeyPath = v; dirty(); renderServer(); } };
$('detectRoot').onclick = async () => { const s = cur(); $('detectRoot').disabled = true; const v = await request({ type: 'detectRoot', server: s, password: secretFor(s) }); $('detectRoot').disabled = false; if (v) { s.rootPath = v; dirty(); renderServer(); } };
$('browseRoot').onclick = async () => { const s = cur(); const v = await request({ type: 'browseRemote', server: s, password: secretFor(s), start: s.rootPath || '/' }); if (v) { s.rootPath = v; dirty(); renderServer(); } };
$('test').onclick = () => { const s = cur(); $('testResult').className = ''; $('testResult').textContent = 'Connecting…'; $('test').disabled = true;
  vscode.postMessage({ type: 'test', server: s, password: secretFor(s) }); };
document.querySelectorAll('.tab').forEach((t) => t.onclick = () => { tab = t.dataset.tab; render(); });
function newId() { return 'srv-' + Math.random().toString(36).slice(2, 10); }
$('add').onclick = () => {
  const s = { id: newId(), name: 'Server ' + (cfg.servers.length + 1), type: 'sftp', host: '', username: '', authMethod: 'password', rootPath: '/', mappings: [{ localPath: '', deploymentPath: '/' }], excludedLocalPaths: [...defaultExcludes], excludedRemotePaths: [], preserveTimestamps: true };
  cfg.servers.push(s); sel = cfg.servers.length - 1; if (!cfg.defaultServer) cfg.defaultServer = s.id; tab = 'connection'; dirty(); render(); $('name').focus(); $('name').select();
};
$('remove').onclick = () => { const s = cur(); if (!s) return; cfg.servers.splice(sel, 1); if (cfg.defaultServer === s.id) cfg.defaultServer = cfg.servers[0] && cfg.servers[0].id; sel = Math.min(sel, cfg.servers.length - 1); dirty(); render(); };
$('copy').onclick = () => { const s = JSON.parse(JSON.stringify(cur())); s.id = newId(); s.name += ' (copy)'; cfg.servers.splice(sel + 1, 0, s); sel++; dirty(); render(); };
$('makeDefault').onclick = () => { cfg.defaultServer = cur().id; dirty(); render(); };
function save(close) { vscode.postMessage({ type: 'save', config: cfg, secrets, close }); secrets = {}; dirty(false); }
$('apply').onclick = () => save(false);
$('ok').onclick = () => save(true);
$('openJson').onclick = () => vscode.postMessage({ type: 'openJson' });

window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.type === 'init') {
    const prevId = cur() && cur().id;
    cfg = m.config; stored = m.stored; defaultExcludes = m.defaultExcludes;
    if (m.newServer) { cfg.servers.push(m.newServer); if (!cfg.defaultServer) cfg.defaultServer = m.newServer.id; dirty(); }
    const want = m.newServer ? m.newServer.id : (m.selectId || prevId);
    sel = Math.max(0, cfg.servers.findIndex((s) => s.id === want));
    if (!cfg.servers.length) sel = -1;
    render();
    if (m.newServer) { $('name').focus(); $('name').select(); }
  } else if (m.type === 'testResult') {
    $('test').disabled = false; $('testResult').className = m.ok ? 'ok' : 'err'; $('testResult').textContent = (m.ok ? '✔ ' : '✘ ') + m.text;
  } else if (m.type === 'browseResult') {
    const r = pending[m.requestId]; delete pending[m.requestId]; if (r) r(m.value);
  }
});
vscode.postMessage({ type: 'ready' });
`;
    return page(this.panel.webview, 'Deployment', css, body, script);
  }
}
