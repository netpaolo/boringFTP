import * as ftp from 'basic-ftp';
import * as path from 'path';
import { PassThrough, Readable, Writable } from 'stream';
import { RemoteClient, RemoteEntry } from './types';

export interface FtpOptions {
  host: string;
  port: number;
  user: string;
  password: string;
  secure: boolean | 'implicit';
  rejectUnauthorized: boolean;
  timeout: number;
}

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

/** Parses LIST dates such as "Dec 03 08:00", "Dec 03 2024" or "12-03-24 08:00AM". */
function parseRawDate(raw: string): number {
  if (!raw) return 0;
  let m = /^([A-Za-z]{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (m) {
    const now = new Date();
    const month = MONTHS[m[1].toLowerCase()] ?? 0;
    const d = new Date(now.getFullYear(), month, +m[2], +m[3], +m[4]);
    // Dates without a year are relative to the last 6 months.
    if (d.getTime() > now.getTime() + 86400000) d.setFullYear(d.getFullYear() - 1);
    return d.getTime();
  }
  m = /^([A-Za-z]{3})\s+(\d{1,2})\s+(\d{4})$/.exec(raw.trim());
  if (m) return new Date(+m[3], MONTHS[m[1].toLowerCase()] ?? 0, +m[2]).getTime();
  m = /^(\d{2})-(\d{2})-(\d{2,4})\s+(\d{1,2}):(\d{2})(AM|PM)?$/i.exec(raw.trim());
  if (m) {
    let year = +m[3];
    if (year < 100) year += year < 70 ? 2000 : 1900;
    let h = +m[4];
    if (m[6]?.toUpperCase() === 'PM' && h < 12) h += 12;
    if (m[6]?.toUpperCase() === 'AM' && h === 12) h = 0;
    return new Date(year, +m[1] - 1, +m[2], h, +m[5]).getTime();
  }
  const t = Date.parse(raw);
  return isNaN(t) ? 0 : t;
}

function permString(info: ftp.FileInfo): string | undefined {
  const p = info.permissions;
  if (!p) return undefined;
  return `${p.user}${p.group}${p.world}`;
}

function toEntry(info: ftp.FileInfo): RemoteEntry {
  const type = info.isDirectory ? 'dir' : info.isSymbolicLink ? 'link' : 'file';
  return {
    name: info.name,
    type,
    size: info.size,
    mtime: info.modifiedAt ? info.modifiedAt.getTime() : parseRawDate(info.rawModifiedAt),
    permissions: permString(info),
  };
}

export class FtpRemoteClient implements RemoteClient {
  private client?: ftp.Client;
  private home?: string;

  constructor(private readonly opts: FtpOptions) {}

  get connected(): boolean {
    return !!this.client && !this.client.closed;
  }

  async connect(): Promise<void> {
    this.client?.close();
    const c = new ftp.Client(this.opts.timeout);
    c.ftp.verbose = false;
    await c.access({
      host: this.opts.host,
      port: this.opts.port,
      user: this.opts.user,
      password: this.opts.password,
      secure: this.opts.secure,
      secureOptions: this.opts.secure ? { rejectUnauthorized: this.opts.rejectUnauthorized, servername: this.opts.host } : undefined,
    });
    this.client = c;
    this.home = await c.pwd().catch(() => undefined);
  }

  private get c(): ftp.Client {
    if (!this.client || this.client.closed) throw new Error('FTP connection closed');
    return this.client;
  }

  async homeDir(): Promise<string> {
    // Must be read before any folder change: right after login.
    return this.home ?? (await this.c.pwd());
  }

  async close(): Promise<void> {
    this.client?.close();
    this.client = undefined;
  }

  async list(dir: string): Promise<RemoteEntry[]> {
    const items = await this.c.list(dir);
    const entries = items.filter((i) => i.name !== '.' && i.name !== '..').map(toEntry);
    // Find out whether links point to folders by trying to enter them.
    for (const e of entries.filter((x) => x.type === 'link')) {
      try {
        await this.c.cd(path.posix.join(dir, e.name));
        e.linkIsDir = true;
      } catch {
        e.linkIsDir = false;
      }
    }
    if (entries.some((x) => x.type === 'link')) await this.c.cd('/').catch(() => undefined);
    return entries;
  }

  async stat(p: string): Promise<RemoteEntry | undefined> {
    if (p === '/' || p === '') return { name: '/', type: 'dir', size: 0, mtime: 0 };
    const parent = path.posix.dirname(p);
    const name = path.posix.basename(p);
    let items: ftp.FileInfo[] = [];
    try {
      items = await this.c.list(parent);
    } catch (err) {
      // FTP code 4xx/5xx (550, 450, 451...): the parent folder cannot be listed, try SIZE/CWD.
      if (!isFtpReplyError(err)) throw err;
    }
    const found = items.find((i) => i.name === name);
    if (found) {
      const e = toEntry(found);
      if (e.type === 'link') {
        try {
          await this.c.cd(p);
          e.linkIsDir = true;
          await this.c.cd('/').catch(() => undefined);
        } catch {
          e.linkIsDir = false;
        }
      }
      return e;
    }
    // Some servers hide "dot" files: try SIZE / CWD.
    try {
      const size = await this.c.size(p);
      let mtime = 0;
      try {
        mtime = (await this.c.lastMod(p)).getTime();
      } catch {
        /* MDTM not supported */
      }
      return { name, type: 'file', size, mtime };
    } catch {
      try {
        await this.c.cd(p);
        await this.c.cd('/').catch(() => undefined);
        return { name, type: 'dir', size: 0, mtime: 0 };
      } catch {
        return undefined;
      }
    }
  }

  async uploadFile(localPath: string, remotePath: string, onProgress?: (bytes: number) => void): Promise<void> {
    await this.tracked(onProgress, (c) => c.uploadFrom(localPath, remotePath));
  }

  async downloadFile(remotePath: string, localPath: string, onProgress?: (bytes: number) => void): Promise<void> {
    await this.tracked(onProgress, (c) => c.downloadTo(localPath, remotePath));
  }

  private async tracked<T>(onProgress: ((bytes: number) => void) | undefined, fn: (c: ftp.Client) => Promise<T>): Promise<T> {
    const c = this.c;
    if (!onProgress) return fn(c);
    c.trackProgress((info) => onProgress(info.bytes));
    try {
      return await fn(c);
    } finally {
      c.trackProgress();
    }
  }

  async readFile(remotePath: string): Promise<Buffer> {
    const chunks: Buffer[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(Buffer.from(chunk));
        cb();
      },
    });
    await this.c.downloadTo(sink, remotePath);
    return Buffer.concat(chunks);
  }

  async writeFile(remotePath: string, data: Buffer): Promise<void> {
    const src = new PassThrough();
    src.end(data);
    await this.c.uploadFrom(src as Readable, remotePath);
  }

  async mkdirp(dir: string): Promise<void> {
    if (dir === '/' || dir === '') return;
    await this.c.ensureDir(dir);
    await this.c.cd('/').catch(() => undefined);
  }

  async deleteFile(p: string): Promise<void> {
    await this.c.remove(p);
  }

  async deleteDir(p: string): Promise<void> {
    await this.c.removeDir(p);
    await this.c.cd('/').catch(() => undefined);
  }

  async rename(from: string, to: string): Promise<void> {
    await this.c.rename(from, to);
  }

  async setMtime(p: string, mtime: number): Promise<void> {
    const d = new Date(mtime);
    const pad = (n: number, l = 2) => String(n).padStart(l, '0');
    const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
    await this.c.send(`MFMT ${stamp} ${p}`);
  }

  async chmod(p: string, mode: number): Promise<void> {
    await this.c.send(`SITE CHMOD ${mode.toString(8)} ${p}`);
  }
}

function isFtpReplyError(err: unknown): boolean {
  const code = (err as { code?: unknown }).code;
  return typeof code === 'number' && code >= 400 && code < 600;
}
