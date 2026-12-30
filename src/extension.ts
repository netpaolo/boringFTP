import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import { ConfigManager, ServerConfig, serverLabel, newServer } from './config';
import { ConnectionManager } from './connections';
import { RemoteCache } from './remoteCache';
import { SyncStateStore } from './syncState';
import { TransferService } from './transfer';
import { RemoteFileSystemProvider } from './remoteFs';
import { RemoteTreeProvider, TreeNode, RemoteNode, ServerNode, isDirNode, nodePath } from './remoteTree';
import { SettingsPanel } from './settingsPanel';
import { OptionsPanel } from './optionsPanel';
import { SyncPanel } from './sync';
import { AutoUploader } from './autoUpload';
import { DeploymentStatusBar, ExcludedDecorationProvider } from './statusBar';
import { errorMessage, initLog, log } from './log';
import { remoteUri } from './uris';
import { TransferMonitor } from './transferPanel';

let connectionsRef: ConnectionManager | undefined;
let stateRef: SyncStateStore | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  context.subscriptions.push(initLog());

  const config = new ConfigManager(context);
  const connections = new ConnectionManager(config, context);
  const cache = new RemoteCache(connections);
  const state = new SyncStateStore(context.workspaceState);
  const monitor = new TransferMonitor();
  context.subscriptions.push(monitor);
  const transfer = new TransferService(config, connections, cache, state, monitor);
  connectionsRef = connections;
  stateRef = state;

  RemoteFileSystemProvider.register(context, new RemoteFileSystemProvider(config, connections, cache));

  const tree = new RemoteTreeProvider(config, connections, cache, transfer);
  const treeView = vscode.window.createTreeView('boringFtp.remoteHost', {
    treeDataProvider: tree,
    dragAndDropController: tree,
    canSelectMany: true,
    showCollapseAll: true,
  });
  const auto = new AutoUploader(config, transfer);
  context.subscriptions.push(config, connections, treeView, auto, new DeploymentStatusBar(config, connections), new ExcludedDecorationProvider(config, transfer));

  await config.init();

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  const reg = (id: string, fn: (...args: any[]) => unknown) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args: any[]) => {
        try {
          await fn(...args);
        } catch (err) {
          log.error(`Command ${id} failed`, err);
          void vscode.window.showErrorMessage(errorMessage(err));
        }
      }),
    );

  /** URI to act on: Explorer selection, context menu file or active editor. */
  const targetUris = (uri?: vscode.Uri, uris?: vscode.Uri[]): vscode.Uri[] => {
    const list = uris?.length ? uris : uri ? [uri] : vscode.window.activeTextEditor ? [vscode.window.activeTextEditor.document.uri] : [];
    return list.filter((u) => u instanceof vscode.Uri && u.scheme === 'file');
  };

  const ensureServers = (): boolean => {
    if (config.servers.length) return true;
    void vscode.window.showInformationMessage('No deployment server configured.', 'Add Server').then((c) => {
      if (c) SettingsPanel.show(config, connections, { addNew: true });
    });
    return false;
  };

  const pickServer = async (title: string): Promise<ServerConfig | undefined> => {
    if (!ensureServers()) return undefined;
    const def = config.defaultServer;
    const items = config.servers.map((s) => ({
      label: `${s.id === def?.id ? '$(star-full) ' : '$(server-environment) '}${s.name}`,
      description: `${s.type.toUpperCase()} ${s.username ? s.username + '@' : ''}${s.host}${s.rootPath}`,
      server: s,
    }));
    const pick = await vscode.window.showQuickPick(items, { title, placeHolder: 'Pick the server' });
    return pick?.server;
  };

  const defaultOrPick = async (title: string): Promise<ServerConfig | undefined> => {
    if (!ensureServers()) return undefined;
    const def = config.defaultServer;
    if (def) return def;
    const s = await pickServer(`${title} — no default server`);
    if (s) {
      const set = await vscode.window.showInformationMessage(`Use "${s.name}" as the default server?`, 'Yes', 'No');
      if (set === 'Yes') await config.update((c) => (c.defaultServer = s.id));
    }
    return s;
  };

  /** Saves the modified documents among those to upload, without triggering automatic upload. */
  const saveDirty = async (uris: vscode.Uri[]): Promise<void> => {
    const dirs = uris.map((u) => u.fsPath);
    const docs = vscode.workspace.textDocuments.filter(
      (d) => d.isDirty && d.uri.scheme === 'file' && dirs.some((p) => d.uri.fsPath === p || d.uri.fsPath.startsWith(p + path.sep)),
    );
    for (const d of docs) {
      auto.suppressed.add(d.uri.fsPath);
      try {
        await d.save();
      } finally {
        setTimeout(() => auto.suppressed.delete(d.uri.fsPath), 1000);
      }
    }
  };

  const doUpload = async (server: ServerConfig | undefined, uris: vscode.Uri[]) => {
    if (!server) return;
    if (!uris.length) return void vscode.window.showWarningMessage('No file selected.');
    await saveDirty(uris);
    await transfer.upload(server, uris);
  };

  const doDownload = async (server: ServerConfig | undefined, uris: vscode.Uri[]) => {
    if (!server) return;
    if (!uris.length) return void vscode.window.showWarningMessage('No file selected.');
    await transfer.download(server, uris);
  };

  const doCompare = async (server: ServerConfig | undefined, uri: vscode.Uri | undefined) => {
    if (!server || !uri) return;
    const st = await fs.stat(uri.fsPath).catch(() => undefined);
    if (st?.isDirectory()) return SyncPanel.open(server, uri.fsPath, transfer, connections, cache, state);
    const remote = transfer.mapper.localToRemote(server, uri.fsPath);
    if (!remote) return void vscode.window.showWarningMessage(`The file is not mapped on "${server.name}".`);
    const entry = await connections.get(server).run((c) => c.stat(remote));
    if (!entry) return void vscode.window.showInformationMessage(`The file ${remote} does not exist on "${server.name}".`);
    await transfer.openDiff(server, uri, remote);
  };

  const treeSelection = (node?: TreeNode, nodes?: TreeNode[]): (ServerNode | RemoteNode)[] => {
    const list = nodes?.length ? nodes : node ? [node] : [...treeView.selection];
    return list.filter((n): n is ServerNode | RemoteNode => n.kind !== 'message');
  };

  // ---------------------------------------------------------------------------
  // Commands: configuration
  // ---------------------------------------------------------------------------

  reg('boringFtp.openSettings', (id?: string) => SettingsPanel.show(config, connections, { selectId: typeof id === 'string' ? id : config.defaultServer?.id }));
  reg('boringFtp.openOptions', () => OptionsPanel.show(config));
  reg('boringFtp.addServer', () => SettingsPanel.show(config, connections, { addNew: true }));
  reg('boringFtp.editConfigFile', async () => {
    const uri = config.configUri;
    if (!uri) return void vscode.window.showWarningMessage('Open a folder to configure deployment.');
    const exists = await vscode.workspace.fs.stat(uri).then(
      () => true,
      () => false,
    );
    if (!exists) {
      const s = newServer('Production');
      s.host = 'ftp.example.com';
      s.username = 'user';
      s.rootPath = '/var/www/html';
      await config.save({ ...config.current, defaultServer: s.id, servers: [s] });
    }
    await vscode.window.showTextDocument(uri);
  });
  reg('boringFtp.selectDefaultServer', async () => {
    const s = await pickServer('Default Server');
    if (s) await config.update((c) => (c.defaultServer = s.id));
  });
  reg('boringFtp.toggleAutoUpload', async () => {
    const cur = config.current.uploadOnSave;
    const pick = await vscode.window.showQuickPick(
      [
        { label: 'Never', value: 'never' as const },
        { label: 'Always', description: 'on every save, auto save included', value: 'always' as const },
        { label: 'On Explicit Save', description: 'only Ctrl+S / Save', value: 'explicit' as const },
      ].map((i) => ({ ...i, label: (i.value === cur ? '$(check) ' : '      ') + i.label })),
      { title: `Automatic upload to the default server${config.defaultServer ? ` (${config.defaultServer.name})` : ''}` },
    );
    if (pick) {
      if (pick.value !== 'never' && !config.defaultServer) {
        const s = await pickServer('Automatic upload: pick the default server');
        if (!s) return;
        await config.update((c) => {
          c.defaultServer = s.id;
          c.uploadOnSave = pick.value;
        });
      } else await config.update((c) => (c.uploadOnSave = pick.value));
    }
  });
  reg('boringFtp.statusMenu', async () => {
    const def = config.defaultServer;
    const items: (vscode.QuickPickItem & { cmd?: string })[] = [
      { label: '$(cloud-upload) Upload Current File', description: def?.name, cmd: 'boringFtp.upload' },
      { label: '$(cloud-download) Download Current File', description: def?.name, cmd: 'boringFtp.download' },
      { label: '$(diff) Compare with Remote Version', cmd: 'boringFtp.compare' },
      { label: '$(sync) Sync Project…', cmd: 'boringFtp.syncProject' },
      { label: '', kind: vscode.QuickPickItemKind.Separator },
      { label: '$(star-full) Default Server…', cmd: 'boringFtp.selectDefaultServer' },
      { label: '$(sync) Automatic Upload…', description: config.current.uploadOnSave, cmd: 'boringFtp.toggleAutoUpload' },
      { label: '$(gear) Configuration…', cmd: 'boringFtp.openSettings' },
      { label: '$(list-flat) File Transfer Panel', cmd: 'boringFtp.showTransfers' },
      { label: '$(output) Transfer Log', cmd: 'boringFtp.showLog' },
      { label: '$(debug-disconnect) Disconnect All', cmd: 'boringFtp.disconnectAll' },
    ];
    const pick = await vscode.window.showQuickPick(items, { title: 'Deployment' });
    if (pick?.cmd) await vscode.commands.executeCommand(pick.cmd);
  });
  reg('boringFtp.syncProject', async () => {
    const s = await defaultOrPick('Sync');
    if (s && config.workspaceRoot) await SyncPanel.open(s, config.workspaceRoot.fsPath, transfer, connections, cache, state);
  });
  reg('boringFtp.disconnectAll', async () => {
    await connections.disconnectAll();
    cache.clear();
    vscode.window.setStatusBarMessage('$(debug-disconnect) Servers disconnected', 3000);
  });
  reg('boringFtp.showLog', () => log.show());
  reg('boringFtp.showTransfers', () => monitor.reveal());
  reg('boringFtp.clearTransfers', () => monitor.clearFinished());
  // Opens Remote Host wherever it is (primary or secondary side bar), even if the view was closed.
  reg('boringFtp.openRemoteHost', () => vscode.commands.executeCommand('boringFtp.remoteHost.focus'));

  // ---------------------------------------------------------------------------
  // Commands: Explorer / editor
  // ---------------------------------------------------------------------------

  reg('boringFtp.upload', async (uri?: vscode.Uri, uris?: vscode.Uri[]) => doUpload(await defaultOrPick('Upload'), targetUris(uri, uris)));
  reg('boringFtp.uploadTo', async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
    const t = targetUris(uri, uris);
    await doUpload(await pickServer(`Upload ${t.length === 1 ? path.basename(t[0].fsPath) : t.length + ' items'} to…`), t);
  });
  reg('boringFtp.download', async (uri?: vscode.Uri, uris?: vscode.Uri[]) => doDownload(await defaultOrPick('Download'), targetUris(uri, uris)));
  reg('boringFtp.downloadFrom', async (uri?: vscode.Uri, uris?: vscode.Uri[]) => doDownload(await pickServer('Download from…'), targetUris(uri, uris)));
  reg('boringFtp.compare', async (uri?: vscode.Uri) => doCompare(await defaultOrPick('Compare'), targetUris(uri)[0]));
  reg('boringFtp.compareWith', async (uri?: vscode.Uri) => doCompare(await pickServer('Compare with the version on…'), targetUris(uri)[0]));
  reg('boringFtp.sync', async (uri?: vscode.Uri) => {
    const t = targetUris(uri)[0] ?? config.workspaceRoot;
    const s = await pickServer('Sync with…');
    if (s && t) await SyncPanel.open(s, t.fsPath, transfer, connections, cache, state);
  });
  reg('boringFtp.uploadOpenEditors', async () => {
    const uris = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .map((t) => (t.input instanceof vscode.TabInputText ? t.input.uri : undefined))
      .filter((u): u is vscode.Uri => !!u && u.scheme === 'file');
    await doUpload(await defaultOrPick('Upload'), [...new Map(uris.map((u) => [u.fsPath, u])).values()]);
  });
  reg('boringFtp.showInRemoteHost', async (uri?: vscode.Uri) => {
    const t = targetUris(uri)[0];
    const s = await defaultOrPick('Show on Server');
    if (!t || !s) return;
    const remote = transfer.mapper.localToRemote(s, t.fsPath);
    if (!remote) return void vscode.window.showWarningMessage(`The file is not mapped on "${s.name}".`);
    const node = await tree.nodeFor(s, remote);
    if (!node) return void vscode.window.showInformationMessage(`${remote} does not exist on "${s.name}" (or is outside the root path).`);
    await vscode.commands.executeCommand('boringFtp.remoteHost.focus');
    await treeView.reveal(node, { select: true, focus: true, expand: false });
  });

  // ---------------------------------------------------------------------------
  // Commands: Remote Host
  // ---------------------------------------------------------------------------

  reg('boringFtp.remote.refresh', (node?: TreeNode) => tree.refresh(node));
  reg('boringFtp.remote.open', async (node?: RemoteNode) => {
    const n = node ?? (treeView.selection[0] as RemoteNode | undefined);
    if (n?.kind !== 'remote' || isDirNode(n)) return;
    await vscode.commands.executeCommand('vscode.open', remoteUri(n.server.id, n.path), { preview: true });
  });
  reg('boringFtp.remote.download', async (node?: TreeNode, nodes?: TreeNode[]) => {
    const sel = treeSelection(node, nodes);
    if (!sel.length) return;
    await transfer.downloadRemote(sel[0].server, sel.filter((n) => n.server.id === sel[0].server.id).map(nodePath));
  });
  reg('boringFtp.remote.downloadTo', async (node?: TreeNode, nodes?: TreeNode[]) => {
    const sel = treeSelection(node, nodes);
    if (!sel.length) return;
    const dir = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, defaultUri: config.workspaceRoot, openLabel: 'Download Here' });
    if (!dir?.[0]) return;
    await transfer.downloadRemote(sel[0].server, sel.filter((n) => n.server.id === sel[0].server.id).map(nodePath), dir[0].fsPath);
  });
  reg('boringFtp.remote.compare', async (node?: TreeNode) => {
    const n = treeSelection(node)[0];
    if (n?.kind !== 'remote') return;
    const local = transfer.mapper.remoteToLocal(n.server, n.path);
    if (!local) return void vscode.window.showWarningMessage(`${n.path} is not mapped to a local path.`);
    if (!(await fs.stat(local).catch(() => undefined))) return void vscode.window.showInformationMessage(`The local file ${transfer.mapper.relLocal(local)} does not exist.`);
    await transfer.openDiff(n.server, vscode.Uri.file(local), n.path);
  });
  reg('boringFtp.remote.uploadHere', async (node?: TreeNode) => {
    const n = treeSelection(node)[0];
    if (!n) return;
    const dir = isDirNode(n) ? nodePath(n) : path.posix.dirname(nodePath(n));
    const picked = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: true, canSelectMany: true, defaultUri: config.workspaceRoot, openLabel: 'Upload' });
    if (!picked?.length) return;
    await transfer.uploadInto(n.server, picked.map((u) => u.fsPath), dir);
    cache.invalidate(n.server.id, dir, true);
  });
  reg('boringFtp.remote.newFile', async (node?: TreeNode) => {
    const n = treeSelection(node)[0];
    if (!n) return;
    const dir = isDirNode(n) ? nodePath(n) : path.posix.dirname(nodePath(n));
    const name = await vscode.window.showInputBox({ title: `New file in ${dir}`, prompt: 'File name', validateInput: validName });
    if (!name) return;
    const uri = remoteUri(n.server.id, path.posix.join(dir, name));
    await vscode.workspace.fs.writeFile(uri, new Uint8Array());
    await vscode.commands.executeCommand('vscode.open', uri);
  });
  reg('boringFtp.remote.newFolder', async (node?: TreeNode) => {
    const n = treeSelection(node)[0];
    if (!n) return;
    const dir = isDirNode(n) ? nodePath(n) : path.posix.dirname(nodePath(n));
    const name = await vscode.window.showInputBox({ title: `New folder in ${dir}`, prompt: 'Folder name', validateInput: validName });
    if (!name) return;
    await vscode.workspace.fs.createDirectory(remoteUri(n.server.id, path.posix.join(dir, name)));
  });
  reg('boringFtp.remote.rename', async (node?: TreeNode) => {
    const n = treeSelection(node)[0];
    if (n?.kind !== 'remote') return;
    const name = await vscode.window.showInputBox({ title: `Rename ${n.path}`, value: n.entry.name, validateInput: validName });
    if (!name || name === n.entry.name) return;
    const to = path.posix.join(path.posix.dirname(n.path), name);
    await vscode.workspace.fs.rename(remoteUri(n.server.id, n.path), remoteUri(n.server.id, to), { overwrite: false });
    state.rename(n.server.id, n.path, to);
  });
  reg('boringFtp.remote.delete', async (node?: TreeNode, nodes?: TreeNode[]) => {
    const sel = treeSelection(node, nodes).filter((n): n is RemoteNode => n.kind === 'remote');
    if (!sel.length) return;
    const what = sel.length === 1 ? `"${sel[0].path}"` : `${sel.length} items`;
    const ok = await vscode.window.showWarningMessage(`Permanently delete ${what} from server "${sel[0].server.name}"?`, { modal: true }, 'Delete');
    if (ok !== 'Delete') return;
    const op = monitor.start(`Delete ${what}`, { server: sel[0].server.name, files: sel.length });
    await transfer.track(op, false, async () => {
      for (const n of sel) {
        if (op.cancelled) break;
        op.fileStart(n.path, 0);
        try {
          await vscode.workspace.fs.delete(remoteUri(n.server.id, n.path), { recursive: true, useTrash: false });
          state.delete(n.server.id, n.path, true);
          op.fileDone(true, 0);
        } catch (err) {
          op.fileDone(false);
          op.error(`[${n.server.name}] delete failed ${n.path}: ${errorMessage(err)}`);
          void vscode.window.showErrorMessage(`Failed to delete ${n.path}: ${errorMessage(err)}`);
        }
      }
    });
    op.finish(`${op.filesDone} deleted${op.filesFailed ? `, ${op.filesFailed} failed` : ''}${op.cancelled ? ', cancelled' : ''}`);
  });
  reg('boringFtp.remote.copyPath', async (node?: TreeNode, nodes?: TreeNode[]) => {
    const sel = treeSelection(node, nodes);
    if (sel.length) await vscode.env.clipboard.writeText(sel.map(nodePath).join('\n'));
  });
  reg('boringFtp.remote.openInBrowser', async (node?: TreeNode) => {
    const n = treeSelection(node)[0];
    if (!n?.server.webUrl) return;
    const root = n.server.rootPath || '/';
    const p = nodePath(n);
    const rel = root === '/' ? p.slice(1) : p.startsWith(root) ? p.slice(root.length).replace(/^\//, '') : '';
    const url = n.server.webUrl.replace(/\/+$/, '') + '/' + rel.split('/').map(encodeURIComponent).join('/');
    await vscode.env.openExternal(vscode.Uri.parse(url));
  });
  reg('boringFtp.remote.revealLocal', async (node?: TreeNode) => {
    const n = treeSelection(node)[0];
    if (!n) return;
    const local = transfer.mapper.remoteToLocal(n.server, nodePath(n));
    if (!local || !(await fs.stat(local).catch(() => undefined))) return void vscode.window.showInformationMessage('No matching local file.');
    await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(local));
  });
  reg('boringFtp.remote.sync', async (node?: TreeNode) => {
    const n = treeSelection(node)[0];
    if (!n) return;
    const local = transfer.mapper.remoteToLocal(n.server, nodePath(n));
    if (!local) return void vscode.window.showWarningMessage(`${nodePath(n)} is not mapped to a local path.`);
    await fs.mkdir(local, { recursive: true });
    await SyncPanel.open(n.server, local, transfer, connections, cache, state);
  });
  reg('boringFtp.remote.setDefault', async (node?: TreeNode) => {
    const n = treeSelection(node)[0];
    if (n) await config.update((c) => (c.defaultServer = n.server.id));
  });
  reg('boringFtp.remote.editServer', (node?: TreeNode) => {
    const n = treeSelection(node)[0];
    SettingsPanel.show(config, connections, { selectId: n?.server.id });
  });
  reg('boringFtp.remote.disconnect', async (node?: TreeNode) => {
    const n = treeSelection(node)[0];
    if (!n) return;
    await connections.disconnect(n.server.id);
    cache.clearServer(n.server.id);
  });

  log.info(`Deployment active: ${config.servers.length} server(s) configured${config.defaultServer ? `, default: ${serverLabel(config.defaultServer)}` : ''}`);
}

function validName(v: string): string | undefined {
  if (!v.trim()) return 'The name cannot be empty';
  if (/[\\/]/.test(v)) return 'The name cannot contain "/" or "\\"';
  return undefined;
}

export async function deactivate(): Promise<void> {
  await stateRef?.flush();
  await connectionsRef?.disconnectAll();
}
