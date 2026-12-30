import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Reads ~/.ssh/config (an OpenSSH subset): Host blocks with wildcards and negations,
 * Include, and the options HostName, Port, User, IdentityFile, ProxyJump and ProxyCommand.
 * As in OpenSSH, the first value found wins for each option; IdentityFile accumulates.
 * Match blocks are not supported and are ignored (except "Match all").
 */

export interface SshHostConfig {
  hostName?: string;
  port?: number;
  user?: string;
  identityFiles: string[];
  /** "none" is returned as undefined. */
  proxyJump?: string;
  proxyCommand?: string;
}

export interface SshConfigBlock {
  /** Patterns of the Host line ("!" = negation); empty for ignored Match blocks. */
  patterns: string[];
  options: [key: string, value: string][];
}

export interface JumpSpec {
  host: string;
  port?: number;
  user?: string;
}

export interface SshContext {
  home: string;
  localUser: string;
}

const MAX_INCLUDE_DEPTH = 16;

/**
 * Parses the config text. `readInclude` receives the pattern of an Include line
 * and returns the texts of the matching files (their lines are inserted in its place).
 */
export function parseSshConfig(text: string, readInclude?: (pattern: string) => string[]): SshConfigBlock[] {
  // Options before the first Host apply to every host.
  const blocks: SshConfigBlock[] = [{ patterns: ['*'], options: [] }];
  const visit = (src: string, depth: number): void => {
    for (const raw of src.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^(\S+?)(?:\s*=\s*|\s+)(.*)$/.exec(line);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const value = m[2].trim();
      if (key === 'host') {
        blocks.push({ patterns: splitArgs(value), options: [] });
      } else if (key === 'match') {
        blocks.push({ patterns: value.trim().toLowerCase() === 'all' ? ['*'] : [], options: [] });
      } else if (key === 'include') {
        if (!readInclude || depth >= MAX_INCLUDE_DEPTH) continue;
        for (const pattern of splitArgs(value)) for (const t of readInclude(pattern)) visit(t, depth + 1);
      } else {
        blocks[blocks.length - 1].options.push([key, unquote(value)]);
      }
    }
  };
  visit(text, 0);
  return blocks;
}

/** Effective options for an alias, with tokens (%h, %r, %u, %d, ~) already expanded. */
export function resolveSshHost(blocks: SshConfigBlock[], alias: string, ctx: SshContext): SshHostConfig {
  const single = new Map<string, string>();
  const identityFiles: string[] = [];
  for (const b of blocks) {
    if (!hostMatches(b.patterns, alias)) continue;
    for (const [key, value] of b.options) {
      if (key === 'identityfile') identityFiles.push(value);
      else if (!single.has(key)) single.set(key, value);
    }
  }
  const hostName = single.has('hostname') ? expandTokens(single.get('hostname')!, { h: alias, n: alias }, ctx) : undefined;
  const user = single.get('user');
  const tokens = { h: hostName ?? alias, n: alias, r: user ?? ctx.localUser };
  const port = Number(single.get('port'));
  const none = (v: string | undefined) => (v === undefined || v.toLowerCase() === 'none' ? undefined : v);
  return {
    hostName,
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined,
    user,
    identityFiles: identityFiles.filter((f) => f.toLowerCase() !== 'none').map((f) => expandTokens(f, tokens, ctx)),
    proxyJump: none(single.get('proxyjump')),
    proxyCommand: none(single.get('proxycommand')),
  };
}

/** A Host matches if a positive pattern matches and no negated pattern matches. */
export function hostMatches(patterns: string[], host: string): boolean {
  let matched = false;
  for (const p of patterns) {
    if (p.startsWith('!')) {
      if (globMatch(p.slice(1), host)) return false;
    } else if (globMatch(p, host)) matched = true;
  }
  return matched;
}

/** ProxyJump: comma-separated "[user@]host[:port]", also in the form ssh://user@host:port. */
export function parseProxyJump(spec: string): JumpSpec[] {
  return spec
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      let rest = s.replace(/^ssh:\/\//i, '');
      let user: string | undefined;
      const at = rest.lastIndexOf('@');
      if (at >= 0) {
        user = rest.slice(0, at);
        rest = rest.slice(at + 1);
      }
      let host = rest;
      let port: number | undefined;
      const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest);
      if (v6) {
        host = v6[1];
        port = v6[2] ? Number(v6[2]) : undefined;
      } else {
        const m = /^([^:]+):(\d+)$/.exec(rest);
        if (m) {
          host = m[1];
          port = Number(m[2]);
        }
      }
      return { host, port, user };
    });
}

/** Reads ~/.ssh/config (with Includes). Returns undefined if the file does not exist. */
export function loadSshConfig(file = path.join(os.homedir(), '.ssh', 'config')): SshConfigBlock[] | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const sshDir = path.join(os.homedir(), '.ssh');
  return parseSshConfig(text, (pattern) => readIncluded(pattern, sshDir));
}

export function defaultSshContext(): SshContext {
  let localUser = '';
  try {
    localUser = os.userInfo().username;
  } catch {
    localUser = process.env.USER ?? process.env.USERNAME ?? '';
  }
  return { home: os.homedir(), localUser };
}

// ---------------------------------------------------------------------------

function readIncluded(pattern: string, sshDir: string): string[] {
  let p = pattern.replace(/^~(?=$|[\\/])/, os.homedir());
  if (!path.isAbsolute(p)) p = path.join(sshDir, p);
  const dir = path.dirname(p);
  const base = path.basename(p);
  let names: string[];
  if (/[*?]/.test(base)) {
    try {
      names = fs.readdirSync(dir).filter((n) => globMatch(base, n, false)).sort();
    } catch {
      return [];
    }
  } else names = [base];
  const out: string[] = [];
  for (const n of names) {
    try {
      out.push(fs.readFileSync(path.join(dir, n), 'utf8'));
    } catch {
      /* missing file or a folder: ignored, as OpenSSH does */
    }
  }
  return out;
}

function globMatch(pattern: string, text: string, nocase = true): boolean {
  const re = '^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$';
  return new RegExp(re, nocase ? 'i' : '').test(text);
}

function expandTokens(value: string, t: { h: string; n: string; r?: string }, ctx: SshContext): string {
  const v = value.replace(/^~(?=$|[\\/])/, ctx.home);
  return v.replace(/%([%hnrud])/g, (all, k: string) => {
    switch (k) {
      case '%':
        return '%';
      case 'h':
        return t.h;
      case 'n':
        return t.n;
      case 'r':
        return t.r ?? all;
      case 'u':
        return ctx.localUser;
      case 'd':
        return ctx.home;
      default:
        return all;
    }
  });
}

/** Splits space-separated arguments, honoring quotes. */
function splitArgs(value: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  for (let m = re.exec(value); m; m = re.exec(value)) out.push(m[1] ?? m[2]);
  return out;
}

function unquote(value: string): string {
  const m = /^"([^"]*)"/.exec(value);
  return m ? m[1] : value;
}
