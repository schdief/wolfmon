import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { insertSamples, latestParameters, openDatabase, upsertParameters } from '../src/server/database.js';
import { seedDemoDatabase } from '../src/server/demo.js';

test('adds cumulative compressor counters to an existing demo database', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wolfmon-demo-'));
  const db = openDatabase(path.join(directory, 'demo.sqlite'));
  t.after(() => {
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  upsertParameters(db, [{ id: 'compressor', name: 'Verdichterfrequenz', unit: 'Hz' }]);
  const start = Date.parse('2026-01-01T00:00:00.000Z');
  [0, 30, 30, 0, 40, 40].forEach((value, index) => {
    insertSamples(db, [{ id: 'compressor', value, state: 'ok' }], new Date(start + index * 5 * 60000).toISOString());
  });
  seedDemoDatabase(db, new Date(start + 30 * 60000));
  const parameters = latestParameters(db);
  const starts = parameters.find((parameter) => parameter.id === 'compressor-starts');
  const hours = parameters.find((parameter) => parameter.id === 'compressor-hours');
  assert.equal(starts.name, 'Verdichterstarts');
  assert.ok(starts.value > 18750);
  assert.ok(hours.value > 6100);
});
