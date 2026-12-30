import * as esbuild from 'esbuild';
import { readFile } from 'node:fs/promises';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/**
 * ssh2-sftp-client (ESM) reads its own package.json through import.meta.url,
 * which does not exist in the CommonJS bundle: we replace the read with the fixed version.
 */
const sftpVersionPlugin = {
  name: 'ssh2-sftp-client-version',
  setup(build) {
    build.onLoad({ filter: /ssh2-sftp-client[\\/]src[\\/]index\.js$/ }, async (args) => {
      const src = await readFile(args.path, 'utf8');
      const { version } = JSON.parse(await readFile(new URL('../package.json', 'file://' + args.path), 'utf8'));
      const patched = src.replace(
        /JSON\.parse\(\s*fs\.readFileSync\(fileURLToPath\(new URL\('\.\.\/package\.json', import\.meta\.url\)\), 'utf8'\),?\s*\)/,
        JSON.stringify({ version }),
      );
      if (patched === src) throw new Error('ssh2-sftp-client: package.json pattern not found, update esbuild.mjs');
      return { contents: patched, loader: 'js' };
    });
  },
};

export const options = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  outfile: 'dist/extension.js',
  // ssh2 loads its native bindings optionally (try/catch): they stay external.
  external: ['vscode', 'cpu-features', '*.node'],
  // minimatch's default entry is minified with its dependencies inlined, which hides them from
  // scripts/notices.mjs: the raw entry keeps them as separate packages.
  alias: { minimatch: 'minimatch/raw' },
  plugins: [sftpVersionPlugin],
  minify: production,
  sourcemap: !production,
  logLevel: 'info',
};

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const ctx = await esbuild.context(options);
  if (watch) {
    await ctx.watch();
  } else {
    await ctx.rebuild();
    await ctx.dispose();
  }
}
