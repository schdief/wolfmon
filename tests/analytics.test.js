import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateAnalytics, calculateSeasonalTargets, compareAnalytics, isHotWaterActive, restorePollSamples } from '../src/server/analytics.js';
import { KFW55_PROFILE } from '../src/server/building-profile.js';

const from = '2026-01-01T00:00:00.000Z';
const to = '2026-01-01T02:00:00.000Z';
const row = (id, name, at, value, unit) => ({ id, name, at, value, unit });

test('preserves the last minute of a plateau without integrating across a real outage', () => {
  const at = (m) => new Date(Date.parse(from) + m * 60000).toISOString();
  const pollTimestamps = [0, 1, 2, 3, 4, 5, 6, 16, 17, 18].map(at);
  const raw = [0, 4, 6, 16].map((m) => row('p', 'Leistungsaufnahme', at(m), m < 6 ? 3 : 6, 'kW'));
  const restored = restorePollSamples(raw, pollTimestamps, from, at(18));
  const options = { pollTimestamps, now: at(18) };
  const result = calculateAnalytics(restored, from, at(18), 35, options);
  assert.equal(result.consumptionKwhPrecise, (5 * 3 + 4.5 + 2 * 6) / 60);
  assert.deepEqual(result.dataGaps.gaps, [{ from: at(6), to: at(16), durationMinutes: 10, ongoing: false }]);
  assert.equal(calculateAnalytics(raw, from, at(18), 35, { ...options, pollTimestamps: [] }).dataGaps.count, 1);
});

function polls(offsets, options = {}, start = 0, end = 120) {
  const at = (minute) => new Date(Date.parse(from) + minute * 60000).toISOString();
  const samples = offsets.flatMap((minute) => [
    row('temp', 'Außentemperatur', at(minute), 4, '°C'),
    row('power', 'Leistungsaufnahme', at(minute), 1, 'kW')
  ]);
  return calculateAnalytics(samples, at(start), at(end), 35, { now: at(end), ...options });
}

test('ignores pre-logging time, continuous polls and the end of static five-minute demo data', () => {
  for (const result of [polls([]), polls([118, 119, 120]), polls([5, 10, 15], { demo: true })]) {
    assert.deepEqual(result.dataGaps, { count: 0, totalMissingMinutes: 0, gaps: [] });
    assert.ok(result.series.every((bucket) => !bucket.hasGap && bucket.missingMinutes === 0));
  }
});

test('counts distinct poll gaps once and sums overlaps in each hourly bucket', () => {
  const result = polls([119, 42, 83, 120]);
  assert.deepEqual(result.dataGaps, {
    count: 2, totalMissingMinutes: 77, gaps: [
      { from: '2026-01-01T00:42:00.000Z', to: '2026-01-01T01:23:00.000Z', durationMinutes: 41, ongoing: false },
      { from: '2026-01-01T01:23:00.000Z', to: '2026-01-01T01:59:00.000Z', durationMinutes: 36, ongoing: false }
    ]
  });
  assert.deepEqual(result.series.map((bucket) => [bucket.hasGap, bucket.missingMinutes]), [[true, 18], [true, 59]]);
});

test('clips outages at range boundaries, retaining entirely missing buckets and stopping at now', () => {
  const result = polls([5], { now: '2026-01-01T02:10:00Z' }, 50, 180);
  assert.deepEqual(result.dataGaps.gaps, [{
    from: '2026-01-01T00:50:00.000Z', to: '2026-01-01T02:10:00.000Z', durationMinutes: 80, ongoing: true
  }]);
  assert.deepEqual(result.series.map((bucket) => bucket.missingMinutes), [10, 60, 10]);
  const past = polls([58], { now: to, nextSampleAt: '2026-01-01T01:10:00Z' }, 55, 60);
  assert.equal(past.dataGaps.totalMissingMinutes, 2);
  assert.equal(past.dataGaps.gaps[0].ongoing, false);
});

test('calculates heat, measured electricity, JAZ and costs across counter resets', () => {
  const samples = [
    row('hz', 'Energiemenge HZ', '2025-12-31T23:59:00.000Z', 100, 'kWh'),
    row('hz', 'Energiemenge HZ', '2026-01-01T01:00:00.000Z', 110, 'kWh'),
    row('hz', 'Energiemenge HZ', '2026-01-01T02:00:00.000Z', 5, 'kWh'),
    row('ww', 'Energiemenge WW', '2025-12-31T23:59:00.000Z', 20, 'kWh'),
    row('ww', 'Energiemenge WW', '2026-01-01T02:00:00.000Z', 22, 'kWh'),
    row('s0', 'S0 Stromzähler', '2025-12-31T23:59:00.000Z', 10, 'kWh'),
    row('s0', 'S0 Stromzähler', '2026-01-01T01:00:00.000Z', 12, 'kWh'),
    row('s0', 'S0 Stromzähler', '2026-01-01T01:30:00.000Z', 0.5, 'kWh'),
    row('s0', 'S0 Stromzähler', '2026-01-01T02:00:00.000Z', 1.5, 'kWh')
  ];
  const result = calculateAnalytics(samples, from, to, 30);
  assert.equal(result.heatEnergyKwh, 16.82);
  assert.ok(result.heatHeatingKwh > result.heatHotWaterKwh);
  assert.equal(result.heatHeatingAvailable, true);
  assert.equal(result.heatHotWaterAvailable, true);
  assert.equal(result.consumptionKwh, 3.47);
  assert.equal(result.consumptionMethod, 'gemessen');
  assert.equal(result.jaz, 4.85);
  assert.equal(result.electricityCost, 1.04);
  assert.ok(result.series.length > 0);
});

test('integrates power readings when the S0 counter has no positive reading', () => {
  const samples = [
    row('draw', 'Leistungsaufnahme (WP + EHZ)', from, 1000, 'W'),
    row('draw', 'Leistungsaufnahme (WP + EHZ)', '2026-01-01T00:01:00.000Z', 1000, 'W'),
    row('draw', 'Leistungsaufnahme (WP + EHZ)', '2026-01-01T00:02:00.000Z', 1000, 'W'),
    row('thermal', 'Wärmeleistung', from, 3, 'kW'),
    row('thermal', 'Wärmeleistung', '2026-01-01T00:01:00.000Z', 3, 'kW'),
    row('thermal', 'Wärmeleistung', '2026-01-01T00:02:00.000Z', 3, 'kW'),
    row('s0', 'S0 Stromzähler', from, 0, 'kWh'),
    row('s0', 'S0 Stromzähler', '2026-01-01T00:02:00.000Z', 0, 'kWh')
  ];
  const result = calculateAnalytics(samples, from, '2026-01-01T00:02:00.000Z', 40);
  assert.equal(result.consumptionMethod, 'integriert');
  assert.equal(result.consumptionKwh, 0.03);
  assert.equal(result.heatMethod, 'integriert');
  assert.equal(result.heatEnergyKwh, 0.1);
  assert.equal(result.jaz, 3);
  assert.ok(result.series.some((point) => point.consumptionKwh > 0));
});

test('uses one thermal sensor when heat counters are unchanged and waits when no heat is available', () => {
  const end = '2026-01-01T01:00:00.000Z';
  const samples = [];
  for (let minute = 0; minute <= 60; minute++) {
    const at = new Date(Date.parse(from) + minute * 60000).toISOString();
    samples.push(row('hz', 'Energiemenge HZ', at, 100, 'kWh'),
      row('ww', 'Energiemenge WW', at, 50, 'kWh'),
      row('power', 'Leistungsaufnahme', at, 1, 'kW'),
      row('secondary', 'Aktuelle Sekundärleistung', at, 5, 'kW'),
      row('heat', 'Heizleistung', at, 3, 'kW'));
  }
  const current = calculateAnalytics(samples, from, end);
  assert.equal(current.heatEnergyKwh, 3);
  assert.equal(current.profileHeatEnergyKwh, 3);
  assert.equal(current.jaz, 3);
  assert.equal(current.heatMethod, 'integriert (Zähler unverändert)');
  assert.equal(current.heatHeatingAvailable, false);
  assert.equal(current.heatHotWaterAvailable, false);
  assert.equal(current.series[0].heatKwh, 3);
  assert.equal(current.series[0].jaz, 3);
  const withoutThermal = samples.filter((r) => !['secondary', 'heat'].includes(r.id));
  const waiting = calculateAnalytics(withoutThermal, from, end);
  assert.equal(waiting.jaz, null);
  assert.equal(waiting.series[0].jaz, null);
  const compared = compareAnalytics(waiting, waiting, withoutThermal, [], false);
  assert.equal(compared.metrics.jaz.trafficLight.level, 'neutral');
  assert.match(compared.metrics.jaz.trafficLight.reason, /Wartet auf Wärmezähler/);
  assert.match(compared.metrics.heatHeatingKwh.trafficLight.reason, /Zähler noch nicht aktualisiert/);
});

test('splits integrated heat at mode transitions and excludes defrost without crossing gaps', () => {
  const end = '2026-01-01T01:00:00.000Z';
  const at = (m) => new Date(Date.parse(from) + m * 60000).toISOString();
  const samples = [];
  for (let minute = 0; minute <= 60; minute++) {
    samples.push(row('hz', 'Energiemenge HZ', at(minute), 100, 'kWh'),
      row('ww', 'Energiemenge WW', at(minute), 50, 'kWh'),
      row('power', 'Leistungsaufnahme', at(minute), 1, 'kW'),
      row('heat', 'Heizleistung', at(minute), 3, 'kW'));
  }
  samples.push(row('mode', 'Betriebsart Heizgerät', at(0), 10),
    row('mode', 'Betriebsart Heizgerät', at(20.5), 8),
    row('mode', 'Betriebsart Heizgerät', at(40), 6),
    row('mode', 'Betriebsart Heizgerät', at(50), 7),
    row('valve', '3WUV HZ/WW 3-Wege-Umschaltventil', at(0), 0));
  const result = calculateAnalytics(samples, from, end);
  assert.equal(result.heatEnergyKwh, 3);
  assert.equal(result.heatHeatingKwh, 1.03);
  assert.equal(result.heatHotWaterKwh, 1.48);
  assert.equal(result.heatHeatingAvailable, true);
  assert.equal(result.heatHotWaterAvailable, true);
  assert.equal(result.heatSplitMethod, 'integriert (nach Betriebsart)');
  assert.equal(result.series[0].heatHeatingKwh, 1.025);
  assert.equal(result.series[0].heatHotWaterKwh, 1.475);
  const comparison = compareAnalytics(result, result, samples, [], false);
  assert.notEqual(comparison.metrics.heatHeatingKwh.trafficLight.reason, 'Zähler noch nicht aktualisiert.');
  const valveOnly = samples.filter((r) => r.id !== 'mode');
  valveOnly.push(row('valve', '3WUV HZ/WW 3-Wege-Umschaltventil', at(30), 1));
  const valveResult = calculateAnalytics(valveOnly, from, end);
  assert.equal(valveResult.heatHeatingKwh, 1.5);
  assert.equal(valveResult.heatHotWaterKwh, 1.5);
  const unknownStart = samples.filter((r) => r.id !== 'valve' && !(r.id === 'mode' && r.value === 10));
  assert.equal(calculateAnalytics(unknownStart, from, end).heatHeatingAvailable, false);
  const unknownMode = samples.map((r) => r.id === 'mode' && r.value === 10 ? { ...r, value: 99 } : r);
  assert.equal(calculateAnalytics(unknownMode, from, end).heatHeatingAvailable, false);
  const gap = samples.filter((r) => r.id !== 'heat' || Date.parse(r.at) < Date.parse(at(10)) || Date.parse(r.at) > Date.parse(at(20)));
  assert.ok(calculateAnalytics(gap, from, end).heatHeatingKwh < result.heatHeatingKwh);
});

test('formats JAZ assessment in German and explains both profile thresholds', () => {
  const samples = [row('power', 'Leistungsaufnahme', from, 1, 'kW'),
    row('power', 'Leistungsaufnahme', '2026-01-01T00:01:00Z', 1, 'kW'),
    row('heat', 'Heizleistung', from, 3.7, 'kW'),
    row('heat', 'Heizleistung', '2026-01-01T00:01:00Z', 3.7, 'kW')];
  const current = calculateAnalytics(samples, from, '2026-01-01T00:01:00Z');
  const reason = compareAnalytics(current, current, samples, [], false).metrics.jaz.trafficLight.reason;
  assert.match(reason, /JAZ 3,7.*DIN-Nachweis \(3,31\).*Praxisziel \(4,2\)/);
});

test('handles null units on Wolf counters, frequency, and power samples', () => {
  const to = '2026-01-01T00:01:00.000Z';
  const samples = [
    row('power', 'Leistungsaufnahme (WP + EHZ)', from, 1000, null),
    row('power', 'Leistungsaufnahme (WP + EHZ)', to, 1000, null),
    row('s0-setting', 'WP110 Wertigkeit der S0-Impulse CHA', from, 1000, null),
    row('s0-setting', 'WP110 Wertigkeit der S0-Impulse CHA', to, 1000, null),
    row('starts', 'Verdichterstarts', from, 33214, null),
    row('starts', 'Verdichterstarts', to, 33215, null),
    row('frequency', 'Verdichterfrequenz', from, 0, null),
    row('frequency', 'Verdichterfrequenz', to, 25, null)
  ];
  const result = calculateAnalytics(samples, from, to, 35);
  assert.equal(result.consumptionMethod, 'integriert');
  assert.equal(result.consumptionKwh, 0.02);
  assert.equal(result.compressorStarts, 1);
  assert.equal(result.compressorStartsMethod, 'Zähler');
});

test('ignores Wolf S0 impulse settings and hourly start limits in favor of measured counters', () => {
  const fromMs = new Date(from).getTime();
  const to = '2026-01-01T01:00:00.000Z';
  const samples = [];
  for (let minute = 0; minute <= 60; minute += 1) {
    const at = new Date(fromMs + minute * 60000).toISOString();
    samples.push(
      row('power', 'Leistungsaufnahme (WP + EHZ)', at, 1.1, 'kW'),
      row('s0-cha', 'WP110 Wertigkeit der S0-Impulse CHA', at, 1000, 'pls/kWh'),
      row('s0-feed', 'WP111 Wertigkeit der S0-Impulse Einspeisezähler', at, 1000, 'pls/kWh'),
      row('start-limit', 'WP121 Verdichter max. Starts pro Stunde', at, 6, 'Starts/h'),
      row('starts', 'Verdichterstarts', at, 33210 + Math.floor(minute / 15), 'Starts')
    );
  }
  const current = calculateAnalytics(samples, from, to, 35);
  const result = compareAnalytics(current, current, samples, [], false);
  assert.equal(result.consumptionMethod, 'integriert');
  assert.equal(result.consumptionKwh, 1.1);
  assert.equal(result.compressorStarts, 4);
  assert.equal(result.measurementCoverage.sufficient, true);
});

test('matches measured Wolf temperatures instead of heating-curve and operating limits', () => {
  const at = '2026-01-01T01:00:00.000Z';
  const samples = [
    row('outside-measured', 'Gemittelte Außentemperatur', at, 2, '°C'),
    row('outside-measured-now', 'Außentemperatur', at, 4, '°C'),
    row('outside-norm', 'Normaußentemperatur Heizkurve', at, -14, '°C'),
    row('outside-correction', 'A15 Korrektur Außentemperatur', at, 0, '°C'),
    row('outside-cooling', 'WP053 Aussentemp. Freigabe Kühlbetrieb', at, 25, '°C'),
    row('flow-measured', 'KF Kesseltemperatur', at, 31.7, '°C'),
    row('flow-curve', 'Vorlauftemperatur Heizkurve', at, 33, '°C'),
    row('flow-pool', 'WP045 Vorlauftemperatur für Poolbetrieb', at, 50, '°C'),
    row('flow-cooling-min', 'WP054 Min. Vorlauftemperatur für Kühlbetrieb', at, 18, '°C'),
    row('return-measured', 'RL Rücklauffühler', at, 27.7, '°C'),
    row('return-correction', 'Korrektur T_Rücklauf', at, 0.2, '°C')
  ];
  const current = calculateAnalytics(samples, from, at);
  const result = compareAnalytics(current, current, samples, [], false);
  assert.equal(result.kfw55.averageOutdoorTemperatureC, 3);
  assert.equal(result.liveMetrics.supplyTemperature.value, 31.7);
  assert.equal(result.liveMetrics.spread.value, 4);
  assert.equal(result.liveMetrics.spread.unit, 'K');
});

test('does not invent energy across outages longer than the configured maximum gap', () => {
  const samples = [
    row('power', 'Leistungsaufnahme', from, 4000, 'W'),
    row('power', 'Leistungsaufnahme', '2026-01-01T00:10:00.000Z', 4000, 'W'),
    row('heat', 'Wärmeleistung', from, 6, 'kW'),
    row('heat', 'Wärmeleistung', '2026-01-01T00:10:00.000Z', 6, 'kW')
  ];
  const result = calculateAnalytics(samples, from, '2026-01-01T00:10:00.000Z', 35);
  assert.equal(result.consumptionKwh, 0);
  assert.equal(result.heatEnergyKwh, 0);
  assert.equal(result.jaz, null);
});

test('uses an S0 meter once it has a positive reading even if its initial sample was zero', () => {
  const samples = [
    row('s0', 'S0 Stromzähler', from, 0, 'kWh'),
    row('s0', 'S0 Stromzähler', '2026-01-01T00:01:00.000Z', 0.1, 'kWh'),
    row('draw', 'Leistungsaufnahme (WP + EHZ)', from, 1000, 'W'),
    row('draw', 'Leistungsaufnahme (WP + EHZ)', '2026-01-01T00:01:00.000Z', 1000, 'W')
  ];
  const result = calculateAnalytics(samples, from, '2026-01-01T00:01:00.000Z', 35);
  assert.equal(result.consumptionMethod, 'gemessen');
  assert.equal(result.consumptionKwh, 0.1);
});

test('calculates compressor starts and runtime from cumulative counters with reset protection', () => {
  const samples = [
    row('starts', 'Verdichterstarts', from, 100, 'Starts'),
    row('starts', 'Verdichterstarts', '2026-01-01T01:00:00.000Z', 104, 'Starts'),
    row('starts', 'Verdichterstarts', to, 2, 'Starts'),
    row('hours', 'Betriebsstunden Verdichter', from, 500, 'h'),
    row('hours', 'Betriebsstunden Verdichter', '2026-01-01T01:00:00.000Z', 501, 'h'),
    row('hours', 'Betriebsstunden Verdichter', to, 502, 'h')
  ];
  const result = calculateAnalytics(samples, from, to);
  assert.equal(result.compressorStarts, 6);
  assert.equal(result.compressorStartsMethod, 'Zähler');
  assert.equal(result.startsPerDay, 72);
  assert.equal(result.averageRunTimeMinutes, 20);
  assert.equal(result.compressorRunTimeMethod, 'Betriebsstundenzähler');
  assert.equal(result.series.reduce((sum, point) => sum + point.compressorStarts, 0), 6);
});

test('estimates starts and runtime from compressor-frequency edges only when counters are absent', () => {
  const readings = [
    ['00:00', 0], ['00:01', 25], ['00:05', 30], ['00:10', 0],
    ['00:15', 0], ['00:20', 25], ['00:25', 30], ['00:30', 0]
  ].map(([time, value]) => row('frequency', 'Verdichterfrequenz', `2026-01-01T${time}:00.000Z`, value, 'Hz'));
  const result = calculateAnalytics(readings, from, '2026-01-01T00:30:00.000Z');
  assert.equal(result.compressorStarts, 2);
  assert.equal(result.compressorStartsMethod, 'Frequenz-Flanken (geschätzt)');
  assert.equal(result.compressorRunTimeMethod, 'Frequenz-Laufzeit');
  assert.equal(result.averageRunTimeMinutes, 9.5);
});

test('splits frequency runtime across hourly boundaries, excluding outages and preferring frequency over hours', () => {
  const at = (minute) => new Date(Date.parse(from) + minute * 60000).toISOString();
  const samples = Array.from({ length: 121 }, (_, minute) => minute)
    .filter((minute) => minute <= 34 || minute >= 46)
    .map((minute) => row('frequency', 'Verdichterfrequenz', at(minute),
      (minute >= 5 && minute < 65) || (minute >= 80 && minute < 110) ? 30 : 0, 'Hz'));
  samples.push(row('hours', 'Betriebsstunden Verdichter', from, 100, 'h'),
    row('hours', 'Betriebsstunden Verdichter', to, 110, 'h'));
  const result = calculateAnalytics(samples, from, to);
  assert.equal(result.compressorRunTimeSeriesMethod, 'Frequenz-Laufzeit');
  assert.deepEqual(result.series.map(({ compressorRunHours, compressorRunMinutes, averageRunTimeMinutes }) =>
    [compressorRunHours, compressorRunMinutes, averageRunTimeMinutes]),
  [[0.72, 43, 43], [0.58, 35, 35]]);
});

test('distributes operating-hours counter deltas and resets when frequency is absent', () => {
  const samples = [
    row('hours', 'Betriebsstunden Verdichter', from, 10, 'h'),
    row('hours', 'Betriebsstunden Verdichter', '2026-01-01T01:00:00.000Z', 11, 'h'),
    row('hours', 'Betriebsstunden Verdichter', to, 0.5, 'h'),
    row('starts', 'Verdichterstarts', from, 4, 'Starts'),
    row('starts', 'Verdichterstarts', '2026-01-01T01:00:00.000Z', 6, 'Starts'),
    row('starts', 'Verdichterstarts', to, 6, 'Starts')
  ];
  const result = calculateAnalytics(samples, from, to);
  assert.equal(result.compressorRunTimeSeriesMethod, 'Betriebsstundenzähler (verteilt)');
  assert.deepEqual(result.series.map(({ compressorRunHours, compressorRunMinutes, averageRunTimeMinutes }) =>
    [compressorRunHours, compressorRunMinutes, averageRunTimeMinutes]),
  [[1, 60, 30], [0.5, 30, null]]);
});

test('preserves frequency runtime for daily, weekly and monthly intervals and honors maxGapMs', () => {
  const at = (minute) => new Date(Date.parse(from) + minute * 60000).toISOString();
  const samples = [row('frequency', 'Verdichterfrequenz', at(0), 30, 'Hz'),
    row('frequency', 'Verdichterfrequenz', at(4), 30, 'Hz'),
    row('frequency', 'Verdichterfrequenz', at(8), 0, 'Hz')];
  for (const [days, interval] of [[3, 'day'], [60, 'week'], [220, 'month']]) {
    const result = calculateAnalytics(samples, from, at(days * 1440));
    assert.equal(result.interval, interval);
    assert.equal(result.series.reduce((sum, point) => sum + point.compressorRunMinutes, 0), 8);
    assert.equal(result.series.find((point) => point.compressorRunMinutes > 0).averageRunTimeMinutes, null);
    assert.equal(calculateAnalytics(samples, from, at(days * 1440), 35, { maxGapMs: 180000 })
      .series.reduce((sum, point) => sum + point.compressorRunMinutes, 0), 0);
  }
});

test('attaches traffic-light thresholds and a correctly polarized prior-period trend', () => {
  const current = calculateAnalytics([
    row('s0', 'S0 Stromzähler', from, 0, 'kWh'),
    row('s0', 'S0 Stromzähler', to, 8, 'kWh'),
    row('hz', 'Energiemenge HZ', from, 0, 'kWh'),
    row('hz', 'Energiemenge HZ', to, 32, 'kWh'),
    row('starts', 'Verdichterstarts', from, 0, 'Starts'),
    row('starts', 'Verdichterstarts', to, 4, 'Starts')
  ], from, to, 30);
  const previousFrom = '2025-12-31T22:00:00.000Z';
  const previous = calculateAnalytics([
    row('s0', 'S0 Stromzähler', previousFrom, 0, 'kWh'),
    row('s0', 'S0 Stromzähler', from, 10, 'kWh'),
    row('hz', 'Energiemenge HZ', previousFrom, 0, 'kWh'),
    row('hz', 'Energiemenge HZ', from, 30, 'kWh'),
    row('starts', 'Verdichterstarts', previousFrom, 0, 'Starts'),
    row('starts', 'Verdichterstarts', from, 8, 'Starts')
  ], previousFrom, from, 30);
  const result = compareAnalytics(current, previous, [], [], true);
  assert.equal(result.metrics.jaz.trafficLight.level, 'warn');
  assert.equal(result.metrics.jaz.trend.sentiment, 'better');
  assert.equal(result.metrics.consumptionKwh.trend.sentiment, 'better');
  assert.equal(result.metrics.startsPerDay.trend.sentiment, 'better');
  const withoutPrevious = compareAnalytics(current, previous, [], [], false);
  assert.equal(withoutPrevious.metrics.jaz.trend.label, 'Kein Vorzeitraum');
});

function localRange(year, month, day, days) {
  const start = new Date(year, month, day);
  const end = new Date(year, month, day + days);
  return { from: start.toISOString(), to: new Date(end.getTime() - 1).toISOString() };
}

test('distributes seasonal KfW targets by monthly heating degree days and leap-year days', () => {
  const fullYear = localRange(2024, 0, 1, 366);
  const annual = calculateSeasonalTargets(KFW55_PROFILE, fullYear.from, fullYear.to);
  assert.equal(annual.days, 366);
  assert.ok(Math.abs(annual.heatHeatingKwh - KFW55_PROFILE.annualHeatHeatingKwh) < 0.01);
  assert.ok(Math.abs(annual.hotWaterKwh - KFW55_PROFILE.annualHeatHotWaterKwh) < 0.01);
  assert.ok(Math.abs(annual.electricityWpKwh - KFW55_PROFILE.annualElectricityWpKwh) < 0.01);

  const january = localRange(2025, 0, 1, 31);
  const july = localRange(2025, 6, 1, 31);
  const winter = calculateSeasonalTargets(KFW55_PROFILE, january.from, january.to);
  const summer = calculateSeasonalTargets(KFW55_PROFILE, july.from, july.to);
  assert.ok(winter.heatHeatingKwh > summer.heatHeatingKwh * 10);
  assert.ok(summer.hotWaterKwh > 0);
});

function evaluateProfileMetric(options = {}) {
  const range = localRange(options.year ?? 2025, 0, 1, 2);
  const last = range.to;
  const first = range.from;
  const endJazHeat = (options.jaz ?? 4) * (options.electricityKwh ?? 1);
  const starts = options.starts ?? 0;
  const hours = options.hours ?? 0;
  const samples = [
    row('s0', 'S0 Stromzähler', first, 0, 'kWh'),
    row('s0', 'S0 Stromzähler', last, options.electricityKwh ?? 1, 'kWh'),
    row('hz', 'Energiemenge HZ', first, 0, 'kWh'),
    row('hz', 'Energiemenge HZ', last, endJazHeat, 'kWh'),
    row('outside', 'Außentemperatur', first, options.outdoorC ?? 4, '°C'),
    row('outside', 'Außentemperatur', last, options.outdoorC ?? 4, '°C'),
    row('flow', 'Vorlauftemperatur', last, options.flowC ?? 30, '°C'),
    row('return', 'Rücklauftemperatur', last, (options.flowC ?? 30) - (options.spread ?? 5), '°C')
  ];
  if (options.targetSpread != null) {
    samples.push(row('wp010', 'WP010 Soll-Spreizung', first, options.targetSpread, 'K'));
  }
  if (options.hotWaterActive) samples.push(row('dhw', 'Warmwasserbereitung aktiv', last, 1, ''));
  if (options.heaterPowerKw != null) samples.push(row('heater', 'Heizstab-Leistung', last, options.heaterPowerKw, 'kW'));
  if (options.starts != null) {
    samples.push(row('starts', 'Verdichterstarts', first, 0, 'Starts'));
    samples.push(row('starts', 'Verdichterstarts', last, starts, 'Starts'));
  }
  if (options.hours != null) {
    samples.push(row('hours', 'Betriebsstunden Verdichter', first, 0, 'h'));
    samples.push(row('hours', 'Betriebsstunden Verdichter', last, hours, 'h'));
  }
  const current = calculateAnalytics(samples, first, last);
  return compareAnalytics(current, current, samples, [], false);
}

test('uses KfW-55 JAZ thresholds with a fair frost adjustment', () => {
  assert.equal(evaluateProfileMetric({ jaz: 4.2 }).metrics.jaz.trafficLight.level, 'good');
  assert.equal(evaluateProfileMetric({ jaz: 3.31 }).metrics.jaz.trafficLight.level, 'warn');
  assert.equal(evaluateProfileMetric({ jaz: 3.3 }).metrics.jaz.trafficLight.level, 'bad');
  assert.equal(evaluateProfileMetric({ jaz: 3.5, outdoorC: -3 }).metrics.jaz.trafficLight.level, 'good');
  assert.equal(evaluateProfileMetric({ jaz: 2.8, outdoorC: -3 }).metrics.jaz.trafficLight.level, 'warn');
  assert.match(evaluateProfileMetric({ jaz: 3, outdoorC: -3 }).metrics.jaz.trafficLight.reason, /Frostperiode/);
  assert.equal(evaluateProfileMetric({ jaz: 2.79, outdoorC: -3 }).metrics.jaz.trafficLight.level, 'bad');
});

test('rates seasonal electricity and heat against the configured profile targets', () => {
  const range = localRange(2025, 0, 1, 31);
  const targets = calculateSeasonalTargets(KFW55_PROFILE, range.from, range.to);
  const make = (ratio) => {
    const samples = [
      row('s0', 'S0 Stromzähler', range.from, 0, 'kWh'),
      row('s0', 'S0 Stromzähler', range.to, targets.electricityWpKwh * ratio, 'kWh'),
      row('hz', 'Energiemenge HZ', range.from, 0, 'kWh'),
      row('hz', 'Energiemenge HZ', range.to, targets.heatTotalKwh * ratio, 'kWh')
    ];
    const current = calculateAnalytics(samples, range.from, range.to);
    return compareAnalytics(current, current, samples, [], false);
  };
  assert.equal(make(1).metrics.consumptionKwh.trafficLight.level, 'good');
  assert.equal(make(1).metrics.heatEnergyKwh.trafficLight.level, 'good');
  assert.equal(make(1.01).metrics.consumptionKwh.trafficLight.level, 'warn');
  assert.equal(make(1.2).metrics.heatEnergyKwh.trafficLight.level, 'warn');
  assert.equal(make(1.21).metrics.consumptionKwh.trafficLight.level, 'bad');
  assert.ok(make(1).kfw55.annualizedWpKwhPerM2 > 0);
});

test('splits heating and hot-water counter energy and evaluates each seasonal target', () => {
  const range = localRange(2025, 0, 1, 365);
  const targets = calculateSeasonalTargets(KFW55_PROFILE, range.from, range.to);
  const samples = [
    row('heating', 'Energiemenge HZ', range.from, 0, 'kWh'),
    row('heating', 'Energiemenge HZ', range.to, KFW55_PROFILE.annualHeatHeatingKwh, 'kWh'),
    row('hot-water', 'Energiemenge WW', range.from, 0, 'kWh'),
    row('hot-water', 'Energiemenge WW', range.to, KFW55_PROFILE.annualHeatHotWaterKwh, 'kWh')
  ];
  const current = calculateAnalytics(samples, range.from, range.to);
  const result = compareAnalytics(current, current, samples, [], false);

  assert.equal(current.heatHeatingKwh, 6926);
  assert.equal(current.heatHotWaterKwh, 3777);
  assert.equal(current.heatHeatingAvailable, true);
  assert.equal(current.heatHotWaterAvailable, true);
  assert.ok(Math.abs(current.profileHeatEnergyKwh - 10703) < 0.01);
  assert.ok(Math.abs(current.series.reduce((sum, point) => sum + point.heatHeatingKwh, 0) - 6926) < 0.01);
  assert.ok(Math.abs(current.series.reduce((sum, point) => sum + point.heatHotWaterKwh, 0) - 3777) < 0.01);
  assert.equal(result.kfw55.actualHeatHeatingKwh, 6926);
  assert.equal(result.kfw55.actualHeatHotWaterKwh, 3777);
  assert.ok(Math.abs(result.kfw55.heatHeatingPercentOfTarget - 100) < 0.1);
  assert.ok(Math.abs(result.kfw55.heatHotWaterPercentOfTarget - 100) < 0.1);
  assert.equal(result.metrics.heatHeatingKwh.trafficLight.level, 'good');
  assert.equal(result.metrics.heatHotWaterKwh.trafficLight.level, 'good');

  const previousRange = localRange(2024, 0, 1, 366);
  const previousSamples = [
    row('heating', 'Energiemenge HZ', previousRange.from, 0, 'kWh'),
    row('heating', 'Energiemenge HZ', previousRange.to, 7000, 'kWh'),
    row('hot-water', 'Energiemenge WW', previousRange.from, 0, 'kWh'),
    row('hot-water', 'Energiemenge WW', previousRange.to, 3800, 'kWh')
  ];
  const previous = calculateAnalytics(previousSamples, previousRange.from, previousRange.to);
  const withPrevious = compareAnalytics(current, previous, samples, previousSamples, true);
  assert.equal(withPrevious.metrics.heatHeatingKwh.trend.sentiment, 'better');
  assert.equal(withPrevious.metrics.heatHotWaterKwh.trend.sentiment, 'better');

  const evaluateRatio = (ratio) => {
    const ratioSamples = [
      row('heating', 'Energiemenge HZ', range.from, 0, 'kWh'),
      row('heating', 'Energiemenge HZ', range.to, targets.heatHeatingKwh * ratio, 'kWh'),
      row('hot-water', 'Energiemenge WW', range.from, 0, 'kWh'),
      row('hot-water', 'Energiemenge WW', range.to, targets.hotWaterKwh * ratio, 'kWh')
    ];
    const analytics = calculateAnalytics(ratioSamples, range.from, range.to);
    return compareAnalytics(analytics, analytics, ratioSamples, [], false);
  };
  assert.equal(evaluateRatio(1.01).metrics.heatHeatingKwh.trafficLight.level, 'warn');
  assert.equal(evaluateRatio(1.2).metrics.heatHotWaterKwh.trafficLight.level, 'warn');
  assert.equal(evaluateRatio(1.21).metrics.heatHeatingKwh.trafficLight.level, 'bad');
  assert.equal(evaluateRatio(1.21).metrics.heatHotWaterKwh.trafficLight.level, 'bad');
});

test('does not mark missing energy sensors as meeting the building target', () => {
  const empty = calculateAnalytics([], from, to);
  const result = compareAnalytics(empty, empty, [], [], false);
  assert.equal(result.metrics.consumptionKwh.trafficLight.level, 'neutral');
  assert.equal(result.metrics.heatEnergyKwh.trafficLight.level, 'neutral');
  assert.equal(result.metrics.heatHeatingKwh.trafficLight.level, 'neutral');
  assert.equal(result.metrics.heatHotWaterKwh.trafficLight.level, 'neutral');

  const oneCounterReading = [row('heating', 'Energiemenge HZ', to, 500, 'kWh')];
  const oneReadingAnalytics = calculateAnalytics(oneCounterReading, from, to);
  const oneReadingResult = compareAnalytics(oneReadingAnalytics, oneReadingAnalytics, oneCounterReading, [], false);
  assert.equal(oneReadingAnalytics.heatHeatingAvailable, false);
  assert.equal(oneReadingResult.metrics.heatHeatingKwh.benchmark.actualKwh, null);
});

test('keeps KfW targets and starts-per-day neutral with under one hour of live samples', () => {
  const rangeFrom = '2026-01-01T00:00:00.000Z';
  const rangeTo = '2026-01-08T00:00:00.000Z';
  const samples = [
    row('s0', 'S0 Stromzähler', '2026-01-07T23:54:00.000Z', 100, 'kWh'),
    row('s0', 'S0 Stromzähler', '2026-01-07T23:59:00.000Z', 101, 'kWh'),
    row('heat', 'Energiemenge HZ', '2026-01-07T23:54:00.000Z', 1000, 'kWh'),
    row('heat', 'Energiemenge HZ', '2026-01-07T23:59:00.000Z', 1010, 'kWh'),
    row('starts', 'Verdichterstarts', '2026-01-07T23:54:00.000Z', 33212, 'Starts'),
    row('starts', 'Verdichterstarts', '2026-01-07T23:59:00.000Z', 33214, 'Starts')
  ];
  const current = calculateAnalytics(samples, rangeFrom, rangeTo, 35);
  const result = compareAnalytics(current, current, samples, [], false);
  assert.deepEqual(result.measurementCoverage, { sampleSpanMinutes: 5, sufficient: false, minimumMinutes: 60 });
  for (const metric of ['consumptionKwh', 'heatEnergyKwh', 'heatHeatingKwh', 'heatHotWaterKwh', 'startsPerDay']) {
    assert.equal(result.metrics[metric].trafficLight.level, 'neutral');
    assert.equal(result.metrics[metric].trafficLight.reason, 'Noch zu wenig Messzeit im gewählten Zeitraum.');
  }
  assert.equal(result.metrics.heatHeatingKwh.benchmark.percentOfTarget, null);
  assert.equal(result.metrics.heatHotWaterKwh.benchmark.percentOfTarget, null);
});

test('applies floor-heating cycling, supply, spread, and bivalence traffic-light bands', () => {
  assert.equal(evaluateProfileMetric({ starts: 8, hours: 12 }).metrics.startsPerDay.trafficLight.level, 'good');
  assert.equal(evaluateProfileMetric({ starts: 10, hours: 14.8333 }).metrics.averageRunTimeMinutes.trafficLight.level, 'warn');
  assert.equal(evaluateProfileMetric({ starts: 18, hours: 13.2 }).metrics.startsPerDay.trafficLight.level, 'bad');
  assert.equal(evaluateProfileMetric({ flowC: 33, spread: 3 }).liveMetrics.supplyTemperature.trafficLight.level, 'good');
  assert.equal(evaluateProfileMetric({ flowC: 34, spread: 2.5 }).liveMetrics.spread.trafficLight.level, 'warn');
  assert.equal(evaluateProfileMetric({ flowC: 39, spread: 9.1 }).liveMetrics.supplyTemperature.trafficLight.level, 'bad');
  assert.equal(evaluateProfileMetric({ flowC: 35, outdoorC: -3, heaterPowerKw: 1 }).liveMetrics.heaterPowerKw.trafficLight.level, 'good');
  assert.equal(evaluateProfileMetric({ flowC: 35, outdoorC: 4, heaterPowerKw: 1 }).liveMetrics.heaterPowerKw.trafficLight.level, 'bad');
  assert.match(evaluateProfileMetric({ flowC: 40, hotWaterActive: true }).liveMetrics.supplyTemperature.trafficLight.reason, /Warmwasserbereitung aktiv/);
});

test('evaluates low and high spread against WP010, falling back only when unavailable', () => {
  const light = (spread, targetSpread) => evaluateProfileMetric({ spread, targetSpread }).liveMetrics.spread.trafficLight;
  assert.equal(light(2.1, 3).level, 'good');
  assert.match(light(2.1, 3).reason, /1,5–7 K; Soll WP010: 3 K/);
  assert.equal(light(1.5, 3).level, 'good');
  assert.equal(light(1, 3).level, 'warn');
  assert.match(light(1, 3).reason, /Kleine Spreizung.*unkritisch/);
  assert.equal(light(0.5, 3).level, 'warn');
  assert.match(light(0.5, 3).reason, /Sehr kleine Spreizung/);
  assert.equal(light(-0.2, 3).level, 'bad');
  assert.match(light(-0.2, 3).reason, /Negative Spreizung/);
  assert.equal(light(8, 3).level, 'warn');
  assert.match(light(8, 3).reason, /Große Spreizung/);
  assert.equal(light(9, 3).level, 'warn');
  assert.equal(light(10, 3).level, 'bad');
  assert.match(light(10, 3).reason, /zu geringer Durchfluss/);
  assert.equal(light(3, 5).level, 'good');
  assert.equal(light(2.1).level, 'warn');
  assert.match(light(2.1, 0).reason, /angenommenes Soll 5 K/);
  assert.equal(light(10, 8).level, 'good');
  assert.equal(light(12, 8).level, 'warn');
  assert.equal(light(12.1, 8).level, 'bad');
});

test('uses the last WP010 setting before the range and ignores later settings', () => {
  const end = '2026-01-01T00:02:00.000Z';
  const samples = [
    row('27007500001', 'Einstellung', '2025-12-31T23:59:00Z', 3, 'K'),
    row('27007500001', 'Einstellung', '2026-01-01T00:03:00Z', 5, 'K'),
    row('flow', 'Vorlauftemperatur', end, 30, '°C'),
    row('return', 'Rücklauftemperatur', end, 27.9, '°C')
  ];
  const current = calculateAnalytics(samples, from, end);
  const result = compareAnalytics(current, current, samples, [], false);
  assert.equal(result.liveMetrics.spread.trafficLight.level, 'good');
  assert.match(result.liveMetrics.spread.trafficLight.reason, /Soll WP010: 3 K/);
});

test('does not count combined WP and EHZ power as separate heater consumption', () => {
  const first = '2026-01-01T00:00:00.000Z';
  const last = '2026-01-01T01:00:00.000Z';
  const samples = [
    row('power', 'Leistungsaufnahme (WP + EHZ)', first, 1.1, 'kW'),
    row('power', 'Leistungsaufnahme (WP + EHZ)', last, 1.1, 'kW'),
    row('outside', 'Außentemperatur', first, 4, '°C'),
    row('outside', 'Außentemperatur', last, 4, '°C'),
    row('heater-status', 'Status E-Heizung', last, 11, null),
    row('heater-phase-1', 'E-Heizung Phase 1', last, 0, null),
    row('heater-phase-2', 'E-Heizung Phase 2 und 3', last, 0, null),
    row('heater-hours', 'Betriebsstunden E-Heizung', first, 10, 'Std'),
    row('heater-hours', 'Betriebsstunden E-Heizung', last, 11, 'Std'),
    row('heater-enable', 'WP090 Freigabe E-Heizung für HZ-Betrieb', last, 1, null),
    row('heater-type', 'WP094 Typ E-Heizung', last, 3, null)
  ];
  const current = calculateAnalytics(samples, first, last);
  const result = compareAnalytics(current, current, samples, [], false);
  assert.equal(result.liveMetrics.heaterPowerKw.value, 0);
  assert.equal(result.liveMetrics.heaterPowerKw.trafficLight.level, 'good');
  assert.match(result.liveMetrics.heaterPowerKw.trafficLight.reason, /Heizstab aus/);
  assert.match(result.liveMetrics.heaterPowerKw.trafficLight.reason, /1 Betriebsstunde/);
});

test('evaluates real Wolf flow and heating-circuit pressure with unit fallbacks and period trends', () => {
  const previousFrom = '2025-12-31T22:00:00.000Z';
  const previousTo = '2025-12-31T23:00:00.000Z';
  const currentFrom = '2026-01-01T00:00:00.000Z';
  const currentMid = '2026-01-01T01:00:00.000Z';
  const currentTo = '2026-01-01T02:00:00.000Z';
  const previousSamples = [
    row('27002800001', 'DFL Durchflusssensor', previousFrom, 14, null),
    row('27002800001', 'DFL Durchflusssensor', previousTo, 14, null),
    row('pump', 'Heizkreispumpe', previousFrom, 1, null),
    row('pump', 'Heizkreispumpe', previousTo, 1, null),
    row('frequency', 'Verdichterfrequenz', previousFrom, 25, 'Hz'),
    row('frequency', 'Verdichterfrequenz', previousTo, 25, 'Hz'),
    row('27003000001', 'DHK Druck Heizkreis', previousFrom, 1.8, null),
    row('27003000001', 'DHK Druck Heizkreis', previousTo, 1.8, null)
  ];
  const currentSamples = [
    row('27002800001', 'DFL Durchflusssensor', currentFrom, 18, null),
    row('27002800001', 'DFL Durchflusssensor', currentMid, 0, null),
    row('27002800001', 'DFL Durchflusssensor', currentTo, 18.8, null),
    row('pump', 'Heizkreispumpe', currentFrom, 1, null),
    row('pump', 'Heizkreispumpe', currentMid, 0, null),
    row('pump', 'Heizkreispumpe', currentTo, 1, null),
    row('frequency', 'Verdichterfrequenz', currentFrom, 25, 'Hz'),
    row('frequency', 'Verdichterfrequenz', currentMid, 0, 'Hz'),
    row('frequency', 'Verdichterfrequenz', currentTo, 25, 'Hz'),
    row('27003000001', 'DHK Druck Heizkreis', currentFrom, 1.72, null),
    row('27003000001', 'DHK Druck Heizkreis', currentTo, 1.72, null),
    row('27009100001', 'P_Heißgas', currentTo, 7.4, 'bar'),
    row('27009200001', 'P_Sauggas', currentTo, 5.8, 'bar')
  ];
  const previous = calculateAnalytics(previousSamples, previousFrom, previousTo);
  const current = calculateAnalytics(currentSamples, currentFrom, currentTo);
  const result = compareAnalytics(current, previous, currentSamples, previousSamples, true);

  assert.equal(result.liveMetrics.flowRate.value, 18.8);
  assert.equal(result.liveMetrics.flowRate.unit, 'l/min');
  assert.equal(result.liveMetrics.flowRate.trend.previousValue, 14);
  assert.equal(result.liveMetrics.flowRate.trend.sentiment, 'better');
  assert.equal(result.liveMetrics.flowRate.trafficLight.level, 'good');
  assert.match(result.liveMetrics.flowRate.trafficLight.reason, /l\/min.*l\/h/);
  assert.equal(result.liveMetrics.waterPressure.value, 1.72);
  assert.equal(result.liveMetrics.waterPressure.unit, 'bar');
  assert.equal(result.liveMetrics.waterPressure.trend.previousValue, 1.8);
  assert.equal(result.liveMetrics.waterPressure.trend.direction, 'down');
  assert.equal(result.liveMetrics.waterPressure.trend.sentiment, 'neutral');
  assert.equal(result.liveMetrics.waterPressure.trafficLight.level, 'good');
});

test('applies Wolf flow and water-pressure thresholds and idles flow in pump/compressor standby', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const evaluate = (name, value, unit, extras = []) => {
    const samples = [row('metric', name, at, value, unit), ...extras];
    const current = calculateAnalytics(samples, at, at);
    return compareAnalytics(current, current, samples, [], false).liveMetrics;
  };
  const flow = (value, unit = null) => evaluate('DFL Durchflusssensor', value, unit, [
    row('pump', 'Heizkreispumpe', at, 1, null),
    row('frequency', 'Verdichterfrequenz', at, 25, 'Hz')
  ]).flowRate;
  assert.equal(flow(9.9).trafficLight.level, 'bad');
  assert.equal(flow(10).trafficLight.level, 'warn');
  assert.equal(flow(15.9).trafficLight.level, 'warn');
  assert.equal(flow(16).trafficLight.level, 'good');
  assert.equal(flow(960, 'l/h').value, 16);
  assert.equal(flow(960, 'l/h').trafficLight.level, 'good');
  const standby = evaluate('DFL Durchflusssensor', 8, null, [
    row('pump', 'Heizkreispumpe', at, 0, null),
    row('frequency', 'Verdichterfrequenz', at, 0, 'Hz')
  ]).flowRate;
  assert.equal(standby.trafficLight.level, 'neutral');
  assert.match(standby.trafficLight.reason, /Pumpe im Standby/);

  const pressure = (value) => evaluate('DHK Druck Heizkreis', value, null).waterPressure;
  for (const [value, level] of [
    [0.99, 'bad'], [1, 'warn'], [1.49, 'warn'], [1.5, 'good'], [2.3, 'good'],
    [2.31, 'warn'], [2.5, 'warn'], [2.51, 'bad']
  ]) assert.equal(pressure(value).trafficLight.level, level, `${value} bar`);
});

test('CHA operating mode overrides valve, standby and normal heating thresholds', () => {
  const evaluate = (code, flow) => {
    const samples = [
      row('27005000001', 'Betriebsart Heizgerät', to, String(code)),
      row('27015800001', 'Sub-Störcode', to, '107'),
      row('v', '3WUV HZ/WW', to, 1), row('d', 'DFL Durchflusssensor', to, flow),
      row('t', 'Vorlauftemperatur', to, 48), row('r', 'Rücklauftemperatur', to, 32),
      row('f', 'Verdichterfrequenz', to, 25)
    ];
    const current = calculateAnalytics(samples, from, to);
    assert.equal(current.faultCode, 107);
    assert.equal(isHotWaterActive(samples, Date.parse(from), Date.parse(to)), [7, 8].includes(code));
    return compareAnalytics(current, current, samples, [], false);
  };
  for (const [code, label] of [[4, 'Durchfluss zu gering'], [6, 'Abtauen'], [7, 'Antilegionellen'],
    [8, 'Warmwasser'], [10, 'Heizbetrieb'], [15, 'Standby']]) {
    const { operatingMode, liveMetrics } = evaluate(code, 19);
    assert.equal(operatingMode.label, label);
    if ([6, 7, 8].includes(code)) {
      for (const metric of [liveMetrics.supplyTemperature, liveMetrics.spread]) {
        assert.equal(metric.trafficLight.level, 'neutral');
        assert.match(metric.trafficLight.reason, /Abtaubetrieb|Antilegionellen|Warmwasser/);
      }
    }
    if (code === 10) assert.equal(liveMetrics.supplyTemperature.trafficLight.level, 'bad');
  }
  for (const [code, value, level] of [[6, 19.9, 'bad'], [6, 20, 'warn'], [6, 26.9, 'warn'],
    [6, 27, 'good'], [4, 30, 'bad'], [15, 0, 'neutral'], [10, 16, 'good']]) {
    assert.equal(evaluate(code, value).liveMetrics.flowRate.trafficLight.level, level);
  }
  assert.match(evaluate(6, 26.8).liveMetrics.flowRate.trafficLight.reason,
    /Knapp unter Wolf-Abtaumindestwert 27 l\/min.*Messgenauigkeit/);
  assert.match(evaluate(6, 26.4).liveMetrics.flowRate.trafficLight.reason, /Unter Wolf-Abtaumindestwert/);
  assert.match(evaluate(6, 27).liveMetrics.flowRate.trafficLight.reason, /27 l\/min erreicht/);
});

test('counts transitions into defrost, not baseline, repeated observations or later events', () => {
  const samples = [6, 6, 10, 6, 6, 8, 6, 10, 6].map((code, i) =>
    row('mode', 'Betriebsart Heizgerät', new Date(Date.parse(from) + (i - 1) * 60000).toISOString(), code));
  const result = calculateAnalytics(samples.reverse(), from, '2026-01-01T00:06:00.000Z');
  assert.equal(result.defrostCount, 2);
  assert.equal(result.operatingMode.isHeating, true);
});

test('heater enum alone is not power, while a positive phase indicates actual activity', () => {
  const samples = [row('status', 'Status E-Heizung', to, 11), row('out', 'Außentemperatur', to, 7)];
  const evaluate = () => {
    const current = calculateAnalytics(samples, from, to);
    return compareAnalytics(current, current, samples, [], false).liveMetrics.heaterPowerKw;
  };
  assert.equal(evaluate().value, null);
  assert.equal(evaluate().trafficLight.level, 'neutral');
  samples.push(row('heater', 'E-Heizung', to, '0'));
  assert.equal(evaluate().value, 0);
  samples.push(row('phase', 'E-Heizung Phase 2 und 3', to, '1'));
  assert.equal(evaluate().trafficLight.level, 'bad');
});

test('uses 3WUV position for DHW and ignores configured maximum DHW duration', () => {
  const from = '2026-01-01T00:00:00.000Z';
  const to = '2026-01-01T01:00:00.000Z';
  const configOnly = [
    row('limit', 'WP021 Freigabe max. Zeit Warmwasserbetrieb', to, 1, null),
    row('duration', 'WP022 Max. Zeit Warmwasserbetrieb', to, 120, 'min')
  ];
  assert.equal(isHotWaterActive(configOnly, new Date(from).getTime(), new Date(to).getTime()), false);
  const heating = [
    ...configOnly,
    row('valve', '3WUV HZ/WW 3-Wege-Umschaltventil', to, 0, null)
  ];
  assert.equal(isHotWaterActive(heating, new Date(from).getTime(), new Date(to).getTime()), false);
  const hotWater = [
    ...configOnly,
    row('valve', '3WUV HZ/WW 3-Wege-Umschaltventil', to, 1, null)
  ];
  assert.equal(isHotWaterActive(hotWater, new Date(from).getTime(), new Date(to).getTime()), true);
});

test('rates low spread as neutral while the compressor is in standby', () => {
  const first = '2026-01-01T00:00:00.000Z';
  const last = '2026-01-01T01:00:00.000Z';
  const samples = [
    row('flow', 'Vorlauftemperatur', last, 28.1, '°C'),
    row('return', 'RL Rücklauffühler', last, 28, '°C'),
    row('freq', 'Verdichterfrequenz', last, 0, null),
    row('power', 'Leistungsaufnahme (WP + EHZ)', last, 0, 'kW')
  ];
  const current = calculateAnalytics(samples, first, last);
  const result = compareAnalytics(current, current, samples, [], false);
  assert.ok(Math.abs(result.liveMetrics.spread.value - 0.1) < 0.001);
  assert.equal(result.liveMetrics.spread.trafficLight.level, 'neutral');
  assert.equal(result.liveMetrics.spread.trafficLight.reason, 'Verdichter im Standby – Spreizung wird im Betrieb bewertet.');
});
