import * as vscode from 'vscode';
import { normalizeRemote } from './config';

export const REMOTE_SCHEME = 'boringftp';

export function remoteUri(serverId: string, remotePath: string): vscode.Uri {
  return vscode.Uri.from({ scheme: REMOTE_SCHEME, authority: serverId, path: normalizeRemote(remotePath) });
}

export function parseRemoteUri(uri: vscode.Uri): { serverId: string; path: string } {
  return { serverId: uri.authority, path: normalizeRemote(uri.path) };
}
