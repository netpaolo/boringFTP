import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import { ConfigManager, ServerConfig, parallelTransfers } from './config';
import { Connection, ConnectionManager } from './connections';
import { ParallelOptions, runParallel } from './parallel';
import { RemoteCache } from './remoteCache';
import { PathMapper } from './pathMapper';
import { SyncStateStore, remoteChangedSince } from './syncState';
import { RemoteEntry } from './clients/types';
import { errorMessage, formatSize, log } from './log';
import { remoteUri } from './uris';
import { Operation, TransferMonitor } from './transferPanel';

export interface LocalFile {
  fsPath: string;
  size: number;
  mtime: number;
}

export interface RemoteFile {
  path: string;
  entry: RemoteEntry;
}

export interface UploadJob {
  local: string;
  remote: string;
  /** Known size (from the scan), used to compute progress. */
  size?: number;
}

export interface DownloadJob {
  remote: string;
  local: string;
  entry?: RemoteEntry;
}

export interface TransferResult {
  ok: number;
  failed: number;
  skipped: number;
  cancelled: boolean;
  bytes: number;
}

const REMOTE_CHECK_LIMIT = 10;
/** Suffix of the download temporary files. */
export const PART_SUFFIX = '.boringftp-part';
/** How long a write made by a download is not treated as an external change. */
const LOCAL_WRITE_WINDOW = 3000;

export class TransferService {
  constructor(
    private readonly config: ConfigManager,
    private readonly connections: ConnectionManager,
    private readonly cache: RemoteCache,
    private readonly state: SyncStateStore,
    readonly monitor: TransferMonitor,
  ) {}

  /** Local files written by downloads, with the write time. */
  private readonly localWrites = new Map<string, number>();

  get mapper(): PathMapper {
    const root = this.config.workspaceRoot;
    if (!root) throw new Error('No folder open in the workspace');
    return new PathMapper(root.fsPath);
  }

  // ---------------------------------------------------------------------------
  // Scans
  // ---------------------------------------------------------------------------

  /** Recursively lists local files (excluded paths left out). */
  async walkLocal(server: ServerConfig, fsPath: string, token?: vscode.CancellationToken): Promise<LocalFile[]> {
    const mapper = this.mapper;
    const out: LocalFile[] = [];
    const visit = async (p: string): Promise<void> => {
      if (token?.isCancellationRequested) return;
      if (mapper.isLocalExcluded(server, p)) return;
      let st;
      try {
        st = await fs.stat(p);
      } catch {
        return;
      }
      if (st.isDirectory()) {
        const names = await fs.readdir(p);
        for (const n of names) await visit(path.join(p, n));
      } else if (st.isFile()) {
        out.push({ fsPath: p, size: st.size, mtime: st.mtimeMs });
      }
    };
    await visit(fsPath);
    return out;
  }

  /** Recursively lists remote files (excluded remote paths left out; links to folders are not followed). */
  async walkRemote(server: ServerConfig, dir: string, token?: vscode.CancellationToken, progress?: (dir: string) => void): Promise<RemoteFile[]> {
    const mapper = this.mapper;
    const out: RemoteFile[] = [];
    const conn = this.connections.get(server);
    const visit = async (d: string): Promise<void> => {
      if (token?.isCancellationRequested) return;
      if (mapper.isRemoteExcluded(server, d)) return;
      progress?.(d);
      const entries = await conn.run((c) => c.list(d));
      for (const e of entries) {
        const p = path.posix.join(d, e.name);
        if (mapper.isRemoteExcluded(server, p)) continue;
        if (e.type === 'dir') await visit(p);
        else if (e.type === 'file' || (e.type === 'link' && !e.linkIsDir)) out.push({ path: p, entry: e });
      }
    };
    await visit(dir);
    return out;
  }

  // ---------------------------------------------------------------------------
  // Upload
  // ---------------------------------------------------------------------------

  /** Uploads local files/folders according to the server mappings. */
  async upload(server: ServerConfig, uris: vscode.Uri[], opts: { auto?: boolean } = {}): Promise<TransferResult | undefined> {
    const mapper = this.mapper;
    const jobs: UploadJob[] = [];
    let notMapped = 0;
    let excluded = 0;
    for (const uri of uris) {
      if (mapper.isLocalExcluded(server, uri.fsPath)) {
        excluded++;
        continue;
      }
      const st = await fs.stat(uri.fsPath).catch(() => undefined);
      if (!st) continue;
      const files = st.isDirectory() ? await this.walkLocal(server, uri.fsPath) : [{ fsPath: uri.fsPath, size: st.size, mtime: st.mtimeMs }];
      for (const f of files) {
        const remote = mapper.localToRemote(server, f.fsPath);
        if (!remote) notMapped++;
        else jobs.push({ local: f.fsPath, remote, size: f.size });
      }
    }
    if (!jobs.length) {
      if (!opts.auto) {
        const why = notMapped ? 'the path is not mapped on the server' : excluded ? 'the path is excluded' : 'no files to transfer';
        void vscode.window.showWarningMessage(`Upload to "${server.name}": ${why}.`);
      }
      return undefined;
    }
    return this.runUploads(server, jobs, opts);
  }

  /** Uploads local files/folders into a chosen remote folder (without mappings). */
  async uploadInto(server: ServerConfig, fsPaths: string[], remoteDir: string): Promise<TransferResult | undefined> {
    const jobs: UploadJob[] = [];
    for (const p of fsPaths) {
      const st = await fs.stat(p).catch(() => undefined);
      if (!st) continue;
      if (st.isDirectory()) {
        const base = path.dirname(p);
        const files = await this.walkLocal(server, p);
        for (const f of files) {
          const rel = path.relative(base, f.fsPath).split(path.sep).join('/');
          jobs.push({ local: f.fsPath, remote: path.posix.join(remoteDir, rel), size: f.size });
        }
      } else {
        jobs.push({ local: p, remote: path.posix.join(remoteDir, path.basename(p)), size: st.size });
      }
    }
    if (!jobs.length) return undefined;
    return this.runUploads(server, jobs, {});
  }

  async runUploads(server: ServerConfig, jobs: UploadJob[], opts: { auto?: boolean; skipRemoteCheck?: boolean }): Promise<TransferResult> {
    const conn = this.connections.get(server);
    if (!opts.skipRemoteCheck && this.config.current.warnOnRemoteChange && jobs.length <= REMOTE_CHECK_LIMIT) {
      jobs = await this.filterRemoteConflicts(server, jobs);
    }
    const result: TransferResult = { ok: 0, failed: 0, skipped: 0, cancelled: false, bytes: 0 };
    if (!jobs.length) return result;

    let totalBytes = 0;
    for (const j of jobs) {
      if (j.size === undefined) j.size = (await fs.stat(j.local).catch(() => undefined))?.size ?? 0;
      totalBytes += j.size;
    }
    const title = jobs.length === 1 ? `Upload ${path.basename(jobs[0].local)}` : `Upload ${jobs.length} files`;
    const op = this.monitor.start(title, { server: server.name, files: jobs.length, bytes: totalBytes });
    const t0 = Date.now();
    // Automatic upload of a single file: a discreet indicator, without opening the panel.
    const quiet = !!opts.auto && jobs.length === 1;
    try {
      await this.track(op, quiet, async () => {
        // Connect first: a connection or credentials error stops the operation.
        await conn.open();
        await this.prepareRemoteDirs(server, conn, op, jobs);
        const done: { job: UploadJob; size: number; mtime: number }[] = [];
        const workers = await conn.pool(Math.min(parallelTransfers(server), jobs.length));
        await runParallel(
          workers,
          jobs,
          async (w, job) => {
            const id = op.fileStart(this.display(job.local), job.size ?? 0);
            try {
              const st = await fs.stat(job.local);
              const t = Date.now();
              await w.run(async (c) => {
                await c.uploadFile(job.local, job.remote, (b) => op.fileProgress(b, id));
                if (server.filePermissions && c.chmod) await c.chmod(job.remote, parseInt(server.filePermissions, 8)).catch(() => undefined);
                if (server.preserveTimestamps && c.setMtime) await c.setMtime(job.remote, st.mtimeMs).catch(() => undefined);
              });
              result.ok++;
              result.bytes += st.size;
              done.push({ job, size: st.size, mtime: st.mtimeMs });
              op.fileDone(true, st.size, id);
              op.info(`[${server.name}] upload ${this.display(job.local)} → ${job.remote} (${formatSize(st.size)}, ${Date.now() - t} ms)`);
            } catch (err) {
              result.failed++;
              op.fileDone(false, undefined, id);
              op.error(`[${server.name}] upload failed ${this.display(job.local)} → ${job.remote}: ${errorMessage(err)}`);
              if (jobs.length === 1) throw err;
            }
          },
          this.parallelOptions(server, op),
        );
        result.cancelled = op.cancelled && result.ok + result.failed < jobs.length;
        if (done.length) {
          op.setPhase('updating sync state...');
          await this.recordUploaded(server, done);
        }
      });
    } catch (err) {
      op.finish(errorMessage(err), 'failed');
      void vscode.window.showErrorMessage(`Upload to "${server.name}" failed: ${errorMessage(err)}`, 'Show Details').then((c) => c && this.monitor.reveal());
      return result;
    }
    op.finish(this.summary(result, t0));
    this.report('Upload', server, result);
    return result;
  }

  /** Asks what to do with remote files changed by someone else after the last transfer. */
  private async filterRemoteConflicts(server: ServerConfig, jobs: UploadJob[]): Promise<UploadJob[]> {
    const conn = this.connections.get(server);
    const kept: UploadJob[] = [];
    for (const job of jobs) {
      const st = this.state.get(server.id, job.remote);
      if (!st) {
        kept.push(job);
        continue;
      }
      let remote: RemoteEntry | undefined;
      try {
        remote = await conn.run((c) => c.stat(job.remote));
      } catch {
        kept.push(job);
        continue;
      }
      if (!remote || !remoteChangedSince(st, remote.size, remote.mtime)) {
        kept.push(job);
        continue;
      }
      const choice = await vscode.window.showWarningMessage(
        `The remote file ${job.remote} on "${server.name}" was changed after the last transfer. Overwrite it?`,
        { modal: true },
        'Overwrite',
        'Compare',
      );
      if (choice === 'Overwrite') kept.push(job);
      else if (choice === 'Compare') await this.openDiff(server, vscode.Uri.file(job.local), job.remote);
    }
    return kept;
  }

  private async recordUploaded(server: ServerConfig, done: { job: UploadJob; size: number; mtime: number }[]): Promise<void> {
    const byDir = new Map<string, typeof done>();
    for (const d of done) {
      const dir = path.posix.dirname(d.job.remote);
      if (!byDir.has(dir)) byDir.set(dir, []);
      byDir.get(dir)!.push(d);
    }
    const conn = this.connections.get(server);
    for (const [dir, items] of byDir) {
      this.cache.invalidate(server.id, dir);
      try {
        const entries = await conn.run((c) => c.list(dir));
        for (const it of items) {
          const e = entries.find((x) => x.name === path.posix.basename(it.job.remote));
          if (e) this.state.set(server.id, it.job.remote, { lm: it.mtime, ls: it.size, rm: e.mtime, rs: e.size });
        }
      } catch {
        /* not critical */
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Download
  // ---------------------------------------------------------------------------

  /** Downloads the given local files/folders from their remote counterpart. */
  async download(server: ServerConfig, uris: vscode.Uri[]): Promise<TransferResult | undefined> {
    const mapper = this.mapper;
    const items: { remotePath: string; localPath: string }[] = [];
    for (const uri of uris) {
      const remote = mapper.localToRemote(server, uri.fsPath);
      if (!remote) {
        void vscode.window.showWarningMessage(`Download from "${server.name}": ${this.display(uri.fsPath)} is not mapped on the server.`);
        continue;
      }
      items.push({ remotePath: remote, localPath: uri.fsPath });
    }
    return this.downloadItems(server, items, true);
  }

  /** Downloads remote paths to their mapped location or to a chosen local folder. */
  async downloadRemote(server: ServerConfig, remotePaths: string[], targetDir?: string): Promise<TransferResult | undefined> {
    const mapper = this.mapper;
    const items: { remotePath: string; localPath: string }[] = [];
    for (const rp of remotePaths) {
      const local = targetDir ? path.join(targetDir, path.posix.basename(rp) || 'root') : mapper.remoteToLocal(server, rp);
      if (!local) {
        void vscode.window.showWarningMessage(`${rp} is not mapped to a local path: use "Download to Folder...".`);
        continue;
      }
      items.push({ remotePath: rp, localPath: local });
    }
    return this.downloadItems(server, items, !targetDir);
  }

  private async downloadItems(server: ServerConfig, items: { remotePath: string; localPath: string }[], useExclusions: boolean): Promise<TransferResult | undefined> {
    if (!items.length) return undefined;
    const mapper = this.mapper;
    const jobs: DownloadJob[] = [];
    let isFolder = false;
    const what = items.length === 1 ? path.posix.basename(items[0].remotePath) || items[0].remotePath : `${items.length} items`;
    const op = this.monitor.start(`Download ${what}`, { server: server.name, phase: 'reading remote paths...' });
    try {
      await this.track(op, false, async () => {
        for (const it of items) {
          if (op.cancelled) return;
          const entry = await this.connections.get(server).run((c) => c.stat(it.remotePath));
          if (!entry) {
            op.warn(`[${server.name}] remote path ${it.remotePath} does not exist`);
            void vscode.window.showWarningMessage(`The remote path ${it.remotePath} does not exist on "${server.name}".`);
            continue;
          }
          if (entry.type === 'dir' || (entry.type === 'link' && entry.linkIsDir)) {
            isFolder = true;
            const files = await this.walkRemote(server, it.remotePath, op.token, (d) => op.setPhase(`reading ${d}`));
            for (const f of files) {
              const rel = path.posix.relative(it.remotePath, f.path);
              const local = path.join(it.localPath, ...rel.split('/'));
              if (useExclusions && mapper.isLocalExcluded(server, local)) continue;
              jobs.push({ remote: f.path, local, entry: f.entry });
            }
          } else {
            jobs.push({ remote: it.remotePath, local: it.localPath, entry });
          }
        }
      });
    } catch (err) {
      op.error(`[${server.name}] read failed: ${errorMessage(err)}`);
      op.finish(errorMessage(err), 'failed');
      throw err;
    }
    if (op.cancelled) {
      op.finish('Cancelled');
      return undefined;
    }
    if (!jobs.length) {
      op.finish('No files to download', 'done');
      return undefined;
    }

    op.setPhase('waiting for confirmation...');
    if (isFolder && this.config.current.confirmDownloadOverwrite) {
      let existing = 0;
      for (const j of jobs) if (await exists(j.local)) existing++;
      if (existing > 0) {
        const ok = await vscode.window.showWarningMessage(
          `The download from "${server.name}" will overwrite ${existing} existing local file(s) (${jobs.length} files in total). Continue?`,
          { modal: true },
          'Download',
        );
        if (ok !== 'Download') {
          op.finish('Cancelled by user', 'cancelled');
          return undefined;
        }
      }
    }
    const dirty = vscode.workspace.textDocuments.filter((d) => d.isDirty && jobs.some((j) => j.local === d.uri.fsPath));
    if (dirty.length) {
      const ok = await vscode.window.showWarningMessage(
        `${dirty.length} file(s) to download have unsaved changes (${dirty.map((d) => path.basename(d.uri.fsPath)).join(', ')}). Overwrite?`,
        { modal: true },
        'Overwrite',
      );
      if (ok !== 'Overwrite') {
        op.finish('Cancelled by user', 'cancelled');
        return undefined;
      }
    }
    return this.runDownloads(server, jobs, op);
  }

  async runDownloads(server: ServerConfig, jobs: DownloadJob[], op?: Operation): Promise<TransferResult> {
    const conn = this.connections.get(server);
    const result: TransferResult = { ok: 0, failed: 0, skipped: 0, cancelled: false, bytes: 0 };
    const title = jobs.length === 1 ? `Download ${path.posix.basename(jobs[0].remote)}` : `Download ${jobs.length} files`;
    const totalBytes = jobs.reduce((n, j) => n + (j.entry?.size ?? 0), 0);
    if (op) {
      op.setTitle(title);
      op.setPhase(undefined);
      op.setTotals(jobs.length, totalBytes);
    } else {
      op = this.monitor.start(title, { server: server.name, files: jobs.length, bytes: totalBytes });
    }
    const o = op;
    const t0 = Date.now();
    try {
      await this.track(o, false, async () => {
        await conn.open();
        const workers = await conn.pool(Math.min(parallelTransfers(server), jobs.length));
        await runParallel(
          workers,
          jobs,
          async (w, job) => {
            const id = o.fileStart(job.remote, job.entry?.size ?? 0);
            const tmp = job.local + PART_SUFFIX;
            try {
              const t = Date.now();
              await fs.mkdir(path.dirname(job.local), { recursive: true });
              const entry = job.entry ?? (await w.run((c) => c.stat(job.remote)));
              await w.run((c) => c.downloadFile(job.remote, tmp, (b) => o.fileProgress(b, id)));
              this.markLocalWrite(job.local);
              await fs.rename(tmp, job.local);
              if (server.preserveTimestamps && entry && entry.mtime > 0) {
                const secs = entry.mtime / 1000;
                await fs.utimes(job.local, secs, secs).catch(() => undefined);
              }
              this.markLocalWrite(job.local);
              const st = await fs.stat(job.local);
              if (entry) this.state.set(server.id, job.remote, { lm: st.mtimeMs, ls: st.size, rm: entry.mtime, rs: entry.size });
              result.ok++;
              result.bytes += st.size;
              o.fileDone(true, st.size, id);
              o.info(`[${server.name}] download ${job.remote} → ${this.display(job.local)} (${formatSize(st.size)}, ${Date.now() - t} ms)`);
            } catch (err) {
              await fs.rm(tmp, { force: true }).catch(() => undefined);
              result.failed++;
              o.fileDone(false, undefined, id);
              o.error(`[${server.name}] download failed ${job.remote}: ${errorMessage(err)}`);
              if (jobs.length === 1) throw err;
            }
          },
          this.parallelOptions(server, o),
        );
        result.cancelled = o.cancelled && result.ok + result.failed < jobs.length;
      });
    } catch (err) {
      o.finish(errorMessage(err), 'failed');
      void vscode.window.showErrorMessage(`Download from "${server.name}" failed: ${errorMessage(err)}`, 'Show Details').then((c) => c && this.monitor.reveal());
      return result;
    }
    o.finish(this.summary(result, t0));
    this.report('Download', server, result);
    return result;
  }

  // ---------------------------------------------------------------------------
  // Remote operations linked to local files
  // ---------------------------------------------------------------------------

  async deleteRemoteFor(server: ServerConfig, fsPath: string, wasDir: boolean): Promise<void> {
    const remote = this.mapper.localToRemote(server, fsPath);
    if (!remote || this.mapper.isLocalExcluded(server, fsPath)) return;
    const conn = this.connections.get(server);
    try {
      const entry = await conn.run((c) => c.stat(remote));
      if (!entry) return;
      await conn.run((c) => (entry.type === 'dir' || wasDir ? c.deleteDir(remote) : c.deleteFile(remote)));
      this.state.delete(server.id, remote, true);
      this.cache.invalidatePath(server.id, remote);
      log.info(`[${server.name}] deleted ${remote}`);
    } catch (err) {
      log.error(`[${server.name}] delete failed ${remote}`, err);
      void vscode.window.showErrorMessage(`Failed to delete ${remote} on "${server.name}": ${errorMessage(err)}`);
    }
  }

  async renameRemoteFor(server: ServerConfig, oldFs: string, newFs: string): Promise<void> {
    const from = this.mapper.localToRemote(server, oldFs);
    const to = this.mapper.localToRemote(server, newFs);
    if (!from || !to || this.mapper.isLocalExcluded(server, newFs)) return;
    const conn = this.connections.get(server);
    try {
      const entry = await conn.run((c) => c.stat(from));
      if (!entry) return;
      await conn.run(async (c) => {
        await c.mkdirp(path.posix.dirname(to));
        await c.rename(from, to);
      });
      this.state.rename(server.id, from, to);
      this.cache.invalidatePath(server.id, from);
      this.cache.invalidatePath(server.id, to);
      log.info(`[${server.name}] renamed ${from} → ${to}`);
    } catch (err) {
      log.error(`[${server.name}] rename failed ${from}`, err);
      void vscode.window.showErrorMessage(`Failed to rename ${from} on "${server.name}": ${errorMessage(err)}`);
    }
  }

  async openDiff(server: ServerConfig, local: vscode.Uri, remotePath: string): Promise<void> {
    const name = path.basename(local.fsPath);
    await vscode.commands.executeCommand('vscode.diff', remoteUri(server.id, remotePath), local, `${name} (${server.name} ↔ local)`);
  }

  // ---------------------------------------------------------------------------

  /**
   * Creates the missing remote folders before the transfers, in order and on a single connection:
   * this way parallel connections do not try to create the same folder at once.
   */
  private async prepareRemoteDirs(server: ServerConfig, conn: Connection, op: Operation, jobs: UploadJob[]): Promise<void> {
    const dirs = [...new Set(jobs.map((j) => path.posix.dirname(j.remote)))].sort();
    if (dirs.length > 1) op.setPhase('preparing remote folders...');
    const created = new Set<string>();
    for (const dir of dirs) {
      if (op.cancelled) return;
      try {
        await conn.run(async (c) => {
          // If the parent folder was just created, this one surely does not exist.
          if (!created.has(path.posix.dirname(dir)) && (await c.stat(dir))) return;
          await c.mkdirp(dir);
          created.add(dir);
          op.info(`[${server.name}] created folder ${dir}`);
          if (server.folderPermissions && c.chmod) await c.chmod(dir, parseInt(server.folderPermissions, 8)).catch(() => undefined);
        });
      } catch (err) {
        // Uploads of files in this folder will fail with their own error.
        op.warn(`[${server.name}] cannot create folder ${dir}: ${errorMessage(err)}`);
      }
    }
    if (dirs.length > 1) op.setPhase(undefined);
  }

  private parallelOptions(server: ServerConfig, op: Operation): ParallelOptions<Connection> {
    return {
      stop: () => op.cancelled,
      prepare: (w) => w.open(),
      onWorkerFailed: (_i, err) => op.warn(`[${server.name}] additional connection not available (${errorMessage(err)}): continuing with fewer connections`),
    };
  }

  /** Records that the extension is writing this local file (download), so it is not uploaded automatically. */
  markLocalWrite(fsPath: string): void {
    const now = Date.now();
    this.localWrites.set(fsPath, now);
    if (this.localWrites.size > 2000) for (const [p, t] of this.localWrites) if (now - t > LOCAL_WRITE_WINDOW) this.localWrites.delete(p);
  }

  /** The local file was written by a download in the last few seconds. */
  isOwnLocalWrite(fsPath: string): boolean {
    const t = this.localWrites.get(fsPath);
    if (t === undefined) return false;
    if (Date.now() - t <= LOCAL_WRITE_WINDOW) return true;
    this.localWrites.delete(fsPath);
    return false;
  }

  private display(fsPath: string): string {
    try {
      return this.mapper.relLocal(fsPath) ?? fsPath;
    } catch {
      return fsPath;
    }
  }

  /**
   * Runs an operation showing its progress in the File Transfer panel (opened if the option is on)
   * and in the status bar; if the panel is not opened, progress is also shown in a notification.
   */
  async track<T>(op: Operation, quiet: boolean, fn: () => Promise<T>): Promise<T> {
    const usePanel = vscode.workspace.getConfiguration('boringFtp').get<boolean>('showLogOnTransfer', true);
    if (usePanel && !quiet) void this.monitor.reveal();
    const location = usePanel || quiet ? vscode.ProgressLocation.Window : vscode.ProgressLocation.Notification;
    const title = op.dto.server ? `${op.dto.title} (${op.dto.server})` : op.dto.title;
    return vscode.window.withProgress({ location, title, cancellable: location === vscode.ProgressLocation.Notification }, (progress, token) => {
      op.bind(progress, token);
      return fn();
    });
  }

  private summary(r: TransferResult, t0: number): string {
    const parts = [`${r.ok} ${r.ok === 1 ? 'file' : 'files'} transferred (${formatSize(r.bytes)})`];
    if (r.failed) parts.push(`${r.failed} failed`);
    if (r.cancelled) parts.push('cancelled');
    return `${parts.join(', ')} in ${((Date.now() - t0) / 1000).toFixed(1)} s`;
  }

  private report(kind: string, server: ServerConfig, r: TransferResult): void {
    const parts = [`${r.ok} ${r.ok === 1 ? 'file' : 'files'} (${formatSize(r.bytes)})`];
    if (r.failed) parts.push(`${r.failed} failed`);
    if (r.cancelled) parts.push('cancelled');
    const msg = `${kind} ${kind === 'Upload' ? 'to' : 'from'} "${server.name}": ${parts.join(', ')}`;
    if (r.failed) void vscode.window.showErrorMessage(msg, 'Show Details').then((c) => c && this.monitor.reveal());
    else vscode.window.setStatusBarMessage(`$(check) ${msg}`, 5000);
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
