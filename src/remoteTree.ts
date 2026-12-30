import * as vscode from 'vscode';
import * as path from 'path';
import { ConfigManager, ServerConfig } from './config';
import { ConnectionManager } from './connections';
import { RemoteCache } from './remoteCache';
import { TransferService } from './transfer';
import { RemoteEntry } from './clients/types';
import { errorMessage, formatSize, log } from './log';
import { remoteUri } from './uris';

export interface ServerNode {
  kind: 'server';
  server: ServerConfig;
}

export interface RemoteNode {
  kind: 'remote';
  server: ServerConfig;
  path: string;
  entry: RemoteEntry;
}

export interface MessageNode {
  kind: 'message';
  server: ServerConfig;
  text: string;
  error?: boolean;
}

export type TreeNode = ServerNode | RemoteNode | MessageNode;

const INTERNAL_MIME = 'application/vnd.code.tree.boringftp.remotehost';

export function isDirNode(n: TreeNode): boolean {
  if (n.kind === 'server') return true;
  if (n.kind === 'remote') return n.entry.type === 'dir' || (n.entry.type === 'link' && !!n.entry.linkIsDir);
  return false;
}

/** Remote path represented by the node (the root path for servers). */
export function nodePath(n: TreeNode): string {
  return n.kind === 'remote' ? n.path : n.server.rootPath || '/';
}

/** "Remote Host" view: server browsing. */
export class RemoteTreeProvider implements vscode.TreeDataProvider<TreeNode>, vscode.TreeDragAndDropController<TreeNode> {
  private readonly emitter = new vscode.EventEmitter<TreeNode | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly dropMimeTypes = ['text/uri-list', INTERNAL_MIME];
  readonly dragMimeTypes = [INTERNAL_MIME];

  /** Known nodes, keyed by "serverId|path", to refresh only the affected branches. */
  private readonly nodes = new Map<string, ServerNode | RemoteNode>();
  private serverNodes: ServerNode[] = [];
  /** Generation of the server node id: changing it makes VS Code recreate the node collapsed. */
  private readonly generations = new Map<string, number>();
  private readonly wasConnected = new Map<string, boolean>();

  constructor(
    private readonly config: ConfigManager,
    private readonly connections: ConnectionManager,
    private readonly cache: RemoteCache,
    private readonly transfer: TransferService,
  ) {
    config.onDidChange(() => this.refreshAll());
    connections.onDidChange(() => {
      let collapsed = false;
      for (const n of this.serverNodes) {
        const id = n.server.id;
        const now = connections.isConnected(id);
        if (this.wasConnected.get(id) && !now) {
          // Disconnected: collapse the node, otherwise VS Code would re-read its children and reconnect right away.
          this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
          collapsed = true;
        }
        this.wasConnected.set(id, now);
      }
      if (collapsed) this.emitter.fire();
      else for (const n of this.serverNodes) this.emitter.fire(n);
    });
    cache.onDidChange((changes) => {
      const seen = new Set<TreeNode>();
      for (const c of changes) {
        const node = this.nodes.get(`${c.serverId}|${c.dir}`);
        if (node && !seen.has(node)) {
          seen.add(node);
          this.emitter.fire(node);
        }
      }
    });
  }

  refreshAll(): void {
    this.nodes.clear();
    this.cache.clear();
    this.emitter.fire();
  }

  /** Reloads the contents of a folder (or server) node. */
  refresh(node?: TreeNode): void {
    if (!node) return this.refreshAll();
    if (node.kind === 'message') return this.emitter.fire();
    this.cache.invalidate(node.server.id, nodePath(node), true);
    this.emitter.fire(node);
  }

  getTreeItem(n: TreeNode): vscode.TreeItem {
    if (n.kind === 'message') {
      const it = new vscode.TreeItem(n.text, vscode.TreeItemCollapsibleState.None);
      it.iconPath = new vscode.ThemeIcon(n.error ? 'error' : 'info');
      it.tooltip = n.text;
      return it;
    }
    if (n.kind === 'server') {
      const s = n.server;
      const isDefault = this.config.defaultServer?.id === s.id;
      const connected = this.connections.isConnected(s.id);
      const it = new vscode.TreeItem(s.name, vscode.TreeItemCollapsibleState.Collapsed);
      it.id = `server:${s.id}:${this.generations.get(s.id) ?? 0}`;
      it.description = `${s.type.toUpperCase()} ${s.host}${s.rootPath && s.rootPath !== '/' ? ':' + s.rootPath : ''}${isDefault ? '  ★ default' : ''}`;
      it.iconPath = new vscode.ThemeIcon(connected ? 'vm-active' : 'vm', connected ? new vscode.ThemeColor('charts.green') : undefined);
      it.tooltip = new vscode.MarkdownString(
        `**${s.name}**${isDefault ? ' (default)' : ''}\n\n` +
          `- Tipo: ${s.type.toUpperCase()}\n- Host: \`${s.username}@${s.host}:${s.port ?? ''}\`\n- Root path: \`${s.rootPath}\`\n` +
          (s.webUrl ? `- Web URL: ${s.webUrl}\n` : '') +
          `- Status: ${connected ? 'connected' : 'not connected'}`,
      );
      it.contextValue = `server${isDefault ? '' : '.notDefault'}${s.webUrl ? '.web' : ''}`;
      return it;
    }
    const dir = isDirNode(n);
    const it = new vscode.TreeItem(n.entry.name, dir ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    it.id = `remote:${n.server.id}:${n.path}`;
    it.resourceUri = remoteUri(n.server.id, n.path);
    const mapper = this.safeMapper();
    const excluded = mapper?.isRemoteExcluded(n.server, n.path);
    const date = n.entry.mtime ? new Date(n.entry.mtime).toLocaleString() : '';
    if (!dir) it.description = excluded ? 'escluso' : undefined;
    else if (excluded) it.description = 'escluso';
    if (n.entry.type === 'link') it.description = `${it.description ?? ''} → link`.trim();
    it.tooltip = new vscode.MarkdownString(
      `\`${n.path}\`\n\n` +
        (dir ? '' : `- Dimensione: ${formatSize(n.entry.size)}\n`) +
        (date ? `- Modificato: ${date}\n` : '') +
        (n.entry.permissions ? `- Permessi: \`${n.entry.permissions}\`\n` : '') +
        (mapper?.remoteToLocal(n.server, n.path) ? `- Local: \`${mapper.relLocal(mapper.remoteToLocal(n.server, n.path)!) || '.'}\`` : '- Not mapped locally'),
    );
    it.contextValue = `${dir ? 'remoteDir' : 'remoteFile'}${n.server.webUrl ? '.web' : ''}`;
    if (!dir) it.command = { command: 'boringFtp.remote.open', title: 'Open', arguments: [n] };
    return it;
  }

  async getChildren(n?: TreeNode): Promise<TreeNode[]> {
    if (!n) {
      this.serverNodes = this.config.servers.map((server) => {
        const node: ServerNode = { kind: 'server', server };
        this.nodes.set(`${server.id}|${server.rootPath || '/'}`, node);
        return node;
      });
      return this.serverNodes;
    }
    if (!isDirNode(n) || n.kind === 'message') return [];
    const dir = nodePath(n);
    try {
      const entries = await this.cache.list(n.server, dir);
      if (!entries.length) return [{ kind: 'message', server: n.server, text: '(empty folder)' }];
      return entries.map((entry) => this.makeNode(n.server, path.posix.join(dir, entry.name), entry));
    } catch (err) {
      log.error(`[${n.server.name}] cannot read ${dir}`, err);
      return [{ kind: 'message', server: n.server, text: errorMessage(err), error: true }];
    }
  }

  private makeNode(server: ServerConfig, p: string, entry: RemoteEntry): RemoteNode {
    const key = `${server.id}|${p}`;
    const existing = this.nodes.get(key);
    if (existing && existing.kind === 'remote') {
      existing.entry = entry;
      existing.server = server;
      return existing;
    }
    const node: RemoteNode = { kind: 'remote', server, path: p, entry };
    this.nodes.set(key, node);
    return node;
  }

  getParent(n: TreeNode): TreeNode | undefined {
    if (n.kind !== 'remote') return undefined;
    const parent = path.posix.dirname(n.path);
    const root = n.server.rootPath || '/';
    if (parent === root || n.path === root) return this.serverNodes.find((s) => s.server.id === n.server.id);
    return this.nodes.get(`${n.server.id}|${parent}`) ?? this.makeNode(n.server, parent, { name: path.posix.basename(parent), type: 'dir', size: 0, mtime: 0 });
  }

  /** Builds the node for a remote path (under the root path) to use with TreeView.reveal. */
  async nodeFor(server: ServerConfig, remotePath: string): Promise<RemoteNode | undefined> {
    const root = server.rootPath || '/';
    if (!(root === '/' || remotePath.startsWith(root + '/'))) return undefined;
    const entry = await this.cache.stat(server, remotePath);
    if (!entry) return undefined;
    if (!this.serverNodes.length) await this.getChildren();
    return this.makeNode(server, remotePath, entry);
  }

  private safeMapper() {
    try {
      return this.transfer.mapper;
    } catch {
      return undefined;
    }
  }

  // ---- Drag & drop -----------------------------------------------------------

  handleDrag(source: readonly TreeNode[], dataTransfer: vscode.DataTransfer): void {
    const items = source.filter((n): n is RemoteNode => n.kind === 'remote');
    if (items.length) dataTransfer.set(INTERNAL_MIME, new vscode.DataTransferItem(items));
  }

  async handleDrop(target: TreeNode | undefined, dataTransfer: vscode.DataTransfer): Promise<void> {
    if (!target || target.kind === 'message') return;
    const targetDir = isDirNode(target) ? nodePath(target) : path.posix.dirname(nodePath(target));
    const server = target.server;

    const internal = dataTransfer.get(INTERNAL_MIME);
    if (internal) {
      const nodes = internal.value as RemoteNode[];
      const moves = nodes.filter((n) => n.server.id === server.id && path.posix.dirname(n.path) !== targetDir && !targetDir.startsWith(n.path + '/') && targetDir !== n.path);
      if (!moves.length) return;
      const ok = await vscode.window.showWarningMessage(
        `Move ${moves.length === 1 ? moves[0].entry.name : moves.length + ' items'} to ${targetDir} on "${server.name}"?`,
        { modal: true },
        'Move',
      );
      if (ok !== 'Move') return;
      const conn = this.connections.get(server);
      for (const n of moves) {
        const dest = path.posix.join(targetDir, n.entry.name);
        try {
          await conn.run((c) => c.rename(n.path, dest));
          log.info(`[${server.name}] spostato ${n.path} → ${dest}`);
          this.cache.invalidatePath(server.id, n.path);
        } catch (err) {
          log.error(`[${server.name}] move failed ${n.path} → ${dest}`, err);
          void vscode.window.showErrorMessage(`Failed to move ${n.path}: ${errorMessage(err)}`);
        }
      }
      this.cache.invalidate(server.id, targetDir);
      return;
    }

    const uriList = dataTransfer.get('text/uri-list');
    if (uriList) {
      const text = await uriList.asString();
      const paths = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
        .map((l) => vscode.Uri.parse(l))
        .filter((u) => u.scheme === 'file')
        .map((u) => u.fsPath);
      if (!paths.length) return;
      const ok = await vscode.window.showInformationMessage(
        `Upload ${paths.length === 1 ? path.basename(paths[0]) : paths.length + ' items'} to ${targetDir} on "${server.name}"?`,
        { modal: true },
        'Upload',
      );
      if (ok !== 'Upload') return;
      await this.transfer.uploadInto(server, paths, targetDir);
      this.cache.invalidate(server.id, targetDir, true);
    }
  }
}
