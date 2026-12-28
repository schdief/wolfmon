import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sensorSecrets } from '../src/server/sensor-secrets.js';
import { TadoClient, tadoQuota } from '../src/server/tado-client.js';
import { Sensors } from '../src/server/sensors.js';
import { openDatabase } from '../src/server/database.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wolfmon-sensors-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sensors.json');
  return { file, store: sensorSecrets(file) };
}

const tokens = () => ({ access_token: randomUUID(), refresh_token: randomUUID(), expires_in: 600 });

test('Tado serializes simultaneous refreshes and persists the rotated pair before use', async (t) => {
  const { file, store } = fixture(t);
  const old = tokens();
  const next = tokens();
  store.save('tado', old);
  let calls = 0;
  const client = new TadoClient(store, async (url, options) => {
    calls++;
    assert.equal(url, 'https://login.tado.com/oauth2/token');
    assert.equal(options.body.get('refresh_token'), old.refresh_token);
    await new Promise((resolve) => setImmediate(resolve));
    return Response.json(next);
  });
  await Promise.all(Array.from({ length: 5 }, async () => {
    assert.equal(await client.accessToken(), next.access_token);
    assert.equal(sensorSecrets(file).get('tado').refresh_token, next.refresh_token);
  }));
  assert.equal(calls, 1);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('device flow handles pending, caches home and zones, then uses one request and disconnects', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { store } = fixture(t);
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let pending = true;
  const calls = [];
  const device = randomUUID();
  const pair = tokens();
  const sensors = new Sensors(store, () => db, async (url, options) => {
    calls.push(url);
    if (url.endsWith('/device_authorize')) {
      assert.equal(options.body.get('scope'), 'offline_access');
      return Response.json({ device_code: device, user_code: 'TEST', interval: 5, expires_in: 100,
        verification_uri_complete: 'https://login.tado.com/device' });
    }
    if (url.endsWith('/token')) {
      assert.equal(options.body.get('device_code'), device);
      if (pending) return Response.json({ error: 'authorization_pending' }, { status: 400 });
      return Response.json(pair);
    }
    assert.equal(options.headers.Authorization, `Bearer ${pair.access_token}`);
    if (url.endsWith('/me')) return Response.json({ homes: [{ id: 1 }] });
    if (url.endsWith('/homes/1/zones')) return Response.json([{ id: 2, name: 'Test' }]);
    assert.ok(url.endsWith('/homes/1/zoneStates'));
    return Response.json({ zoneStates: { 2: {
      sensorDataPoints: { insideTemperature: { celsius: 21 }, humidity: null },
      setting: { temperature: { celsius: 20 } }, activityDataPoints: { heatingPower: { percentage: 0 } }
    } } });
  });
  const start = await sensors.configure('tado/start', {});
  assert.equal(start.userCode, 'TEST');
  assert.ok(!JSON.stringify(start).includes(device));
  t.mock.timers.tick(5000);
  assert.deepEqual(await sensors.configure('tado/poll', {}), { pending: true });
  pending = false;
  t.mock.timers.tick(5000);
  await sensors.configure('tado/poll', {});
  assert.equal(db.prepare('SELECT heating_demand_pct FROM room_readings').get().heating_demand_pct, 0);
  const before = calls.length;
  const [zone] = await sensors.tado.readings();
  assert.equal(calls.length, before + 1);
  assert.deepEqual([zone.temperatureC, zone.targetTemperatureC, zone.humidityPct], [21, 20, null]);
  assert.ok(!JSON.stringify(sensors.config()).includes(pair.refresh_token));
  await sensors.configure('tado/disconnect', {});
  sensors.tick();
  assert.deepEqual(store.get('tado'), {});
  assert.equal(calls.length, before + 1);
});

test('Tado observes quota reserve, Retry-After and persisted 429 backoff', async (t) => {
  const headers = new Headers({ 'RateLimit-Policy': '"daily";q=100;w=86400', RateLimit: '"daily";r=2;t=90' });
  assert.deepEqual(tadoQuota(headers, 200, 0), { remaining: 2, limit: 100, resetAt: 90000, pauseUntil: 90000 });
  const { store } = fixture(t);
  store.save('tado', { ...tokens(), expires_at: Date.now() + 3600000 });
  let calls = 0;
  const client = new TadoClient(store, async () => {
    calls++;
    headers.set('Retry-After', '120');
    return new Response('', { status: 429, headers });
  });
  const start = Date.now();
  await assert.rejects(client.readings(), /429/);
  assert.ok(client.config.quota.pauseUntil >= start + 120000);
  await assert.rejects(client.readings(), /pausiert/);
  assert.equal(calls, 1);
});
