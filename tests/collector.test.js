import test from 'node:test';
import assert from 'node:assert/strict';
import { Collector } from '../src/server/collector.js';
import { openDatabase } from '../src/server/database.js';
import { WolfHttpError } from '../src/server/wolf-client.js';

test('manual success replaces the backoff timer with a one-minute poll', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = openDatabase(':memory:');
  let calls = 0;
  const collector = new Collector({
    db, config: { username: 'owner', password: 'secret' },
    clientFactory: () => ({
      async collect() {
        if (++calls === 1) throw new WolfHttpError('Rate limited', 429);
        return { parameters: [], values: [], sampledAt: new Date().toISOString() };
      }
    })
  });
  t.after(() => { collector.stop(); db.close(); });
  collector.start();
  t.mock.timers.tick(0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(collector.failureDelayMs, 120000);
  t.mock.timers.tick(10000);
  await collector.collectOnce();
  assert.equal(collector.failureDelayMs, 60000);
  t.mock.timers.tick(59999);
  assert.equal(calls, 2);
  t.mock.timers.tick(1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 3);
  t.mock.timers.tick(50000);
  assert.equal(calls, 3);
});

test('serializes collection and exponentially backs off after Wolf rate limits', async () => {
  const db = openDatabase(':memory:');
  let calls = 0;
  let release;
  const blocker = new Promise((resolve) => { release = resolve; });
  const collector = new Collector({
    db,
    config: { demo: false, username: 'owner', password: 'secret' },
    clientFactory: () => ({
      async collect() {
        calls += 1;
        await blocker;
        throw new WolfHttpError('Too many requests', 429);
      }
    })
  });
  const first = collector.collectOnce();
  const overlapping = collector.collectOnce();
  release();
  const results = await Promise.allSettled([first, overlapping]);
  assert.deepEqual(results.map((result) => result.status), ['rejected', 'rejected']);
  assert.match(results[0].reason.message, /Too many requests/);
  assert.equal(calls, 1);
  assert.equal(collector.failureDelayMs, 120000);
  await assert.rejects(collector.collectOnce(), /Too many requests/);
  assert.equal(collector.failureDelayMs, 240000);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM collector_runs').get().count, 2);
  db.close();
});
