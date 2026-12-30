import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import type { ServerConfig } from '../src/config';
import { PathMapper } from '../src/pathMapper';
import { normalizeLocalRel, normalizeRemote } from '../src/paths';

const ROOT = path.resolve('/work/project');
const local = (rel: string) => path.join(ROOT, ...rel.split('/').filter(Boolean));

function server(over: Partial<ServerConfig> = {}): ServerConfig {
  return {
    id: 'srv',
    name: 'Test',
    type: 'sftp',
    host: 'example.com',
    username: 'u',
    rootPath: '/var/www/site',
    mappings: [{ localPath: '', deploymentPath: '/' }],
    excludedLocalPaths: [],
    excludedRemotePaths: [],
    ...over,
  };
}

const m = new PathMapper(ROOT);

test('normalizeRemote: leading slash, no trailing slash, segments resolved', () => {
  assert.equal(normalizeRemote(''), '/');
  assert.equal(normalizeRemote('var/www/'), '/var/www');
  assert.equal(normalizeRemote('/a//b/../c'), '/a/c');
  assert.equal(normalizeRemote('\\a\\b'), '/a/b');
});

test('normalizeLocalRel: project root as empty string', () => {
  for (const p of ['', '.', './', '/', undefined]) assert.equal(normalizeLocalRel(p), '');
  assert.equal(normalizeLocalRel('./public/'), 'public');
  assert.equal(normalizeLocalRel('a\\b'), 'a/b');
});

test('localToRemote: root path + deployment path + relative path', () => {
  assert.equal(m.localToRemote(server(), local('index.php')), '/var/www/site/index.php');
  assert.equal(m.localToRemote(server(), local('src/a/b.js')), '/var/www/site/src/a/b.js');
  assert.equal(m.localToRemote(server({ mappings: [{ localPath: '', deploymentPath: '/htdocs' }] }), local('x.txt')), '/var/www/site/htdocs/x.txt');
});

test('localToRemote: the mapping with the longest local path wins', () => {
  const s = server({
    mappings: [
      { localPath: '', deploymentPath: '/' },
      { localPath: 'public', deploymentPath: '/htdocs' },
      { localPath: 'public/assets', deploymentPath: '/cdn' },
    ],
  });
  assert.equal(m.localToRemote(s, local('public/index.php')), '/var/www/site/htdocs/index.php');
  assert.equal(m.localToRemote(s, local('public/assets/app.css')), '/var/www/site/cdn/app.css');
  assert.equal(m.localToRemote(s, local('publicity/x')), '/var/www/site/publicity/x', 'a name prefix is not a folder');
  assert.equal(m.localToRemote(s, local('public')), '/var/www/site/htdocs');
});

test('localToRemote: files outside the workspace or unmapped', () => {
  assert.equal(m.localToRemote(server(), path.resolve('/elsewhere/file')), undefined);
  assert.equal(m.localToRemote(server({ mappings: [{ localPath: 'public', deploymentPath: '/' }] }), local('src/x.js')), undefined);
});

test('remoteToLocal is the inverse of localToRemote', () => {
  const s = server({
    mappings: [
      { localPath: '', deploymentPath: '/' },
      { localPath: 'public', deploymentPath: '/htdocs' },
    ],
  });
  for (const rel of ['index.php', 'public/index.php', 'public/css/a.css', 'src/deep/x.ts']) {
    const remote = m.localToRemote(s, local(rel))!;
    assert.equal(m.remoteToLocal(s, remote), local(rel), rel);
  }
  assert.equal(m.remoteToLocal(s, '/var/www/other/x'), undefined);
});

test('remoteToLocal with root path "/"', () => {
  const s = server({ rootPath: '/' });
  assert.equal(m.remoteToLocal(s, '/etc/x.conf'), local('etc/x.conf'));
  assert.equal(m.localToRemote(s, local('a/b')), '/a/b');
});

test('local excludes: name at any depth, relative path, glob, folders with their contents', () => {
  const s = server({ excludedLocalPaths: ['node_modules', 'storage/logs', '**/*.log', './build/'] });
  assert.ok(m.isLocalExcluded(s, local('node_modules/x/index.js')));
  assert.ok(m.isLocalExcluded(s, local('packages/a/node_modules/y.js')));
  assert.ok(m.isLocalExcluded(s, local('storage/logs/today.txt')));
  assert.ok(!m.isLocalExcluded(s, local('other/storage/logs/today.txt')), 'a path with "/" is relative to the project');
  assert.ok(m.isLocalExcluded(s, local('a/b/debug.log')));
  assert.ok(m.isLocalExcluded(s, local('build/out.js')));
  assert.ok(!m.isLocalExcluded(s, local('src/app.ts')));
  assert.ok(!m.isLocalExcluded(s, ROOT), 'the project root is never excluded');
});

test('local excludes: hidden files match globs', () => {
  const s = server({ excludedLocalPaths: ['*.env*'] });
  assert.ok(m.isLocalExcluded(s, local('.env')));
  assert.ok(m.isLocalExcluded(s, local('config/.env.local')));
});

test('remote excludes: absolute or relative to the root path', () => {
  const s = server({ excludedRemotePaths: ['cache', '/var/www/site/uploads', 'tmp/*.lock'] });
  assert.ok(m.isRemoteExcluded(s, '/var/www/site/cache'));
  assert.ok(m.isRemoteExcluded(s, '/var/www/site/a/cache/x'), 'a name without "/" applies at any depth');
  assert.ok(m.isRemoteExcluded(s, '/var/www/site/uploads/img.png'));
  assert.ok(m.isRemoteExcluded(s, '/var/www/site/tmp/a.lock'));
  assert.ok(!m.isRemoteExcluded(s, '/var/www/site/tmp/a.txt'));
  assert.ok(!m.isRemoteExcluded(s, '/var/www/site/index.php'));
  assert.ok(!m.isRemoteExcluded(server(), '/var/www/site/cache'), 'no patterns, no excludes');
});
