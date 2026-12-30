import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ConfigManager, ServerConfig, defaultPort } from './config';
import { FtpRemoteClient } from './clients/ftpClient';
import { JumpHost, SftpRemoteClient } from './clients/sftpClient';
import { SshHostConfig, defaultSshContext, loadSshConfig, parseProxyJump, resolveSshHost } from './sshConfig';
import { RemoteClient } from './clients/types';
import { errorMessage, log } from './log';

const KNOWN_HOSTS_KEY = 'boringFtp.knownHosts';

/** One connection per server; operations are queued and run one at a time. */
export class Connection {
  private client?: RemoteClient;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer?: NodeJS.Timeout;
  private connecting?: Promise<RemoteClient>;
  /** Additional connections to the same server, used only for parallel transfers. */
  private readonly extra: Connection[] = [];

  constructor(
    public server: ServerConfig,
    private readonly manager: ConnectionManager,
    /** Additional connection: does not update the status shown in the UI. */
    private readonly secondary = false,
  ) {}

  private get label(): string {
    return this.secondary ? `${this.server.name} +` : this.server.name;
  }

  /**
   * Up to n connections to the same server (this one included) to transfer files in parallel.
   * This one connects right away, so credentials and host key are asked only once;
   * the others connect on first use and stay open until the idle disconnect.
   */
  async pool(n: number): Promise<Connection[]> {
    if (n <= 1) return [this];
    await this.open();
    while (this.extra.length < n - 1) this.extra.push(new Connection(this.server, this.manager, true));
    return [this, ...this.extra.slice(0, n - 1)];
  }

  /** Connects (if needed) without running any operation. */
  async open(): Promise<void> {
    await this.run(async () => undefined);
  }

  get connected(): boolean {
    return !!this.client?.connected;
  }

  /** Runs an operation on the client, queued after the previous ones, with automatic reconnection. */
  run<T>(op: (client: RemoteClient) => Promise<T>): Promise<T> {
    const task = this.queue.then(
      () => this.execute(op),
      () => this.execute(op),
    );
    this.queue = task.catch(() => undefined);
    return task;
  }

  private async execute<T>(op: (client: RemoteClient) => Promise<T>): Promise<T> {
    this.clearIdle();
    try {
      const client = await this.ensureConnected();
      try {
        return await op(client);
      } catch (err) {
        if (client.connected && !isConnectionError(err)) throw err;
        log.warn(`[${this.label}] connection lost, reconnecting...`);
        const again = await this.ensureConnected(true);
        return await op(again);
      }
    } finally {
      this.scheduleIdle();
    }
  }

  private async ensureConnected(force = false): Promise<RemoteClient> {
    if (!force && this.client?.connected) return this.client;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      await this.client?.close().catch(() => undefined);
      this.client = undefined;
      const client = await this.manager.createClient(this.server);
      const t0 = Date.now();
      log.info(`[${this.label}] connecting to ${this.server.host}...`);
      try {
        await client.connect();
      } catch (err) {
        if (isAuthError(err)) {
          this.manager.config.forgetSessionSecret(this.server.id, 'password');
          this.manager.config.forgetSessionSecret(this.server.id, 'passphrase');
        }
        log.error(`[${this.label}] connection failed`, err);
        throw new Error(`Unable to connect to ${this.server.name}: ${errorMessage(err)}`);
      }
      log.info(`[${this.label}] connected (${Date.now() - t0} ms)`);
      this.client = client;
      if (!this.secondary) this.manager.fireChange();
      return client;
    })();
    try {
      return await this.connecting;
    } finally {
      this.connecting = undefined;
    }
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private scheduleIdle(): void {
    this.clearIdle();
    const secs = vscode.workspace.getConfiguration('boringFtp').get<number>('idleDisconnectSeconds', 300);
    if (secs > 0) this.idleTimer = setTimeout(() => void this.close(), secs * 1000);
  }

  async close(): Promise<void> {
    this.clearIdle();
    const c = this.client;
    this.client = undefined;
    await Promise.all(this.extra.map((e) => e.close()));
    if (c) {
      await c.close().catch(() => undefined);
      log.info(`[${this.label}] disconnected`);
      if (!this.secondary) this.manager.fireChange();
    }
  }
}

export class ConnectionManager implements vscode.Disposable {
  private readonly connections = new Map<string, Connection>();
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;

  constructor(
    readonly config: ConfigManager,
    private readonly context: vscode.ExtensionContext,
  ) {
    config.onDidChange(() => {
      // Close the connections of removed or changed servers.
      for (const [id, conn] of this.connections) {
        const s = config.getServer(id);
        if (!s || JSON.stringify(s) !== JSON.stringify(conn.server)) {
          void conn.close();
          this.connections.delete(id);
        }
      }
    });
  }

  fireChange(): void {
    this.emitter.fire();
  }

  get(server: ServerConfig): Connection {
    let c = this.connections.get(server.id);
    if (!c) {
      c = new Connection(server, this);
      this.connections.set(server.id, c);
    }
    return c;
  }

  isConnected(serverId: string): boolean {
    return !!this.connections.get(serverId)?.connected;
  }

  async disconnect(serverId: string): Promise<void> {
    await this.connections.get(serverId)?.close();
  }

  async disconnectAll(): Promise<void> {
    await Promise.all([...this.connections.values()].map((c) => c.close()));
  }

  /** Creates (without connecting) a client for the server, asking for missing credentials. */
  async createClient(server: ServerConfig, overridePassword?: string): Promise<RemoteClient> {
    const port = server.port || defaultPort(server);
    const timeout = server.timeout || 30000;
    if (!server.host) throw new Error(`Server "${server.name}": host not configured`);

    if (server.type === 'sftp') {
      const ssh = this.sshConfigFor(server);
      // A port other than 22 set on the server wins; otherwise the one from ~/.ssh/config applies.
      const sshPort = server.port && server.port !== 22 ? server.port : ssh?.port ?? port;
      const username = server.username || ssh?.user || defaultSshContext().localUser;
      const method = server.authMethod ?? 'password';
      let password: string | undefined;
      let privateKey: Buffer | undefined;
      let passphrase: string | undefined;
      let agent: string | undefined;
      if (method === 'password') {
        password = overridePassword ?? (await this.resolveSecret(server, 'password'));
      } else if (method === 'privateKey') {
        const keyPath = server.privateKeyPath ? expandHome(server.privateKeyPath) : await firstExisting(ssh?.identityFiles ?? []);
        if (!keyPath) {
          throw new Error(
            ssh?.identityFiles.length
              ? `Server "${server.name}": none of the keys listed in ~/.ssh/config (IdentityFile) exists`
              : `Server "${server.name}": private key path not configured`,
          );
        }
        privateKey = await fs.readFile(keyPath);
        if (isEncryptedKey(privateKey)) {
          passphrase = overridePassword ?? (await this.resolveSecret(server, 'passphrase'));
        }
      } else {
        agent = sshAgent();
        if (!agent) throw new Error('SSH agent not available (SSH_AUTH_SOCK not set)');
      }
      if (ssh?.proxyCommand && !ssh.proxyJump) log.warn(`[${server.name}] ~/.ssh/config: ProxyCommand is not supported and is ignored`);
      const jumps = ssh?.proxyJump ? await this.jumpHosts(server, ssh.proxyJump) : undefined;
      return new SftpRemoteClient({
        host: ssh?.hostName ?? server.host,
        port: sshPort,
        username,
        password,
        privateKey,
        passphrase,
        agent,
        timeout,
        jumps,
        verifyHost: (fp) => this.verifyHost(`${server.host}:${sshPort}`, fp),
      });
    }

    const password = server.username && server.username !== 'anonymous' ? overridePassword ?? (await this.resolveSecret(server, 'password')) : 'guest';
    return new FtpRemoteClient({
      host: server.host,
      port,
      user: server.username || 'anonymous',
      password: password ?? '',
      secure: server.type === 'ftps' ? (server.ftpsMode === 'implicit' ? 'implicit' : true) : false,
      rejectUnauthorized: !server.ignoreCertificateErrors,
      timeout,
    });
  }

  private async resolveSecret(server: ServerConfig, kind: 'password' | 'passphrase'): Promise<string> {
    const stored = await this.config.getSecret(server, kind);
    if (stored !== undefined) return stored;
    if (kind === 'password' && server.password) return server.password;
    return this.promptSecret(server, kind);
  }

  private async promptSecret(server: ServerConfig, kind: 'password' | 'passphrase'): Promise<string> {
    const value = await vscode.window.showInputBox({
      title: `${server.name} — ${kind === 'password' ? 'Password' : 'Private key passphrase'}`,
      prompt: `${kind === 'password' ? 'Password' : 'Passphrase'} for ${server.username}@${server.host}`,
      password: true,
      ignoreFocusOut: true,
    });
    if (value === undefined) throw new Error('Operation cancelled: no credentials entered');
    const save = await vscode.window.showQuickPick(['Remember (VS Code Secret Storage)', 'This session only'], {
      title: `Save the ${kind === 'password' ? 'password' : 'passphrase'}?`,
      ignoreFocusOut: true,
    });
    await this.config.setSecret(server, kind, value, save?.startsWith('Remember') ?? false);
    return value;
  }

  /** ~/.ssh/config options for the server host, if reading it is enabled and a Host block applies to it. */
  private sshConfigFor(server: ServerConfig): SshHostConfig | undefined {
    if (!vscode.workspace.getConfiguration('boringFtp').get<boolean>('useSshConfig', true)) return undefined;
    let blocks;
    try {
      blocks = loadSshConfig();
    } catch (err) {
      log.warn(`~/.ssh/config is not readable: ${errorMessage(err)}`);
      return undefined;
    }
    if (!blocks) return undefined;
    const cfg = resolveSshHost(blocks, server.host, defaultSshContext());
    const used: string[] = [];
    if (cfg.hostName) used.push(`HostName ${cfg.hostName}`);
    if (cfg.port) used.push(`Port ${cfg.port}`);
    if (cfg.user && !server.username) used.push(`User ${cfg.user}`);
    if (cfg.proxyJump) used.push(`ProxyJump ${cfg.proxyJump}`);
    if (used.length) log.info(`[${server.name}] ~/.ssh/config: ${used.join(', ')}`);
    return cfg;
  }

  /** Resolves the ProxyJump jump hosts (each one through ~/.ssh/config too) with their credentials. */
  private async jumpHosts(server: ServerConfig, spec: string): Promise<JumpHost[]> {
    const blocks = loadSshConfig() ?? [];
    const ctx = defaultSshContext();
    const agent = sshAgent();
    const out: JumpHost[] = [];
    for (const j of parseProxyJump(spec)) {
      const cfg = resolveSshHost(blocks, j.host, ctx);
      const host = cfg.hostName ?? j.host;
      const port = j.port ?? cfg.port ?? 22;
      const keyFiles = cfg.identityFiles.length ? cfg.identityFiles : DEFAULT_IDENTITY_FILES.map((f) => path.join(ctx.home, '.ssh', f));
      const privateKeys: Buffer[] = [];
      for (const f of keyFiles) {
        const key = await fs.readFile(f).catch(() => undefined);
        if (!key) continue;
        if (isEncryptedKey(key)) log.warn(`[${server.name}] jump host ${j.host}: key ${f} is encrypted and is skipped (load it into ssh-agent)`);
        else privateKeys.push(key);
      }
      out.push({
        host,
        port,
        username: j.user ?? cfg.user ?? ctx.localUser,
        privateKeys,
        agent,
        verifyHost: (fp) => this.verifyHost(`${j.host}:${port}`, fp),
      });
    }
    return out;
  }

  /** Checks the host key fingerprint; "key" is "host:port". */
  private async verifyHost(key: string, fingerprint: string): Promise<boolean> {
    const known = this.context.globalState.get<Record<string, string>>(KNOWN_HOSTS_KEY, {});
    const fp = 'SHA256:' + Buffer.from(fingerprint, 'hex').toString('base64').replace(/=+$/, '');
    if (known[key] === fingerprint) return true;
    const changed = !!known[key];
    const msg = changed
      ? `WARNING: the host key of ${key} has CHANGED!\nNew fingerprint: ${fp}\nThis could be a man-in-the-middle attack. Accept anyway?`
      : `Unknown host ${key}.\nKey fingerprint: ${fp}\nAccept and remember this host?`;
    const choice = await vscode.window.showWarningMessage(msg, { modal: true }, 'Accept');
    if (choice !== 'Accept') return false;
    known[key] = fingerprint;
    await this.context.globalState.update(KNOWN_HOSTS_KEY, known);
    return true;
  }

  dispose(): void {
    void this.disconnectAll();
    this.emitter.dispose();
  }
}

const DEFAULT_IDENTITY_FILES = ['id_ed25519', 'id_ecdsa', 'id_rsa'];

function expandHome(p: string): string {
  return p.replace(/^~(?=$|[\\/])/, os.homedir());
}

function sshAgent(): string | undefined {
  return process.platform === 'win32' ? 'pageant' : process.env.SSH_AUTH_SOCK || undefined;
}

async function firstExisting(files: string[]): Promise<string | undefined> {
  for (const f of files) {
    if (await fs.access(f).then(() => true, () => false)) return f;
  }
  return undefined;
}

function isEncryptedKey(key: Buffer): boolean {
  const s = key.toString('utf8');
  if (/Proc-Type: 4,ENCRYPTED|BEGIN ENCRYPTED PRIVATE KEY/.test(s)) return true;
  const m = /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]*?)-----END/.exec(s);
  if (m) {
    try {
      const raw = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
      // "openssh-key-v1\0" + string ciphername
      const off = 15;
      const len = raw.readUInt32BE(off);
      return raw.toString('utf8', off + 4, off + 4 + len) !== 'none';
    } catch {
      return false;
    }
  }
  return false;
}

function isConnectionError(err: unknown): boolean {
  const msg = errorMessage(err);
  const code = (err as { code?: unknown }).code;
  return (
    /closed|ECONNRESET|EPIPE|ETIMEDOUT|not connected|No SFTP connection|socket|421|timeout/i.test(msg) ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 421
  );
}

function isAuthError(err: unknown): boolean {
  const msg = errorMessage(err);
  const code = (err as { code?: unknown }).code;
  return code === 530 || /authentication|login incorrect|530|passphrase|decrypt/i.test(msg);
}
