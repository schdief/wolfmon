import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  insertSamples, latestParameters, openDatabase, parameterIdsFor, samplesForAnalytics, sampleTimestamps,
  setSetting, getSetting, upsertParameters, latestSampleTime, successfulPolls, recordCollectorRun
} from '../src/server/database.js';
import { calculateAnalytics, compareAnalytics, isSummaryParameter, restorePollSamples } from '../src/server/analytics.js';
import { isCurveReading, isCurveSetting } from '../src/server/heating-curve.js';

const at = (minute) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

test('indexed sensor selection preserves each baseline and the complete analytics result', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  upsertParameters(db, [
    { id: 'heat', name: 'Energiemenge WW', unit: 'kWh' },
    { id: 'power', name: 'Leistungsaufnahme', unit: 'kW' },
    { id: 'setting', name: 'Startpunkt Heizkurve' },
    { id: 'outdoor', name: 'Außentemperatur' },
    { id: 'target', name: 'WP010 Soll-Spreizung' },
    { id: '27007500001', name: 'Einstellung' },
    { id: 'unused', name: 'WP009 Wertigkeit S0 Impuls' }
  ]);
  for (const minute of [0, 1, 3, 4]) {
    insertSamples(db, [
      { id: 'heat', value: 100 + minute }, { id: 'power', value: 2 },
      { id: 'setting', value: 19 }, { id: 'outdoor', value: 5 }, { id: 'unused', value: 1 },
      { id: 'target', value: 3 }, { id: '27007500001', value: 3 }
    ], at(minute));
  }
  insertSamples(db, [{ id: 'unused', value: 2 }], at(2));
  const parameterIds = parameterIdsFor(db, isSummaryParameter);
  assert.deepEqual(parameterIds, ['27007500001', 'heat', 'outdoor', 'power', 'target']);
  assert.deepEqual(parameterIdsFor(db, isCurveSetting), ['setting']);
  assert.deepEqual(parameterIdsFor(db, isCurveReading), ['outdoor']);
  const filtered = samplesForAnalytics(db, at(2), at(3), { parameterIds });
  assert.deepEqual(filtered.map(({ at, id }) => [at, id]),
    [at(1), at(3)].flatMap((time) => parameterIds.map((id) => [time, id])));
  assert.deepEqual(samplesForAnalytics(db, at(2), at(3), { parameterIds: [] }), []);
  const pollTimestamps = sampleTimestamps(db, at(2), at(3));
  assert.deepEqual(pollTimestamps, [1, 2, 3, 4].map(at));
  const analyze = (rows) => calculateAnalytics(rows, at(2), at(3), 35, { pollTimestamps });
  assert.deepEqual(analyze(filtered), analyze(samplesForAnalytics(db, at(2), at(3))));
});

test('change-only writes changes, state transitions and separate 4/60-minute heartbeats', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  upsertParameters(db, [
    { id: 'setting', name: 'Startpunkt Heizkurve' },
    { id: 'frequency', name: 'Verdichterfrequenz' },
    { id: 'power', name: 'Leistungsaufnahme (WP + EHZ)', unit: 'kW' },
    { id: 'pressure', name: 'DHK Druck Heizkreis' },
    { id: 'heat', name: 'Energiemenge HZ', unit: 'kWh' }
  ]);
  for (let minute = 0; minute <= 61; minute++) {
    insertSamples(db, [
      { id: 'setting', value: 16 },
      { id: 'frequency', value: 35 },
      { id: 'power', value: 3 },
      { id: 'pressure', value: 1.72, state: minute < 2 ? 0 : 1 },
      { id: 'heat', value: minute < 15 ? 100 : 101 }
    ], at(minute), { deduplicate: true, startedAt: at(minute) });
  }
  const times = (id) => db.prepare('SELECT sampled_at FROM samples WHERE parameter_id=? ORDER BY sampled_at')
    .all(id).map((r) => r.sampled_at);
  assert.deepEqual(times('setting'), [at(0), at(60)]);
  assert.deepEqual(times('pressure'), [at(0), at(2)]);
  assert.deepEqual(times('heat'), [at(0), at(15)]);
  assert.deepEqual(times('power'), Array.from({ length: 16 }, (_, i) => at(i * 4)));
  assert.deepEqual(times('frequency'), times('power'));
  assert.equal(latestSampleTime(db), at(61));
  const baseline = samplesForAnalytics(db, at(10), at(20));
  assert.deepEqual(baseline.filter((s) => s.id === 'setting').map((s) => s.at), [at(0)]);
  assert.deepEqual(baseline.filter((s) => s.id === 'heat').map((s) => s.value), [100, 101]);
  const polls = successfulPolls(db, at(10), at(20));
  assert.deepEqual(polls, Array.from({ length: 13 }, (_, i) => at(i + 9)));
  const rows = restorePollSamples(baseline, polls, at(10), at(20));
  const current = calculateAnalytics(rows, at(10), at(20), 35, { pollTimestamps: polls, now: at(20) });
  assert.equal(current.heatHeatingKwh, 1);
  assert.equal(current.consumptionKwh, 0.5);
  assert.equal(current.dataGaps.count, 0);
  assert.equal(compareAnalytics(current, current, rows, [], false).liveMetrics.waterPressure.value, 1.72);
});

test('successful polls remain visible without sample writes; failed polls do not count', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  upsertParameters(db, [{ id: 'static', name: 'WP009' }]);
  for (let i = 0; i <= 10; i++) {
    insertSamples(db, [{ id: 'static', value: 1 }], at(i), { deduplicate: true, startedAt: at(i) });
  }
  recordCollectorRun(db, at(14), 'error', 'offline', at(14));
  const polls = successfulPolls(db, at(0), at(20));
  assert.equal(polls.length, 11);
  const rows = samplesForAnalytics(db, at(0), at(20));
  assert.equal(rows.length, 1);
  const result = calculateAnalytics(rows, at(0), at(20), 35, { pollTimestamps: polls, now: at(20) });
  assert.deepEqual(result.dataGaps.gaps, [{ from: at(10), to: at(20), durationMinutes: 10, ongoing: true }]);
});

test('preserves fresh minute changes through change-only storage and runtime/energy analytics', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  upsertParameters(db, [
    { id: 'power', name: 'Leistungsaufnahme (WP + EHZ)', unit: 'kW' },
    { id: 'frequency', name: 'Verdichterfrequenz', unit: 'Hz' },
    { id: 'starts', name: 'Verdichterstarts' }
  ]);
  const power = [1, 2, 0, 3, 3, 0];
  const frequency = [25, 40, 0, 45, 45, 0];
  for (let minute = 0; minute <= 5; minute++) {
    insertSamples(db, [
      { id: 'power', value: power[minute] },
      { id: 'frequency', value: frequency[minute] },
      { id: 'starts', value: minute < 3 ? 100 : 101 }
    ], at(minute), { deduplicate: true, startedAt: at(minute) });
  }
  const stored = samplesForAnalytics(db, at(0), at(5));
  assert.deepEqual(stored.filter(({ id }) => id === 'frequency').map(({ at, value }) => [at, value]),
    [0, 1, 2, 3, 5].map((minute) => [at(minute), frequency[minute]]));
  const polls = successfulPolls(db, at(0), at(5));
  const rows = restorePollSamples(stored, polls, at(0), at(5));
  const result = calculateAnalytics(rows, at(0), at(5), 35, { pollTimestamps: polls, now: at(5) });
  assert.equal(result.consumptionKwh, 0.14);
  assert.equal(result.compressorStarts, 1);
  assert.equal(result.averageRunTimeMinutes, 4);
  assert.equal(result.series[0].compressorRunMinutes, 4);
  assert.equal(result.series[0].averageRunTimeMinutes, 4);
  assert.equal(result.dataGaps.count, 0);
});

test('persists parameter metadata and readings and includes the boundary sample for analysis', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wolfmon-db-'));
  const filename = path.join(folder, 'data.sqlite');
  try {
    const db = openDatabase(filename);
    upsertParameters(db, [{ id: '1', parameterId: 12, name: 'S0 Stromzähler', unit: 'kWh', tab: 'Energie' }]);
    insertSamples(db, [{ id: '1', value: 12 }], '2026-01-01T00:00:00.000Z');
    insertSamples(db, [{ id: '1', value: 13 }], '2026-01-01T01:00:00.000Z');
    setSetting(db, 'electricityPriceCents', 37.5);
    assert.equal(getSetting(db, 'electricityPriceCents'), '37.5');
    assert.equal(latestParameters(db)[0].value, 13);
    const selected = samplesForAnalytics(db, '2026-01-01T00:30:00.000Z', '2026-01-01T01:30:00.000Z');
    assert.deepEqual(selected.map((sample) => sample.value), [12, 13]);
    db.close();
    const reopened = openDatabase(filename);
    assert.equal(latestParameters(reopened)[0].value, 13);
    reopened.close();
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
