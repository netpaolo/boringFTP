import * as path from 'path';
import { minimatch } from 'minimatch';
import type { Mapping, ServerConfig } from './config';
import { normalizeRemote } from './paths';

/**
 * Translates local paths to remote ones (and back) according to the server mappings.
 */
export class PathMapper {
  constructor(private readonly workspaceRoot: string) {}

  /** POSIX path relative to the workspace, undefined if the file is outside the workspace. */
  relLocal(fsPath: string): string | undefined {
    const rel = path.relative(this.workspaceRoot, fsPath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
    return rel.split(path.sep).join('/');
  }

  absLocal(rel: string): string {
    return path.join(this.workspaceRoot, ...rel.split('/').filter(Boolean));
  }

  static mappingRemoteRoot(server: ServerConfig, m: Mapping): string {
    return normalizeRemote(path.posix.join(server.rootPath || '/', m.deploymentPath || '/'));
  }

  private findLocalMapping(server: ServerConfig, rel: string): Mapping | undefined {
    let best: Mapping | undefined;
    for (const m of server.mappings) {
      const lp = m.localPath;
      if (lp === '' || rel === lp || rel.startsWith(lp + '/')) {
        if (!best || lp.length > best.localPath.length) best = m;
      }
    }
    return best;
  }

  localToRemote(server: ServerConfig, fsPath: string): string | undefined {
    const rel = this.relLocal(fsPath);
    if (rel === undefined) return undefined;
    const m = this.findLocalMapping(server, rel);
    if (!m) return undefined;
    const sub = m.localPath === '' ? rel : rel.slice(m.localPath.length).replace(/^\//, '');
    return normalizeRemote(path.posix.join(PathMapper.mappingRemoteRoot(server, m), sub));
  }

  remoteToLocal(server: ServerConfig, remotePath: string): string | undefined {
    const rp = normalizeRemote(remotePath);
    let best: { m: Mapping; root: string } | undefined;
    for (const m of server.mappings) {
      const root = PathMapper.mappingRemoteRoot(server, m);
      if (rp === root || root === '/' || rp.startsWith(root + '/')) {
        if (!best || root.length > best.root.length) best = { m, root };
      }
    }
    if (!best) return undefined;
    const sub = best.root === '/' ? rp.slice(1) : rp.slice(best.root.length).replace(/^\//, '');
    return this.absLocal(path.posix.join(best.m.localPath, sub));
  }

  isLocalExcluded(server: ServerConfig, fsPath: string): boolean {
    const rel = this.relLocal(fsPath);
    if (rel === undefined || rel === '') return false;
    return matchesAny(rel, server.excludedLocalPaths ?? []);
  }

  isRemoteExcluded(server: ServerConfig, remotePath: string): boolean {
    const patterns = server.excludedRemotePaths ?? [];
    if (!patterns.length) return false;
    const abs = normalizeRemote(remotePath);
    const root = normalizeRemote(server.rootPath || '/');
    const rel = root === '/' ? abs.slice(1) : abs.startsWith(root + '/') ? abs.slice(root.length + 1) : undefined;
    for (const p of patterns) {
      if (p.startsWith('/')) {
        if (matchesWithAncestors(abs, normalizeRemote(p))) return true;
      } else if (rel !== undefined && matchesWithAncestors(rel, p)) return true;
    }
    return false;
  }
}

function matchesAny(rel: string, patterns: string[]): boolean {
  return patterns.some((p) => matchesWithAncestors(rel, p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')));
}

/** The path is excluded if it or one of its parent folders matches the pattern. */
function matchesWithAncestors(p: string, pattern: string): boolean {
  if (!pattern) return false;
  const opts = { dot: true, matchBase: !pattern.includes('/'), nocase: process.platform === 'win32' };
  const isAbs = p.startsWith('/');
  const parts = p.split('/').filter(Boolean);
  for (let i = parts.length; i > 0; i--) {
    const candidate = (isAbs ? '/' : '') + parts.slice(0, i).join('/');
    if (candidate === pattern || minimatch(candidate, pattern, opts)) return true;
  }
  return false;
}
