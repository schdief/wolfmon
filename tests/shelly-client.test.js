import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { shellyCloud, shellyConfig, shellyReading } from '../src/server/shelly-client.js';
import { sensorAccessAllowed, Sensors } from '../src/server/sensors.js';
import { insertRoomReadings, openDatabase, roomsForRange } from '../src/server/database.js';
import { roomHints } from '../src/server/heating-curve.js';

test('Shelly pushes validate query and header tokens, map Gen1 IDs and accept JSON updates', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const token = randomBytes(32).toString('hex');
  const config = { webhookToken: token, devices: [{ id: 'abc', name: 'Test' }] };
  const sensors = new Sensors({ get: (key) => key === 'shelly' ? config : {} }, () => db);
  const push = (query, headers = {}, body = null) => sensors.handle(
    { method: body ? 'POST' : 'GET', headers }, null, new URL(`http://localhost/api/sensors/shelly/push?${query}`),
    async () => body, (_, status) => status
  );
  assert.equal(await push('id=abc&temp=20'), 403);
  assert.equal(await push(`token=${token}?hum=52&temp=21.5&id=shellyht-abc`), 200);
  assert.equal(await push('id=abc', { 'x-wolfmon-token': token }, { batt: 80, temp: 22 }), 200);
  assert.equal(await push(`token=${token}&temp=20&hum=50&batt=78&room=Test&id=gen3`), 200);
  assert.equal(db.prepare('SELECT count(*) AS n FROM room_readings').get().n, 3);
  const latest = db.prepare('SELECT * FROM room_readings WHERE room_id=? ORDER BY id DESC').get('abc');
  assert.deepEqual([latest.room_name, latest.temperature_c, latest.humidity_pct, latest.battery_pct], ['Test', 22, 52, 80]);
  assert.ok(!JSON.stringify(sensors.config()).includes(token));
  assert.throws(() => shellyReading({ id: 'x', hum: 101 }), /Bereich/);
});

test('Shelly v2 reads Gen1, Plus/Gen3 and BLU values without arbitrary cloud redirects', async () => {
  const config = { cloudHost: 'test.shelly.cloud', cloudAuthKey: randomBytes(16).toString('hex'),
    devices: ['one', 'two', 'three'].map((id) => ({ id, name: id })) };
  const rows = await shellyCloud(config, async (url, options) => {
    assert.equal(url.pathname, '/v2/devices/api/get');
    assert.equal(url.searchParams.get('auth_key'), config.cloudAuthKey);
    assert.equal(options.redirect, 'error');
    assert.deepEqual(JSON.parse(options.body), { ids: ['one', 'two', 'three'], select: ['status', 'settings'] });
    return Response.json([
      { id: 'one', status: { tmp: { tC: 20 }, hum: { value: 50 }, bat: { value: 70 } } },
      { id: 'two', status: { 'temperature:0': { tC: 21 }, 'humidity:0': { rh: 52 }, 'devicepower:0': { battery: { percent: 75 } } } },
      { id: 'three', status: { 'bthomesensor:201': { obj_id: 2, value: 22 }, 'bthomesensor:202': { obj_id: 3, value: 54 },
        'bthomesensor:203': { obj_id: 1, value: 80 } } }
    ]);
  });
  assert.deepEqual(rows.map((r) => [r.temperatureC, r.humidityPct, r.batteryPct]), [[20, 50, 70], [21, 52, 75], [22, 54, 80]]);
  await assert.rejects(shellyCloud({ ...config, cloudHost: 'example.test' }), /Host/);
});

test('preserves uppercase cloud IDs, normalizes keyed responses and matches IDs case-insensitively', async () => {
  const id = 'XB100000000000001';
  const config = { cloudHost: 'test.shelly.cloud', cloudAuthKey: randomBytes(16).toString('hex'),
    devices: [{ id, name: 'Test' }] };
  assert.throws(() => shellyConfig({ ...config, devices: [...config.devices, { id: id.toLowerCase(), name: 'Duplicate' }] }, {}), /eindeutige/);
  for (const shape of ['devices_status', 'root', 'array']) {
    const reading = { status: { 'temperature:200': { tC: 22.1 }, 'humidity:200': { rh: 51 },
      'battery:200': { percent: 84 } } };
    const rows = await shellyCloud(config, async (_, options) => {
      assert.deepEqual(JSON.parse(options.body).ids, [id]);
      if (shape === 'devices_status') return Response.json({ data: { devices_status: { [id.toLowerCase()]: reading } } });
      if (shape === 'root') return Response.json({ [id]: reading });
      return Response.json([{ ...reading, id: id.toLowerCase() }]);
    });
    assert.deepEqual(rows[0], { source: 'shelly', roomId: id.toLowerCase(), roomName: 'Test',
      temperatureC: 22.1, humidityPct: 51, batteryPct: 84 });
  }
});

test('accepts alternate indexed components, nested values, BTHome and sanitized diagnostic keys', () => {
  const id = 'XB100000000000001';
  const rows = [
    { tmp: { value: 19 }, hum: { rh: 45 }, bat: { percent: 70 } },
    { 'temperature:201': { value: 20 }, 'humidity:201': { value: 46 }, 'battery:201': { value: 71 } },
    { temperature: { value: 21 }, humidity: { value: 47 }, 'devicepower:200': { battery: { percent: 72 } } },
    { 'bthomesensor:200': { obj_id: 2, value: 22 }, 'bthomesensor:201': { obj_id: 3, value: 48 },
      'bthomesensor:202': { obj_id: 1, value: 73 } }
  ].map((status) => shellyReading({ id, status }));
  assert.deepEqual(rows.map((r) => [r.temperatureC, r.humidityPct, r.batteryPct]), [
    [19, 45, 70], [20, 46, 71], [21, 47, 72], [22, 48, 73]
  ]);
  assert.throws(() => shellyReading({ id, status: {
    'mystery:200': { value: 'do-not-show' }, auth_key: 'do-not-show', 'bad\nkey': 'do-not-show'
  } }), (error) => {
    assert.equal(error.message, 'Shelly liefert keine Messwerte. Statusfelder: mystery:200.');
    return true;
  });
});

test('room plateaus use a 60-minute heartbeat, fresh last seen and duration-weighted averages', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const at = (m) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();
  for (const m of [0, 20, 40, 60, 80, 90]) insertRoomReadings(db, [shellyReading({ id: 'test', temp: m < 80 ? 20 : 24 })], at(m));
  assert.deepEqual(db.prepare('SELECT sampled_at FROM room_readings ORDER BY id').all().map((r) => r.sampled_at), [0, 60, 80].map(at));
  const [room] = roomsForRange(db, { from: at(20), to: at(100) });
  assert.equal(room.sampledAt, at(90));
  assert.equal(room.averages.temperatureC, 21);
  assert.equal(roomsForRange(db, { from: at(180), to: at(240) })[0].averages.temperatureC, null);
});

test('advisor names the leading room and links frequent cycling only to qualifying Tado rooms', () => {
  const rooms = [
    { source: 'shelly', roomName: 'Bad', averages: { temperatureC: 23 } },
    { source: 'tado', roomName: 'A', averages: { temperatureC: 21, targetTemperatureC: 21, heatingDemandPct: 24 } },
    { source: 'tado', roomName: 'B', averages: { temperatureC: 21.5, targetTemperatureC: 21, heatingDemandPct: 25 } }
  ];
  assert.equal(roomHints(rooms, 8).length, 1);
  const hints = roomHints(rooms, 9);
  assert.match(hints[0].text, /Führungsraum Bad/);
  assert.match(hints[1].text, /Takten.*A, B/);
  assert.equal(hints[1].category, 'room');
});

test('configuration permits private same-origin HTTP and HTTPS but rejects cross-origin writes', () => {
  const allowed = (host, origin = `http://${host}`, encrypted = false) => sensorAccessAllowed({
    method: 'POST', headers: { host, origin, 'content-type': 'application/json' }, socket: { remoteAddress: host, encrypted }
  });
  for (const host of [[127, 0, 0, 1], [10, 0, 0, 2], [172, 16, 0, 2], [172, 31, 0, 3], [192, 168, 0, 2]]) assert.ok(allowed(host.join('.')));
  assert.equal(allowed('172.32.0.2'), false);
  assert.equal(allowed('127.0.0.1', 'https://example.test'), false);
  assert.ok(allowed('example.test', 'https://example.test', true));
});
