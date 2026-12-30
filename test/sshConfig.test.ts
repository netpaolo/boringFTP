import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { hostMatches, parseProxyJump, parseSshConfig, resolveSshHost } from '../src/sshConfig';

const ctx = { home: '/home/me', localUser: 'me' };

const CONFIG = `
# global options (before any Host)
IdentityFile ~/.ssh/global_key

Host prod prod-*
  HostName %h.example.com
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_%r

Host *.internal !secret.internal
  ProxyJump bastion
  User = ops

Host bastion
  HostName "bastion.example.com"
  Port=2200

Match host foo
  User ignored

Host *
  User fallback
  Port 22
  IdentityFile %d/.ssh/id_ed25519
`;

const blocks = parseSshConfig(CONFIG);

test('alias with HostName, User, Port and expanded tokens', () => {
  const c = resolveSshHost(blocks, 'prod', ctx);
  assert.equal(c.hostName, 'prod.example.com');
  assert.equal(c.user, 'deploy');
  assert.equal(c.port, 2222, 'the first value found wins, not the one from "Host *"');
  assert.deepEqual(c.identityFiles, ['/home/me/.ssh/global_key', '/home/me/.ssh/id_deploy', '/home/me/.ssh/id_ed25519']);
  assert.equal(c.proxyJump, undefined);
});

test('wildcards and negations', () => {
  assert.equal(resolveSshHost(blocks, 'prod-eu', ctx).hostName, 'prod-eu.example.com');
  assert.equal(resolveSshHost(blocks, 'db.internal', ctx).proxyJump, 'bastion');
  assert.equal(resolveSshHost(blocks, 'db.internal', ctx).user, 'ops', '"Key = value" syntax');
  assert.equal(resolveSshHost(blocks, 'secret.internal', ctx).proxyJump, undefined, 'excluded by the negated pattern');
  assert.equal(resolveSshHost(blocks, 'secret.internal', ctx).user, 'fallback');
});

test('quotes and "=" syntax', () => {
  const c = resolveSshHost(blocks, 'bastion', ctx);
  assert.equal(c.hostName, 'bastion.example.com');
  assert.equal(c.port, 2200);
});

test('Match blocks are ignored', () => {
  assert.equal(resolveSshHost(blocks, 'foo', ctx).user, 'fallback');
});

test('host without its own block: only the general options', () => {
  const c = resolveSshHost(blocks, 'example.org', ctx);
  assert.equal(c.hostName, undefined);
  assert.equal(c.user, 'fallback');
  assert.equal(c.port, 22);
});

test('"none" disables ProxyJump and IdentityFile', () => {
  const b = parseSshConfig('Host direct\n  ProxyJump none\n  IdentityFile none\nHost *\n  ProxyJump bastion\n');
  const c = resolveSshHost(b, 'direct', ctx);
  assert.equal(c.proxyJump, undefined);
  assert.deepEqual(c.identityFiles, []);
});

test('keys are case-insensitive, and so are hosts', () => {
  const b = parseSshConfig('HOST Web\n  hostname web.example.com\n  PORT 2022\n');
  const c = resolveSshHost(b, 'web', ctx);
  assert.equal(c.hostName, 'web.example.com');
  assert.equal(c.port, 2022);
});

test('Include: included lines apply in place', () => {
  const files: Record<string, string> = { 'conf.d/*': 'Host app\n  HostName app.example.com\n' };
  const b = parseSshConfig('Include conf.d/*\nHost *\n  User x\n', (p) => (files[p] ? [files[p]] : []));
  assert.equal(resolveSshHost(b, 'app', ctx).hostName, 'app.example.com');
  assert.equal(resolveSshHost(b, 'app', ctx).user, 'x');
});

test('recursive Includes do not loop', () => {
  const b = parseSshConfig('Include self\n', () => ['Include self\nPort 2\n']);
  assert.equal(resolveSshHost(b, 'h', ctx).port, 2);
});

test('invalid ports are ignored', () => {
  assert.equal(resolveSshHost(parseSshConfig('Port 99999\n'), 'h', ctx).port, undefined);
});

test('hostMatches', () => {
  assert.ok(hostMatches(['*'], 'x'));
  assert.ok(hostMatches(['web?'], 'web1'));
  assert.ok(!hostMatches(['web?'], 'web10'));
  assert.ok(!hostMatches(['!x', '*'], 'x'));
  assert.ok(!hostMatches(['!x'], 'y'), 'negations only: no match');
  assert.ok(!hostMatches(['a.b'], 'aXb'), 'the dot is literal');
});

test('parseProxyJump', () => {
  assert.deepEqual(parseProxyJump('bastion'), [{ host: 'bastion', port: undefined, user: undefined }]);
  assert.deepEqual(parseProxyJump('ops@gw.example.com:2222'), [{ host: 'gw.example.com', port: 2222, user: 'ops' }]);
  assert.deepEqual(parseProxyJump('ssh://a@h1:22, h2'), [
    { host: 'h1', port: 22, user: 'a' },
    { host: 'h2', port: undefined, user: undefined },
  ]);
  assert.deepEqual(parseProxyJump('[::1]:2200'), [{ host: '::1', port: 2200, user: undefined }]);
});
