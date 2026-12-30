// Builds the tests (test/*.test.ts) with esbuild and runs them with Node's test runner.
// The modules under test do not depend on VS Code, so they run outside the editor.
import * as esbuild from 'esbuild';
import { readdir, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const outdir = path.join(root, 'out', 'test');
const files = (await readdir(path.join(root, 'test'))).filter((f) => f.endsWith('.test.ts')).map((f) => path.join(root, 'test', f));

await rm(outdir, { recursive: true, force: true });
await esbuild.build({
  entryPoints: files,
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  outdir,
  // If a tested module imported VS Code, the test would fail right away with a clear error.
  external: ['vscode'],
  sourcemap: 'inline',
  logLevel: 'warning',
});

const compiled = files.map((f) => path.join(outdir, path.basename(f).replace(/\.ts$/, '.js')));
const r = spawnSync(process.execPath, ['--enable-source-maps', '--test', '--test-reporter=spec', ...compiled], { stdio: 'inherit' });
process.exit(r.status ?? 1);
