// Writes out/README.md, the README shipped in the .vsix: same text without the images.
// vsce rejects relative images when package.json has no repository, and the
// Marketplace already shows the icon in the page header.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const readme = readFileSync('README.md', 'utf8');
const icon = /<p align="center">\s*<img src="media\/icon\.png"[^>]*>\s*<\/p>\s*/;
const screenshot = /!\[[^\]]*\]\(images\/screenshot\.png\)\s*/;
if (!icon.test(readme)) throw new Error('README.md: icon block not found');
if (!screenshot.test(readme)) throw new Error('README.md: screenshot not found');
mkdirSync('out', { recursive: true });
writeFileSync('out/README.md', readme.replace(icon, '').replace(screenshot, ''));
