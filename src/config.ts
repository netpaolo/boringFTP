import * as vscode from 'vscode';
import * as path from 'path';
import { normalizeLocalRel, normalizeRemote } from './paths';

export { normalizeLocalRel, normalizeRemote };

export type ServerType = 'ftp' | 'ftps' | 'sftp';
export type AuthMethod = 'password' | 'privateKey' | 'agent';
export type AutoUploadMode = 'never' | 'always' | 'explicit';

export interface Mapping {
  /** Local path, relative to the workspace folder ("" = project root). */
  localPath: string;
  /** Deployment path, relative to the server root path ("/" = root path). */
  deploymentPath: string;
}

export interface ServerConfig {
  id: string;
  name: string;
  type: ServerType;
  host: string;
  port?: number;
  username: string;
  /** Not recommended: prefer the password saved in VS Code's Secret Storage. */
  password?: string;
  authMethod?: AuthMethod;
  privateKeyPath?: string;
  /** FTPS: "explicit" (AUTH TLS) or "implicit" (port 990). */
  ftpsMode?: 'explicit' | 'implicit';
  /** FTPS: accept invalid / self-signed certificates. */
  ignoreCertificateErrors?: boolean;
  /** Root path on the server (e.g. /var/www). */
  rootPath: string;
  /** Web URL matching the root path, for "Open in Browser". */
  webUrl?: string;
  mappings: Mapping[];
  /** Excluded local paths (relative to the workspace, globs allowed). */
  excludedLocalPaths?: string[];
  /** Excluded remote paths (absolute or relative to the root path, globs allowed). */
  excludedRemotePaths?: string[];
  /** Connection timeout in ms. */
  timeout?: number;
  /** Preserve the modification time of downloaded local files (on SFTP for uploads too). */
  preserveTimestamps?: boolean;
  /** Permissions to apply to uploaded files (SFTP), e.g. "644". */
  filePermissions?: string;
  /** Permissions to apply to created folders (SFTP), e.g. "755". */
  folderPermissions?: string;
  /** Simultaneous connections used to transfer several files (1 = one file at a time). */
  parallelTransfers?: number;
}

export interface DeploymentConfig {
  defaultServer?: string;
  uploadOnSave: AutoUploadMode;
  /** With automatic upload set to "Always": also upload files changed outside VS Code (git, builds, terminal). */
  uploadExternalChanges: boolean;
  /** Warn if someone else changed the remote file since the last transfer. */
  warnOnRemoteChange: boolean;
  /** Delete the remote file when the local file is deleted. */
  deleteRemoteOnLocalDelete: boolean;
  /** Rename the remote file when the local file is renamed. */
  renameRemoteOnLocalRename: boolean;
  /** Ask for confirmation before overwriting local files while downloading folders. */
  confirmDownloadOverwrite: boolean;
  servers: ServerConfig[];
}

export const DEFAULT_EXCLUDES = ['.git', '.svn', '.hg', '.idea', '.vscode', 'node_modules', '.DS_Store'];

export function defaultConfig(): DeploymentConfig {
  return {
    uploadOnSave: 'never',
    uploadExternalChanges: false,
    warnOnRemoteChange: true,
    deleteRemoteOnLocalDelete: false,
    renameRemoteOnLocalRename: false,
    confirmDownloadOverwrite: true,
    servers: [],
  };
}

export function newServerId(): string {
  return 'srv-' + Math.random().toString(36).slice(2, 10);
}

export function newServer(name = 'New Server'): ServerConfig {
  return {
    id: newServerId(),
    name,
    type: 'sftp',
    host: '',
    port: 22,
    username: '',
    authMethod: 'password',
    rootPath: '/',
    mappings: [{ localPath: '', deploymentPath: '/' }],
    excludedLocalPaths: [...DEFAULT_EXCLUDES],
    excludedRemotePaths: [],
    preserveTimestamps: true,
  };
}

export const DEFAULT_PARALLEL_TRANSFERS = 4;
export const MAX_PARALLEL_TRANSFERS = 10;

/** Number of connections to use for transfers to the server. */
export function parallelTransfers(s: ServerConfig): number {
  const n = Math.floor(s.parallelTransfers ?? DEFAULT_PARALLEL_TRANSFERS);
  return Number.isFinite(n) ? Math.min(MAX_PARALLEL_TRANSFERS, Math.max(1, n)) : DEFAULT_PARALLEL_TRANSFERS;
}

export function defaultPort(s: Pick<ServerConfig, 'type' | 'ftpsMode'>): number {
  if (s.type === 'sftp') return 22;
  if (s.type === 'ftps' && s.ftpsMode === 'implicit') return 990;
  return 21;
}

export function serverLabel(s: ServerConfig): string {
  return `${s.name} (${s.type.toUpperCase()} ${s.username ? s.username + '@' : ''}${s.host})`;
}

export type SecretKind = 'password' | 'passphrase';

interface StoredSecret {
  value: string;
  /** Identifies the server the secret belongs to (see secretBinding). */
  binding: string;
}

/** The data of the server a secret is bound to: if they change, the secret is not used. */
function secretBinding(s: ServerConfig, kind: SecretKind): string {
  const parts: unknown[] = [s.type, s.host.trim().toLowerCase(), s.port || defaultPort(s), s.username];
  if (kind === 'passphrase') parts.push(s.privateKeyPath ?? '');
  return JSON.stringify(parts);
}

/** Secrets in the old format (plain string) are not bound to a server and are ignored. */
function parseStoredSecret(raw: string): StoredSecret | undefined {
  try {
    const v = JSON.parse(raw) as Partial<StoredSecret>;
    if (v && typeof v.value === 'string' && typeof v.binding === 'string') return { value: v.value, binding: v.binding };
  } catch {
    // vecchio formato
  }
  return undefined;
}

/**
 * Loads/saves the deployment configuration from the workspace JSON file
 * and manages credentials in the Secret Storage.
 */
export class ConfigManager implements vscode.Disposable {
  private config: DeploymentConfig = defaultConfig();
  private readonly emitter = new vscode.EventEmitter<DeploymentConfig>();
  readonly onDidChange = this.emitter.event;
  private watcher?: vscode.FileSystemWatcher;
  private readonly disposables: vscode.Disposable[] = [];
  private sessionSecrets = new Map<string, StoredSecret>();
  private selfWriteUntil = 0;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.disposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.init()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('boringFtp.configFile')) this.init();
      }),
    );
  }

  get workspaceRoot(): vscode.Uri | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri;
  }

  get configUri(): vscode.Uri | undefined {
    const root = this.workspaceRoot;
    if (!root) return undefined;
    const rel = vscode.workspace.getConfiguration('boringFtp').get<string>('configFile', '.vscode/deployment.json');
    return vscode.Uri.joinPath(root, rel);
  }

  get current(): DeploymentConfig {
    return this.config;
  }

  get servers(): ServerConfig[] {
    return this.config.servers;
  }

  get defaultServer(): ServerConfig | undefined {
    const s = this.config.servers;
    return s.find((x) => x.id === this.config.defaultServer || x.name === this.config.defaultServer);
  }

  getServer(idOrName: string): ServerConfig | undefined {
    return this.config.servers.find((s) => s.id === idOrName) ?? this.config.servers.find((s) => s.name === idOrName);
  }

  async init(): Promise<void> {
    this.watcher?.dispose();
    const uri = this.configUri;
    if (uri && this.workspaceRoot) {
      const rel = path.posix.relative(this.workspaceRoot.path, uri.path);
      this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.workspaceRoot, rel));
      const reload = () => {
        if (Date.now() > this.selfWriteUntil) void this.load();
      };
      this.watcher.onDidChange(reload);
      this.watcher.onDidCreate(reload);
      this.watcher.onDidDelete(reload);
    }
    await this.load();
  }

  async load(): Promise<void> {
    const uri = this.configUri;
    let cfg = defaultConfig();
    if (uri) {
      try {
        const raw = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
        const parsed = JSON.parse(stripJsonComments(raw)) as Partial<DeploymentConfig>;
        cfg = normalize(parsed);
      } catch (err) {
        if (!(err instanceof vscode.FileSystemError) || err.code !== 'FileNotFound') {
          void vscode.window.showErrorMessage(`Deployment: invalid configuration (${uri.fsPath}): ${(err as Error).message}`);
        }
      }
    }
    this.config = cfg;
    await this.updateContext();
    this.emitter.fire(cfg);
  }

  async save(cfg: DeploymentConfig): Promise<void> {
    const uri = this.configUri;
    if (!uri) throw new Error('Open a folder or a workspace to configure deployment.');
    const normalized = normalize(cfg);
    // Passwords are never written to the file if they are in the Secret Storage.
    const json = JSON.stringify(normalized, null, 2) + '\n';
    this.selfWriteUntil = Date.now() + 1500;
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
    await vscode.workspace.fs.writeFile(uri, Buffer.from(json, 'utf8'));
    this.config = normalized;
    await this.updateContext();
    this.emitter.fire(normalized);
  }

  async update(mutator: (cfg: DeploymentConfig) => void): Promise<void> {
    const copy = JSON.parse(JSON.stringify(this.config)) as DeploymentConfig;
    mutator(copy);
    await this.save(copy);
  }

  private async updateContext(): Promise<void> {
    await vscode.commands.executeCommand('setContext', 'boringFtp.hasServers', this.config.servers.length > 0);
    await vscode.commands.executeCommand('setContext', 'boringFtp.hasDefaultServer', !!this.defaultServer);
  }

  // ---- Secret storage -------------------------------------------------------
  //
  // The Secret Storage is shared by all workspaces, while the server id comes
  // from the project's deployment.json (which may be someone else's). Each
  // secret is therefore saved together with the server it belongs to
  // (type, host, port, user) and used only if these match: a project
  // that reuses another server's id does not get its password.

  private secretKey(serverId: string, kind: SecretKind): string {
    return `boringFtp.${kind}.${serverId}`;
  }

  private async readStored(serverId: string, kind: SecretKind): Promise<StoredSecret | undefined> {
    const raw = await this.context.secrets.get(this.secretKey(serverId, kind));
    return raw ? parseStoredSecret(raw) : undefined;
  }

  async getSecret(server: ServerConfig, kind: SecretKind): Promise<string | undefined> {
    const key = this.secretKey(server.id, kind);
    const binding = secretBinding(server, kind);
    const session = this.sessionSecrets.get(key);
    if (session) return session.binding === binding ? session.value : undefined;
    const stored = await this.readStored(server.id, kind);
    return stored && stored.binding === binding ? stored.value : undefined;
  }

  async hasStoredSecret(server: ServerConfig, kind: SecretKind): Promise<boolean> {
    const stored = await this.readStored(server.id, kind);
    return !!stored && stored.binding === secretBinding(server, kind);
  }

  async setSecret(server: ServerConfig, kind: SecretKind, value: string | undefined, persist = true): Promise<void> {
    const key = this.secretKey(server.id, kind);
    if (!value) return this.deleteSecret(server, kind);
    const entry: StoredSecret = { value, binding: secretBinding(server, kind) };
    if (persist) {
      this.sessionSecrets.delete(key);
      await this.context.secrets.store(key, JSON.stringify(entry));
    } else {
      this.sessionSecrets.set(key, entry);
    }
  }

  /**
   * Deletes the server's secret. The saved one is removed only if
   * it belongs to this server, so as not to delete the password of a different
   * server with the same id in another workspace.
   */
  async deleteSecret(server: ServerConfig, kind: SecretKind): Promise<void> {
    const key = this.secretKey(server.id, kind);
    this.sessionSecrets.delete(key);
    const stored = await this.readStored(server.id, kind);
    if (stored && stored.binding === secretBinding(server, kind)) await this.context.secrets.delete(key);
  }

  forgetSessionSecret(serverId: string, kind: SecretKind): void {
    this.sessionSecrets.delete(this.secretKey(serverId, kind));
  }

  dispose(): void {
    this.watcher?.dispose();
    this.emitter.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}

function normalize(p: Partial<DeploymentConfig>): DeploymentConfig {
  const d = defaultConfig();
  const servers = Array.isArray(p.servers) ? p.servers : [];
  const seen = new Set<string>();
  return {
    defaultServer: p.defaultServer || undefined,
    uploadOnSave: (['never', 'always', 'explicit'] as const).includes(p.uploadOnSave as AutoUploadMode) ? (p.uploadOnSave as AutoUploadMode) : d.uploadOnSave,
    uploadExternalChanges: p.uploadExternalChanges ?? d.uploadExternalChanges,
    warnOnRemoteChange: p.warnOnRemoteChange ?? d.warnOnRemoteChange,
    deleteRemoteOnLocalDelete: p.deleteRemoteOnLocalDelete ?? d.deleteRemoteOnLocalDelete,
    renameRemoteOnLocalRename: p.renameRemoteOnLocalRename ?? d.renameRemoteOnLocalRename,
    confirmDownloadOverwrite: p.confirmDownloadOverwrite ?? d.confirmDownloadOverwrite,
    servers: servers.map((s) => {
      let id = s.id && !seen.has(s.id) ? s.id : newServerId();
      id = id.toLowerCase().replace(/[^a-z0-9-]/g, '-');
      seen.add(id);
      const type: ServerType = (['ftp', 'ftps', 'sftp'] as const).includes(s.type) ? s.type : 'ftp';
      const out: ServerConfig = {
        ...s,
        id,
        name: s.name || s.host || id,
        type,
        host: s.host || '',
        username: s.username || '',
        authMethod: s.authMethod ?? 'password',
        rootPath: normalizeRemote(s.rootPath || '/'),
        mappings:
          Array.isArray(s.mappings) && s.mappings.length
            ? s.mappings.map((m) => ({ localPath: normalizeLocalRel(m.localPath), deploymentPath: normalizeRemote(m.deploymentPath || '/') }))
            : [{ localPath: '', deploymentPath: '/' }],
        excludedLocalPaths: (s.excludedLocalPaths ?? []).filter(Boolean),
        excludedRemotePaths: (s.excludedRemotePaths ?? []).filter(Boolean),
      };
      if (!out.port) delete out.port;
      if (!out.password) delete out.password;
      return out;
    }),
  };
}

/** Strips // and /* *\/ comments outside strings (the file is JSONC). */
function stripJsonComments(s: string): string {
  let out = '';
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const n = s[i + 1];
    if (inStr) {
      out += c;
      if (c === '\\') {
        out += n ?? '';
        i++;
      } else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === '/' && n === '/') {
      while (i < s.length && s[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && n === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++;
      i++;
    } else out += c;
  }
  // virgole finali
  return out.replace(/,(\s*[}\]])/g, '$1');
}
