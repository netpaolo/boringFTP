import SftpClient from 'ssh2-sftp-client';
import { AnyAuthMethod, Client as SshClient, ConnectConfig } from 'ssh2';
import * as path from 'path';
import { Duplex } from 'stream';
import { RemoteClient, RemoteEntry } from './types';

export interface SftpOptions {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: Buffer;
  passphrase?: string;
  agent?: string;
  timeout: number;
  /** Called with the SHA256 (hex) fingerprint of the host key; must return true to accept it. */
  verifyHost: (fingerprint: string) => Promise<boolean>;
  /** Jump hosts to go through, in order (ProxyJump). */
  jumps?: JumpHost[];
}

/** A jump host: authenticates with the SSH agent and/or unencrypted private keys. */
export interface JumpHost {
  host: string;
  port: number;
  username: string;
  privateKeys: Buffer[];
  agent?: string;
  verifyHost: (fingerprint: string) => Promise<boolean>;
}

export class SftpRemoteClient implements RemoteClient {
  private client?: SftpClient;
  private isConnected = false;
  private jumpClients: SshClient[] = [];

  constructor(private readonly opts: SftpOptions) {}

  get connected(): boolean {
    return !!this.client && this.isConnected;
  }

  async connect(): Promise<void> {
    await this.close();
    const noop = () => undefined;
    const c = new SftpClient('boringftp', { error: noop, end: noop, close: noop });
    const markClosed = () => {
      this.isConnected = false;
    };
    c.on('end', markClosed);
    c.on('close', markClosed);
    c.on('error', markClosed);
    let sock: Duplex | undefined;
    try {
      if (this.opts.jumps?.length) sock = await this.openJumps(this.opts.jumps);
    } catch (err) {
      this.closeJumps();
      throw err;
    }
    await c.connect({
      sock,
      host: this.opts.host,
      port: this.opts.port,
      username: this.opts.username,
      password: this.opts.password,
      privateKey: this.opts.privateKey,
      passphrase: this.opts.passphrase,
      agent: this.opts.agent,
      readyTimeout: this.opts.timeout,
      keepaliveInterval: 20000,
      hostHash: 'sha256',
      hostVerifier: (fingerprint: string, callback: (valid: boolean) => void) => {
        this.opts.verifyHost(fingerprint).then(callback, () => callback(false));
      },
    } as unknown as Parameters<SftpClient["connect"]>[0]).catch((err: unknown) => {
      this.closeJumps();
      throw err;
    });
    this.client = c;
    this.isConnected = true;
  }

  /** Connects through the chain of jump hosts and returns the channel to the final server. */
  private async openJumps(jumps: JumpHost[]): Promise<Duplex> {
    let sock: Duplex | undefined;
    for (let i = 0; i < jumps.length; i++) {
      const hop = jumps[i];
      const auth: AnyAuthMethod[] = [];
      if (hop.agent) auth.push({ type: 'agent', username: hop.username, agent: hop.agent });
      for (const key of hop.privateKeys) auth.push({ type: 'publickey', username: hop.username, key });
      if (!auth.length) throw new Error(`Jump host ${hop.host}: no authentication method (start ssh-agent or set an unencrypted key with IdentityFile)`);
      const client = new SshClient();
      this.jumpClients.push(client);
      client.on('close', () => {
        this.isConnected = false;
      });
      await new Promise<void>((resolve, reject) => {
        client.once('ready', resolve);
        client.once('error', (err) => reject(new Error(`Jump host ${hop.host}: ${err.message}`)));
        client.connect({
          host: hop.host,
          port: hop.port,
          username: hop.username,
          sock,
          readyTimeout: this.opts.timeout,
          keepaliveInterval: 20000,
          hostHash: 'sha256',
          hostVerifier: (fingerprint: string, callback: (valid: boolean) => void) => {
            hop.verifyHost(fingerprint).then(callback, () => callback(false));
          },
          authHandler: auth,
        } as unknown as ConnectConfig);
      });
      const next = i + 1 < jumps.length ? jumps[i + 1] : { host: this.opts.host, port: this.opts.port };
      sock = await new Promise<Duplex>((resolve, reject) =>
        client.forwardOut('127.0.0.1', 0, next.host, next.port, (err, stream) =>
          err ? reject(new Error(`Jump host ${hop.host}: cannot reach ${next.host}:${next.port}: ${err.message}`)) : resolve(stream),
        ),
      );
    }
    return sock!;
  }

  private closeJumps(): void {
    for (const c of this.jumpClients.reverse()) c.end();
    this.jumpClients = [];
  }

  private get c(): SftpClient {
    if (!this.client || !this.isConnected) throw new Error('SFTP connection closed');
    return this.client;
  }

  async homeDir(): Promise<string> {
    return this.c.realPath('.');
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = undefined;
    this.isConnected = false;
    if (c) {
      try {
        await c.end();
      } catch {
        /* already closed */
      }
    }
    this.closeJumps();
  }

  async list(dir: string): Promise<RemoteEntry[]> {
    const items = await this.c.list(dir);
    const out: RemoteEntry[] = [];
    for (const i of items) {
      const e: RemoteEntry = {
        name: i.name,
        type: i.type === 'd' ? 'dir' : i.type === 'l' ? 'link' : 'file',
        size: i.size,
        mtime: i.modifyTime,
        permissions: `${i.rights.user}${i.rights.group}${i.rights.other}`,
      };
      if (e.type === 'link') {
        try {
          const st = await this.c.stat(path.posix.join(dir, i.name));
          e.linkIsDir = st.isDirectory;
        } catch {
          e.linkIsDir = false;
        }
      }
      out.push(e);
    }
    return out;
  }

  async stat(p: string): Promise<RemoteEntry | undefined> {
    try {
      const st = await this.c.stat(p);
      return {
        name: path.posix.basename(p) || '/',
        type: st.isDirectory ? 'dir' : 'file',
        size: st.size,
        mtime: st.modifyTime,
      };
    } catch (err) {
      if (isNotFound(err)) return undefined;
      throw err;
    }
  }

  async uploadFile(localPath: string, remotePath: string, onProgress?: (bytes: number) => void): Promise<void> {
    await this.c.fastPut(localPath, remotePath, onProgress ? { step: throttledStep(onProgress) } : undefined);
  }

  async downloadFile(remotePath: string, localPath: string, onProgress?: (bytes: number) => void): Promise<void> {
    await this.c.fastGet(remotePath, localPath, onProgress ? { step: throttledStep(onProgress) } : undefined);
  }

  async readFile(remotePath: string): Promise<Buffer> {
    const data = await this.c.get(remotePath);
    return Buffer.isBuffer(data) ? data : Buffer.from(String(data));
  }

  async writeFile(remotePath: string, data: Buffer): Promise<void> {
    await this.c.put(data, remotePath);
  }

  async mkdirp(dir: string): Promise<void> {
    if (dir === '/' || dir === '') return;
    if (await this.c.exists(dir)) return;
    await this.c.mkdir(dir, true);
  }

  async deleteFile(p: string): Promise<void> {
    await this.c.delete(p);
  }

  async deleteDir(p: string): Promise<void> {
    await this.c.rmdir(p, true);
  }

  async rename(from: string, to: string): Promise<void> {
    await this.c.rename(from, to);
  }

  async setMtime(p: string, mtime: number): Promise<void> {
    const sftp = (this.c as unknown as { sftp?: { utimes(p: string, a: number, m: number, cb: (err?: Error) => void): void } }).sftp;
    if (!sftp) return;
    const secs = Math.floor(mtime / 1000);
    await new Promise<void>((resolve, reject) => sftp.utimes(p, secs, secs, (err) => (err ? reject(err) : resolve())));
  }

  async chmod(p: string, mode: number): Promise<void> {
    await this.c.chmod(p, mode);
  }
}

/** ssh2's "step" callback is called for every chunk: limit updates to one every 200 ms. */
function throttledStep(onProgress: (bytes: number) => void): (total: number, chunk: number, fsize: number) => void {
  let last = 0;
  return (total, _chunk, fsize) => {
    const now = Date.now();
    if (now - last < 200 && total < fsize) return;
    last = now;
    onProgress(total);
  };
}

function isNotFound(err: unknown): boolean {
  const e = err as { code?: unknown; message?: string };
  return e.code === 2 || e.code === 'ENOENT' || /no such file|not exist/i.test(e.message ?? '');
}
