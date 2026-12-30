// Generates THIRD_PARTY_NOTICES.md: the license of every npm package that esbuild bundles into
// dist/extension.js. The list comes from the bundle's metafile, so it always matches what ships.
import * as esbuild from 'esbuild';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { options } from '../esbuild.mjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

const { metafile } = await esbuild.build({ ...options, write: false, metafile: true, logLevel: 'warning' });

// Package folder of each bundled input (the innermost node_modules/<name> or node_modules/@scope/<name>).
const dirs = new Set();
for (const input of Object.keys(metafile.inputs)) {
  const m = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  if (m) dirs.add(path.resolve(root, m[1]));
}

const LICENSE_FILE = /^(licen[cs]e|copying|notice)(\.(md|txt|markdown))?$/i;
const packages = [];
for (const dir of dirs) {
  const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
  const files = (await readdir(dir)).filter((f) => LICENSE_FILE.test(f)).sort((a, b) => /notice/i.test(a) - /notice/i.test(b));
  if (files.length === 0) throw new Error(`${pkg.name}: no license file found`);
  const texts = await Promise.all(files.map(async (f) => (await readFile(path.join(dir, f), 'utf8')).trim()));
  const license = typeof pkg.license === 'string' ? pkg.license : (pkg.licenses ?? []).map((l) => l.type).join(' OR ');
  packages.push({ name: pkg.name, version: pkg.version, license, repo: pkg.repository?.url ?? pkg.repository ?? pkg.homepage, texts });
}
packages.sort((a, b) => a.name.localeCompare(b.name));

let out = `# Third-party notices

boringFTP is licensed under the GNU General Public License v3.0 or later (see LICENSE).
Its distributed bundle (dist/extension.js) includes the following third-party packages,
each under its own license, reproduced below.

| Package | Version | License |
|---|---|---|
${packages.map((p) => `| ${p.name} | ${p.version} | ${p.license} |`).join('\n')}
`;
for (const p of packages) {
  out += `\n---\n\n## ${p.name} ${p.version}\n\nLicense: ${p.license}${p.repo ? `  \nSource: ${String(p.repo).replace(/^git\+/, '')}` : ''}\n`;
  for (const t of p.texts) out += `\n\`\`\`\n${t}\n\`\`\`\n`;
}

await writeFile(path.join(root, 'THIRD_PARTY_NOTICES.md'), out);
console.log(`THIRD_PARTY_NOTICES.md: ${packages.length} packages`);
