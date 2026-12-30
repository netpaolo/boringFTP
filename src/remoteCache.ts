import * as vscode from 'vscode';
import * as path from 'path';
import { ConnectionManager } from './connections';
import { ServerConfig } from './config';
import { RemoteEntry } from './clients/types';

interface CacheItem {
  entries: RemoteEntry[];
  time: number;
}

export interface RemoteChange {
  serverId: string;
  /** Remote folder whose contents changed. */
  dir: string;
}

/** Cache of remote folder listings, shared by Remote Host and the remote file system. */
export class RemoteCache {
  private readonly cache = new Map<string, CacheItem>();
  private readonly emitter = new vscode.EventEmitter<RemoteChange[]>();
  readonly onDidChange = this.emitter.event;
  private pending: RemoteChange[] = [];
  private flushTimer?: NodeJS.Timeout;

  constructor(private readonly connections: ConnectionManager) {}

  private key(serverId: string, dir: string): string {
    return `${serverId}|${dir}`;
  }

  async list(server: ServerConfig, dir: string, maxAgeMs = 10000): Promise<RemoteEntry[]> {
    const k = this.key(server.id, dir);
    const hit = this.cache.get(k);
    if (hit && Date.now() - hit.time < maxAgeMs) return hit.entries;
    const entries = await this.connections.get(server).run((c) => c.list(dir));
    entries.sort((a, b) => {
      const ad = a.type === 'dir' || (a.type === 'link' && a.linkIsDir) ? 0 : 1;
      const bd = b.type === 'dir' || (b.type === 'link' && b.linkIsDir) ? 0 : 1;
      return ad - bd || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
    this.cache.set(k, { entries, time: Date.now() });
    return entries;
  }

  /** Stat through the (cached) listing of the parent folder. */
  async stat(server: ServerConfig, p: string): Promise<RemoteEntry | undefined> {
    if (p === '/') return { name: '/', type: 'dir', size: 0, mtime: 0 };
    const parent = path.posix.dirname(p);
    const name = path.posix.basename(p);
    const hit = this.cache.get(this.key(server.id, parent));
    if (hit && Date.now() - hit.time < 5000) {
      const e = hit.entries.find((x) => x.name === name);
      if (e) return e;
    }
    return this.connections.get(server).run((c) => c.stat(p));
  }

  /** Invalidates a folder (and optionally its subfolders) and notifies the listeners. */
  invalidate(serverId: string, dir: string, recursive = false): void {
    this.cache.delete(this.key(serverId, dir));
    if (recursive) {
      const prefix = this.key(serverId, dir === '/' ? '/' : dir + '/');
      for (const k of [...this.cache.keys()]) if (k.startsWith(prefix)) this.cache.delete(k);
    }
    this.pending.push({ serverId, dir });
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        const changes = this.pending;
        this.pending = [];
        this.flushTimer = undefined;
        this.emitter.fire(changes);
      }, 150);
    }
  }

  invalidatePath(serverId: string, p: string): void {
    this.invalidate(serverId, path.posix.dirname(p));
  }

  clearServer(serverId: string): void {
    for (const k of [...this.cache.keys()]) if (k.startsWith(serverId + '|')) this.cache.delete(k);
  }

  clear(): void {
    this.cache.clear();
  }
}
