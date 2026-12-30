import type * as vscode from 'vscode';

/** State of a file at the last transfer (to detect changes on either side). */
export interface FileSyncState {
  /** local mtime (ms) */
  lm: number;
  /** local size */
  ls: number;
  /** remote mtime (ms) */
  rm: number;
  /** remote size */
  rs: number;
}

const KEY = 'boringFtp.syncState';

export class SyncStateStore {
  private data: Record<string, FileSyncState>;
  private saveTimer?: NodeJS.Timeout;

  constructor(private readonly memento: vscode.Memento) {
    this.data = memento.get<Record<string, FileSyncState>>(KEY, {});
  }

  private key(serverId: string, remotePath: string): string {
    return `${serverId}|${remotePath}`;
  }

  get(serverId: string, remotePath: string): FileSyncState | undefined {
    return this.data[this.key(serverId, remotePath)];
  }

  set(serverId: string, remotePath: string, state: FileSyncState): void {
    this.data[this.key(serverId, remotePath)] = state;
    this.scheduleSave();
  }

  delete(serverId: string, remotePath: string, recursive = false): void {
    const k = this.key(serverId, remotePath);
    delete this.data[k];
    if (recursive) {
      const prefix = k.endsWith('/') ? k : k + '/';
      for (const key of Object.keys(this.data)) if (key.startsWith(prefix)) delete this.data[key];
    }
    this.scheduleSave();
  }

  rename(serverId: string, from: string, to: string): void {
    const fk = this.key(serverId, from);
    for (const key of Object.keys(this.data)) {
      if (key === fk || key.startsWith(fk + '/')) {
        this.data[this.key(serverId, to) + key.slice(fk.length)] = this.data[key];
        delete this.data[key];
      }
    }
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.flush(), 1000);
  }

  async flush(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    await this.memento.update(KEY, this.data);
  }
}

/** The remote file differs from what was recorded at the last transfer. */
export function remoteChangedSince(state: FileSyncState, size: number, mtime: number): boolean {
  return state.rs !== size || (mtime > 0 && state.rm > 0 && Math.abs(state.rm - mtime) > 1000);
}

export function localChangedSince(state: FileSyncState, size: number, mtime: number): boolean {
  return state.ls !== size || Math.abs(state.lm - mtime) > 1000;
}
