import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBadge } from '../src/server/badge.js';

const now = Date.parse('2026-01-01T12:00:00.000Z');
const ago = (minutes) => new Date(now - minutes * 60000).toISOString();
const light = (level, reason) => ({ trafficLight: { level, reason } });
const build = (overrides = {}, metrics = {}) => buildBadge({
  mode: 'live',
  summary: { jaz: 4.21, metrics, liveMetrics: { electricalPowerKw: { value: 1.14, ...light('neutral', '') } } },
  operatingMode: { label: 'Heizbetrieb' },
  faultCode: 0,
  latestSampleAt: ago(1),
  collector: { status: 'ok', message: null },
  now,
  ...overrides
});

test('stays ok with only warnings and summarizes mode, power and JAZ', () => {
  const badge = build({}, { jaz: light('warn', 'JAZ niedrig.') });
  assert.equal(badge.state, 'ok');
  assert.equal(badge.headline, 'Wärmepumpe OK');
  assert.equal(badge.detail, 'Heizbetrieb · 1,1 kW · JAZ 4,2');
  assert.equal(badge.badAlertCount, 0);
  assert.equal(badge.topAlert, null);
});

test('alerts on red lights and counts the combined cycling warning once', () => {
  const badge = build({}, {
    compressorStarts: light('bad', 'Häufiges Takten. Kurze Laufzeit.'),
    startsPerDay: light('bad', 'Häufiges Takten. Kurze Laufzeit.'),
    averageRunTimeMinutes: light('bad', 'Kurze Laufzeit.'),
    jaz: light('bad', 'JAZ niedrig.')
  });
  assert.equal(badge.state, 'alert');
  assert.equal(badge.headline, 'Wärmepumpe auffällig');
  assert.equal(badge.badAlertCount, 2);
  assert.equal(badge.topAlert, 'Taktung: Häufiges Takten. Kurze Laufzeit.');
  assert.equal(badge.detail, `${badge.topAlert} (+1 weitere)`);
});

test('reports fault codes and low flow as plant faults without double-counting flow', () => {
  assert.equal(build({ faultCode: 107 }).detail, 'Störcode 107');
  const lowFlow = build({ operatingMode: { label: 'Durchflussmangel', isLowFlow: true } });
  assert.equal(lowFlow.headline, 'Anlagenstörung');
  assert.equal(lowFlow.badAlertCount, 1);
  const withMetric = buildBadge({
    mode: 'live', operatingMode: { isLowFlow: true }, latestSampleAt: ago(1), collector: { status: 'ok' }, now,
    summary: { metrics: {}, liveMetrics: { flowRate: light('bad', 'Durchflussmangel.') } }
  });
  assert.equal(withMetric.badAlertCount, 1);
});

test('collector errors and ongoing gaps take precedence over alerts in live mode', () => {
  const failed = build({ collector: { status: 'error', message: 'Abruf fehlgeschlagen.' }, faultCode: 1 });
  assert.equal(failed.state, 'collector_issue');
  assert.equal(failed.detail, 'Abruf fehlgeschlagen.');
  assert.equal(failed.collectorMessage, 'Abruf fehlgeschlagen.');
  assert.equal(failed.ongoingGapMinutes, 0);

  const stale = build({ latestSampleAt: ago(12) });
  assert.equal(stale.state, 'collector_issue');
  assert.equal(stale.headline, 'Datensammlung gestört');
  assert.equal(stale.detail, 'Keine neuen Daten seit 12 Min.');
  assert.equal(stale.ongoingGapMinutes, 12);

  assert.equal(build({ latestSampleAt: ago(5.5) }).state, 'ok');
  assert.equal(build({ latestSampleAt: null }).state, 'collector_issue');
  assert.equal(build({ mode: 'demo', latestSampleAt: ago(60), collector: { status: 'demo' } }).state, 'ok');
});
