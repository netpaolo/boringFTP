export type RemoteEntryType = 'file' | 'dir' | 'link';

export interface RemoteEntry {
  name: string;
  type: RemoteEntryType;
  size: number;
  /** Epoch milliseconds, 0 if unknown. */
  mtime: number;
  /** Permissions as text, if available. */
  permissions?: string;
  /** For symbolic links: true if they point to a folder (when it can be determined). */
  linkIsDir?: boolean;
}

export interface RemoteClient {
  readonly connected: boolean;
  connect(): Promise<void>;
  close(): Promise<void>;
  list(dir: string): Promise<RemoteEntry[]>;
  /** undefined if the path does not exist. */
  stat(p: string): Promise<RemoteEntry | undefined>;
  /** onProgress receives the bytes transferred so far for the current file. */
  uploadFile(localPath: string, remotePath: string, onProgress?: (bytes: number) => void): Promise<void>;
  downloadFile(remotePath: string, localPath: string, onProgress?: (bytes: number) => void): Promise<void>;
  readFile(remotePath: string): Promise<Buffer>;
  writeFile(remotePath: string, data: Buffer): Promise<void>;
  mkdirp(dir: string): Promise<void>;
  deleteFile(p: string): Promise<void>;
  deleteDir(p: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Sets the modification time (if supported). */
  /** User's home folder on the server (where they land after login). */
  homeDir(): Promise<string>;
  setMtime?(p: string, mtime: number): Promise<void>;
  chmod?(p: string, mode: number): Promise<void>;
}

export class RemoteNotFoundError extends Error {
  constructor(p: string) {
    super(`Remote path not found: ${p}`);
  }
}
