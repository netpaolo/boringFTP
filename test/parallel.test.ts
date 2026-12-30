import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { runParallel } from '../src/parallel';

const tick = (ms = 1) => new Promise((r) => setTimeout(r, ms));

test('each item is processed exactly once, with at most one item per worker', async () => {
  const items = Array.from({ length: 25 }, (_, i) => i);
  const seen: number[] = [];
  const busy = new Set<string>();
  let maxActive = 0;
  await runParallel(['a', 'b', 'c'], items, async (w, item) => {
    assert.ok(!busy.has(w), `worker ${w} has two items at once`);
    busy.add(w);
    maxActive = Math.max(maxActive, busy.size);
    await tick(item % 3);
    seen.push(item);
    busy.delete(w);
  });
  assert.deepEqual([...seen].sort((a, b) => a - b), items);
  assert.equal(maxActive, 3);
});

test('does not use more workers than items', async () => {
  const used = new Set<string>();
  const prepared: number[] = [];
  await runParallel(['a', 'b', 'c', 'd'], [1, 2], async (w) => void used.add(w), { prepare: async (_w, i) => void prepared.push(i) });
  assert.ok(used.size <= 2);
  assert.deepEqual(prepared, [1]);
});

test('an additional worker that fails to prepare retires and the others finish the work', async () => {
  const items = Array.from({ length: 10 }, (_, i) => i);
  const done: number[] = [];
  const failed: number[] = [];
  await runParallel(
    ['main', 'broken', 'ok'],
    items,
    async (w, item) => {
      assert.notEqual(w, 'broken');
      await tick();
      done.push(item);
    },
    {
      prepare: async (w) => {
        if (w === 'broken') throw new Error('421 too many connections');
      },
      onWorkerFailed: (i) => failed.push(i),
    },
  );
  assert.equal(done.length, 10);
  assert.deepEqual(failed, [1]);
});

test('the first worker is neither prepared nor retired', async () => {
  let preparedFirst = false;
  const done: number[] = [];
  await runParallel(['main', 'x'], [1, 2, 3], async (_w, i) => void done.push(i), {
    prepare: async (_w, i) => {
      if (i === 0) preparedFirst = true;
      throw new Error('no additional connection');
    },
  });
  assert.equal(preparedFirst, false);
  assert.deepEqual(done, [1, 2, 3]);
});

test('stop halts handing out new items', async () => {
  let stopped = false;
  const done: number[] = [];
  await runParallel(['a', 'b'], [1, 2, 3, 4, 5, 6], async (_w, i) => {
    done.push(i);
    if (i === 2) stopped = true;
    await tick();
  }, { stop: () => stopped });
  assert.ok(done.length < 6, `processed ${done.length}`);
});

test('an unhandled error stops everything and is propagated', async () => {
  const done: number[] = [];
  await assert.rejects(
    runParallel(['a', 'b'], [1, 2, 3, 4, 5, 6, 7, 8], async (_w, i) => {
      await tick();
      if (i === 3) throw new Error('boom');
      done.push(i);
    }),
    /boom/,
  );
  await tick(10);
  assert.ok(done.length < 7);
});

test('no workers is an error', async () => {
  await assert.rejects(runParallel([], [1], async () => undefined), /no workers/);
});
