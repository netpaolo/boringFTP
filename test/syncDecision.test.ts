import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { decideSync } from '../src/syncDecision';
import { FileSyncState, localChangedSince, remoteChangedSince } from '../src/syncState';

const T = 1_700_000_000_000;
/** State recorded at the last transfer: local and remote of 100 bytes. */
const state: FileSyncState = { lm: T, ls: 100, rm: T + 5_000, rs: 100 };
const localSame = { size: 100, mtime: T };
const remoteSame = { size: 100, mtime: T + 5_000 };

test('file on one side only', () => {
  assert.deepEqual(decideSync(localSame, undefined, undefined), { kind: 'differs', status: 'localOnly', action: 'upload' });
  assert.deepEqual(decideSync(undefined, remoteSame, undefined), { kind: 'differs', status: 'remoteOnly', action: 'download' });
});

test('with history: no change', () => {
  assert.deepEqual(decideSync(localSame, remoteSame, state), { kind: 'same' });
});

test('with history: date differences within 1 second do not count', () => {
  assert.deepEqual(decideSync({ size: 100, mtime: T + 999 }, { size: 100, mtime: T + 5_999 }, state), { kind: 'same' });
});

test('with history: only local changed → upload', () => {
  assert.deepEqual(decideSync({ size: 100, mtime: T + 60_000 }, remoteSame, state), { kind: 'differs', status: 'localNewer', action: 'upload' });
  assert.deepEqual(decideSync({ size: 120, mtime: T }, remoteSame, state), { kind: 'differs', status: 'localNewer', action: 'upload' });
});

test('with history: only remote changed → download', () => {
  assert.deepEqual(decideSync(localSame, { size: 100, mtime: T + 90_000 }, state), { kind: 'differs', status: 'remoteNewer', action: 'download' });
});

test('with history: both changed → conflict, no proposed action', () => {
  assert.deepEqual(decideSync({ size: 101, mtime: T }, { size: 102, mtime: T }, state), { kind: 'differs', status: 'conflict', action: 'skip' });
});

test('with history: unknown remote date (0) → only size counts', () => {
  assert.ok(!remoteChangedSince(state, 100, 0));
  assert.ok(remoteChangedSince(state, 99, 0));
  assert.ok(!remoteChangedSince({ ...state, rm: 0 }, 100, T + 999_999));
});

test('local always compares the date', () => {
  assert.ok(localChangedSince(state, 100, T + 1_001));
  assert.ok(!localChangedSince(state, 100, T + 1_000));
});

test('without history: same size → treated as equal, to be recorded', () => {
  assert.deepEqual(decideSync({ size: 50, mtime: T }, { size: 50, mtime: T - 99_999 }, undefined), { kind: 'sameUntracked' });
});

test('without history: different sizes → newer one is proposed', () => {
  assert.deepEqual(decideSync({ size: 50, mtime: T }, { size: 60, mtime: T + 1 }, undefined), { kind: 'differs', status: 'different', action: 'download' });
  assert.deepEqual(decideSync({ size: 50, mtime: T + 1 }, { size: 60, mtime: T }, undefined), { kind: 'differs', status: 'different', action: 'upload' });
  assert.deepEqual(decideSync({ size: 50, mtime: T }, { size: 60, mtime: T }, undefined), { kind: 'differs', status: 'different', action: 'upload' }, 'on a tie, upload');
});
