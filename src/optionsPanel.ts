import * as vscode from 'vscode';
import { AutoUploadMode, ConfigManager } from './config';
import { errorMessage } from './log';
import { page } from './webviewUtil';

/** Global deployment options (they apply to the whole project). */
export interface DeploymentOptions {
  uploadOnSave: AutoUploadMode;
  uploadExternalChanges: boolean;
  warnOnRemoteChange: boolean;
  deleteRemoteOnLocalDelete: boolean;
  renameRemoteOnLocalRename: boolean;
  confirmDownloadOverwrite: boolean;
}

export const OPTION_KEYS: (keyof DeploymentOptions)[] = [
  'uploadOnSave',
  'uploadExternalChanges',
  'warnOnRemoteChange',
  'deleteRemoteOnLocalDelete',
  'renameRemoteOnLocalRename',
  'confirmDownloadOverwrite',
];

type Msg = { type: 'ready' } | { type: 'save'; options: DeploymentOptions; close?: boolean } | { type: 'cancel' };

/** "Deployment Options" window, separate from the server configuration panel. */
export class OptionsPanel {
  private static current?: OptionsPanel;
  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];

  static show(config: ConfigManager): void {
    if (!config.workspaceRoot) {
      void vscode.window.showWarningMessage('Open a folder to configure deployment.');
      return;
    }
    if (OptionsPanel.current) {
      OptionsPanel.current.panel.reveal();
      return;
    }
    OptionsPanel.current = new OptionsPanel(config);
  }

  private constructor(private readonly config: ConfigManager) {
    this.panel = vscode.window.createWebviewPanel('boringFtp.options', 'Deployment Options', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });
    this.panel.iconPath = new vscode.ThemeIcon('settings');
    this.panel.webview.html = this.html();
    this.disposables.push(
      this.panel.webview.onDidReceiveMessage((m: Msg) => void this.onMessage(m)),
      // If the options change elsewhere ("Automatic Upload" command, JSON edited by hand) the window refreshes.
      this.config.onDidChange(() => this.sendInit(false)),
    );
    this.panel.onDidDispose(() => {
      OptionsPanel.current = undefined;
      this.disposables.forEach((d) => d.dispose());
    });
    // Move the panel to a separate window (VS Code ≥ 1.86); if not available it stays a tab.
    void vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow').then(undefined, () => undefined);
  }

  private sendInit(force: boolean): void {
    const c = this.config.current;
    const options: DeploymentOptions = {
      uploadOnSave: c.uploadOnSave,
      uploadExternalChanges: c.uploadExternalChanges,
      warnOnRemoteChange: c.warnOnRemoteChange,
      deleteRemoteOnLocalDelete: c.deleteRemoteOnLocalDelete,
      renameRemoteOnLocalRename: c.renameRemoteOnLocalRename,
      confirmDownloadOverwrite: c.confirmDownloadOverwrite,
    };
    void this.panel.webview.postMessage({ type: 'init', options, force, defaultServer: this.config.defaultServer?.name });
  }

  private async onMessage(m: Msg): Promise<void> {
    switch (m.type) {
      case 'ready':
        this.sendInit(true);
        break;
      case 'save':
        try {
          await this.config.update((c) => {
            for (const k of OPTION_KEYS) (c as unknown as Record<string, unknown>)[k] = m.options[k];
          });
          vscode.window.setStatusBarMessage('$(check) Deployment options saved', 3000);
          if (m.close) this.panel.dispose();
        } catch (err) {
          void vscode.window.showErrorMessage(`Save failed: ${errorMessage(err)}`);
        }
        break;
      case 'cancel':
        this.panel.dispose();
        break;
    }
  }

  private html(): string {
    const css = `
body { display: flex; flex-direction: column; height: 100vh; overflow: hidden; }
#content { flex: 1; overflow: auto; padding: 16px 20px; }
h3 { font-size: 1.1em; margin: 0 0 4px; font-weight: 600; }
.hint { font-size: .9em; color: var(--vscode-descriptionForeground); }
.grid { display: grid; grid-template-columns: 170px minmax(200px, 520px); gap: 10px 12px; align-items: center; margin-top: 16px; }
.grid label.l { text-align: right; color: var(--vscode-descriptionForeground); }
.grid > select { width: 100%; }
footer { display: flex; gap: 8px; justify-content: flex-end; padding: 10px 16px; border-top: 1px solid var(--vscode-panel-border); align-items: center; }
footer .spacer { flex: 1; }
.dirty { color: var(--vscode-editorWarning-foreground); }
[hidden] { display: none !important; }
`;
    const body = `
<div id="content">
  <h3>Deployment Options</h3>
  <p class="hint">They apply to the whole project, not to a single server.</p>
  <div class="grid">
    <label class="l" for="uploadOnSave">Automatic upload</label>
    <select id="uploadOnSave" data-g="uploadOnSave">
      <option value="never">Never</option>
      <option value="always">Always (on every save)</option>
      <option value="explicit">Only on explicit save (Ctrl+S)</option>
    </select>
    <span></span><div class="hint" id="defHint"></div>
    <label class="l"></label><label><input type="checkbox" data-g="uploadExternalChanges" id="uploadExternalChanges" /> Also upload files changed outside VS Code (git, builds, terminal)</label>
    <span></span><div class="hint">Only with automatic upload "Always". Careful: switching branch uploads every file that changes.</div>
    <label class="l"></label><label><input type="checkbox" data-g="warnOnRemoteChange" /> Warn if someone else changed the remote file</label>
    <label class="l"></label><label><input type="checkbox" data-g="deleteRemoteOnLocalDelete" /> Delete remote files when the local ones are deleted</label>
    <label class="l"></label><label><input type="checkbox" data-g="renameRemoteOnLocalRename" /> Rename/move remote files when the local ones are renamed</label>
    <label class="l"></label><label><input type="checkbox" data-g="confirmDownloadOverwrite" /> Ask before overwriting local files when downloading folders</label>
  </div>
</div>
<footer>
  <span class="spacer"></span>
  <span id="dirty" class="dirty" hidden>Unsaved changes</span>
  <button class="secondary" id="cancel">Cancel</button>
  <button class="secondary" id="apply">Apply</button>
  <button id="ok">OK</button>
</footer>`;
    const script = `
let opts = {}, isDirty = false;
const $ = (id) => document.getElementById(id);
function dirty(v = true) { isDirty = v; $('dirty').hidden = !v; }
function render() {
  document.querySelectorAll('[data-g]').forEach((el) => { const v = opts[el.dataset.g]; if (el.type === 'checkbox') el.checked = !!v; else el.value = v ?? ''; });
  $('uploadExternalChanges').disabled = opts.uploadOnSave !== 'always';
}
document.querySelectorAll('[data-g]').forEach((el) => {
  el.addEventListener('change', () => { opts[el.dataset.g] = el.type === 'checkbox' ? el.checked : el.value; dirty(); render(); });
});
function save(close) { vscode.postMessage({ type: 'save', options: opts, close }); dirty(false); }
$('apply').onclick = () => save(false);
$('ok').onclick = () => save(true);
$('cancel').onclick = () => vscode.postMessage({ type: 'cancel' });
window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.type === 'init') {
    $('defHint').textContent = m.defaultServer ? 'Automatic upload uses the default server (★ ' + m.defaultServer + ').' : 'Automatic upload uses the default server (★): none set.';
    if (m.force || !isDirty) { opts = m.options; dirty(false); render(); }
  }
});
vscode.postMessage({ type: 'ready' });
`;
    return page(this.panel.webview, 'Deployment Options', css, body, script);
  }
}
