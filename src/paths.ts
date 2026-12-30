import * as path from 'path';

// Path normalization: no VS Code dependency, so it can be tested.

export function normalizeRemote(p: string): string {
  let r = (p || '/').replace(/\\/g, '/').trim();
  if (!r.startsWith('/')) r = '/' + r;
  r = path.posix.normalize(r);
  if (r.length > 1 && r.endsWith('/')) r = r.slice(0, -1);
  return r;
}

export function normalizeLocalRel(p: string | undefined): string {
  let r = (p || '').replace(/\\/g, '/').trim();
  if (r === '.' || r === './' || r === '/') return '';
  r = r.replace(/^\.\//, '').replace(/\/+$/, '');
  return r;
}
