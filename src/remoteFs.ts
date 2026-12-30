import * as vscode from 'vscode';
import * as path from 'path';
import { ConfigManager } from './config';
import { ConnectionManager } from './connections';
import { RemoteCache } from './remoteCache';
import { RemoteEntry } from './clients/types';
import { log } from './log';
import { parseRemoteUri, remoteUri, REMOTE_SCHEME } from './uris';

/**
 * File system "boringftp://<serverId>/remote/path": lets you open, edit
 * and save files directly on the server and compare them with local files.
 */
export class RemoteFileSystemProvider implements vscode.FileSystemProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;

  constructor(
    private readonly config: ConfigManager,
    private readonly connections: ConnectionManager,
    private readonly cache: RemoteCache,
  ) {
    cache.onDidChange((changes) => {
      this.emitter.fire(changes.map((c) => ({ type: vscode.FileChangeType.Changed, uri: remoteUri(c.serverId, c.dir) })));
    });
  }

  static register(context: vscode.ExtensionContext, provider: RemoteFileSystemProvider): void {
    context.subscriptions.push(vscode.workspace.registerFileSystemProvider(REMOTE_SCHEME, provider, { isCaseSensitive: true }));
  }

  private server(uri: vscode.Uri) {
    const { serverId, path: p } = parseRemoteUri(uri);
    const server = this.config.getServer(serverId);
    if (!server) throw vscode.FileSystemError.Unavailable(`Unknown server: ${serverId}`);
    return { server, p };
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const { server, p } = this.server(uri);
    const e = await this.cache.stat(server, p);
    if (!e) throw vscode.FileSystemError.FileNotFound(uri);
    return toStat(e);
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    const { server, p } = this.server(uri);
    const entries = await this.cache.list(server, p, 3000);
    return entries.map((e) => [e.name, toStat(e).type]);
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    const { server, p } = this.server(uri);
    await this.connections.get(server).run((c) => c.mkdirp(p));
    this.cache.invalidatePath(server.id, p);
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const { server, p } = this.server(uri);
    try {
      return await this.connections.get(server).run((c) => c.readFile(p));
    } catch (err) {
      const e = await this.cache.stat(server, p).catch(() => undefined);
      if (!e) throw vscode.FileSystemError.FileNotFound(uri);
      throw err;
    }
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array, options: { create: boolean; overwrite: boolean }): Promise<void> {
    const { server, p } = this.server(uri);
    const conn = this.connections.get(server);
    const existing = await conn.run((c) => c.stat(p));
    if (!existing && !options.create) throw vscode.FileSystemError.FileNotFound(uri);
    if (existing && options.create && !options.overwrite) throw vscode.FileSystemError.FileExists(uri);
    await conn.run(async (c) => {
      if (!existing) await c.mkdirp(path.posix.dirname(p));
      await c.writeFile(p, Buffer.from(content));
    });
    log.info(`[${server.name}] saved ${p} (${content.byteLength} B)`);
    this.cache.invalidatePath(server.id, p);
    this.emitter.fire([{ type: existing ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created, uri }]);
  }

  async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    const { server, p } = this.server(uri);
    const conn = this.connections.get(server);
    const e = await conn.run((c) => c.stat(p));
    if (!e) throw vscode.FileSystemError.FileNotFound(uri);
    await conn.run((c) => (e.type === 'dir' ? c.deleteDir(p) : c.deleteFile(p)));
    void options;
    log.info(`[${server.name}] deleted ${p}`);
    this.cache.invalidate(server.id, path.posix.dirname(p));
    this.cache.invalidate(server.id, p, true);
    this.emitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
  }

  async rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
    const { server, p: from } = this.server(oldUri);
    const { p: to } = this.server(newUri);
    const conn = this.connections.get(server);
    if (!options.overwrite && (await conn.run((c) => c.stat(to)))) throw vscode.FileSystemError.FileExists(newUri);
    await conn.run((c) => c.rename(from, to));
    log.info(`[${server.name}] rinominato ${from} → ${to}`);
    this.cache.invalidatePath(server.id, from);
    this.cache.invalidatePath(server.id, to);
    this.emitter.fire([
      { type: vscode.FileChangeType.Deleted, uri: oldUri },
      { type: vscode.FileChangeType.Created, uri: newUri },
    ]);
  }
}

function toStat(e: RemoteEntry): vscode.FileStat {
  const isDir = e.type === 'dir' || (e.type === 'link' && !!e.linkIsDir);
  let type = isDir ? vscode.FileType.Directory : vscode.FileType.File;
  if (e.type === 'link') type |= vscode.FileType.SymbolicLink;
  return { type, size: e.size, mtime: e.mtime, ctime: e.mtime };
}
