import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateOperatingPoints, analyzeHeatingCurve, makeDemoHeatingCurve } from '../src/server/heating-curve.js';
import { KFW55_PROFILE } from '../src/server/building-profile.js';

const row = (id, name, at, value, unit = null) => ({ id, name, at, value, unit });

test('weather comparison uses only overlapping UTC hours, with equal weighting per hour', () => {
  const samples = [
    row('out', 'Außentemperatur', '2026-01-01T01:05:00Z', 6),
    row('out', 'Außentemperatur', '2026-01-01T01:40:00Z', 8),
    row('out', 'Außentemperatur', '2026-01-01T02:05:00Z', 5)
  ];
  const weather = [
    { at: '2026-01-01T00:00:00Z', temperature: -20, shortwaveRadiation: 900, sunshineDuration: 3600 },
    { at: '2026-01-01T01:00:00Z', temperature: 6, shortwaveRadiation: 100, sunshineDuration: 1800 },
    { at: '2026-01-01T02:00:00Z', temperature: 4, shortwaveRadiation: 200, sunshineDuration: 900 }
  ];
  const result = analyzeHeatingCurve({ samples, weather, from: '2026-01-01T00:00:00Z', to: '2026-01-01T03:00:00Z', profile: KFW55_PROFILE });
  assert.equal(result.weather.overlapHours, 2);
  assert.equal(result.weather.wolfOutdoorAverageC, 6);
  assert.equal(result.weather.openMeteoOutdoorAverageC, 5);
  assert.equal(result.weather.deltaC, 1);
  assert.equal(result.weather.meanShortwaveRadiationWm2, 150);
  assert.equal(result.weather.sunshineHours, 0.8);
});

test('actual curve bins per outdoor degree, preserving mean, range and any solar influence', () => {
  const bins = aggregateOperatingPoints([
    { outdoorC: 3, supplyC: 27, solarWm2: 149 },
    { outdoorC: -1.25, supplyC: 32, solarWm2: 150 },
    { outdoorC: -0.75, supplyC: 30, solarWm2: 0 }
  ]);
  assert.deepEqual(bins, [
    { outdoorC: -1, supplyC: 31, minSupplyC: 30, maxSupplyC: 32, count: 2, solar: true },
    { outdoorC: 3, supplyC: 27, minSupplyC: 27, maxSupplyC: 27, count: 1, solar: false }
  ]);
});

test('reads Wolf curve settings, plots theory and filters inactive/DHW operating points', () => {
  const times = [
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T01:00:00.000Z',
    '2026-01-01T02:00:00.000Z',
    '2026-01-01T03:00:00.000Z'
  ];
  const samples = [
    row('start', 'Startpunkt Heizkurve', times[0], 16, '°C'),
    row('norm', 'Normaußentemperatur Heizkurve', times[0], -14, '°C'),
    row('curve', 'Vorlauftemperatur Heizkurve', times[0], 33, '°C'),
    row('min', 'WP018 Kesselminimaltemp TK-min', times[0], 24, '°C'),
    row('max', 'WP017 Kesselmaximaltemp HZ TV-max', times[0], 55, '°C'),
    row('hysteresis', 'WP011 Hysterese Heizbetrieb', times[0], 2, 'K'),
    row('setpoint', 'Kesselsolltemperatur', times[0], 30, '°C')
  ];
  const conditions = [
    [-2, 30, 25],
    [1, 28, 30],
    [5, 27, 35],
    [8, 26, 38]
  ];
  conditions.forEach(([outdoor, supply, frequency], index) => {
    samples.push(
      row(`outside-${index}`, 'Gemittelte Außentemperatur', times[index], outdoor, '°C'),
      row(`flow-${index}`, 'KF Kesseltemperatur', times[index], supply, '°C'),
      row(`frequency-${index}`, 'Verdichterfrequenz', times[index], frequency, 'Hz'),
      row('valve', '3WUV HZ/WW 3-Wege-Umschaltventil', times[index], index === 1 ? 1 : 0)
    );
  });
  samples.push(
    row('wp021', 'WP021 Freigabe max. Zeit Warmwasserbetrieb', times[3], 1),
    row('pool', 'WP045 Vorlauftemperatur für Poolbetrieb', times[3], 50, '°C')
  );
  const result = analyzeHeatingCurve({
    samples, from: times[0], to: times[3], profile: KFW55_PROFILE,
    weather: [{ at: times[2], shortwaveRadiation: 220 }]
  });
  assert.equal(result.parameters.startOutdoorC.value, 16);
  assert.equal(result.parameters.normOutdoorC.value, -14);
  assert.equal(result.parameters.normFlowC.value, 33);
  assert.equal(result.parameters.minFlowC.value, 24);
  assert.equal(result.parameters.maxFlowC.value, 55);
  assert.equal(result.parameters.hysteresisK.value, 2);
  assert.equal(result.designFlowC, 35);
  assert.equal(result.theoreticalCurve.length, 36);
  assert.ok(Math.abs(result.theoreticalCurve.find((point) => point.outdoorC === -14).flowC - 33) < 0.001);
  assert.equal(result.measuredPoints.length, 3);
  assert.equal(result.measuredPoints[1].at, times[2]);
  assert.equal(result.measuredPoints[1].solarWm2, 220);
  assert.equal(result.coverage.sufficientlyInformative, true);
  assert.ok(!result.recommendations.some((hint) => hint.text.includes('Noch zu wenig Laufzeit')));
});

test('CHA mode excludes defrost and hot water, and compares WP011 and WP020 manual defaults', () => {
  const samples = [];
  const at = (minute) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  samples.push(row('wp011', 'WP011 Hysterese Heizbetrieb', at(0), '2', 'K'),
    row('wp020', 'WP020 Hysterese Warmwasserbetrieb', at(0), '2', '°C'));
  [10, 6, 7, 8, 15, 4, 10].forEach((code, minute) => {
    samples.push(row('mode', 'Betriebsart Heizgerät', at(minute), code),
      row('out', 'Außentemperatur', at(minute), 2),
      row('flow', 'Vorlauftemperatur', at(minute), 32),
      row('freq', 'Verdichterfrequenz', at(minute), 30));
  });
  const result = analyzeHeatingCurve({ samples, from: at(0), to: at(6), profile: KFW55_PROFILE });
  assert.deepEqual(result.measuredPoints.map((point) => point.at), [at(0), at(6)]);
  assert.ok(result.recommendations.some(({ text }) => /WP011 = 2 K.*2026: 5 K/.test(text)));
  assert.ok(result.recommendations.some(({ text }) => /WP020 = 2 K.*2026: 4 K/.test(text)));
});

test('guards curve recommendations when measured time and outdoor spread are too narrow', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const samples = [
    row('start', 'Startpunkt Heizkurve', at, 16),
    row('norm', 'Normaußentemperatur Heizkurve', at, -14),
    row('curve', 'Vorlauftemperatur Heizkurve', at, 33),
    row('min', 'Sockeltemperatur', at, 24),
    row('outside', 'Außentemperatur', at, 2, '°C'),
    row('flow', 'Vorlauftemperatur', at, 30, '°C'),
    row('frequency', 'Verdichterfrequenz', at, 30, 'Hz')
  ];
  const result = analyzeHeatingCurve({ samples, from: at, to: at, profile: KFW55_PROFILE });
  assert.equal(result.coverage.sufficientlyInformative, false);
  assert.match(result.recommendations[0].text, /Noch zu wenig Laufzeit\/Temperaturspanne/);
});

test('generates synthetic demo weather and heating-curve points', () => {
  const from = '2026-01-01T00:00:00.000Z';
  const to = '2026-01-03T00:00:00.000Z';
  const demo = makeDemoHeatingCurve({ from, to, profile: KFW55_PROFILE });
  const analysis = analyzeHeatingCurve({
    samples: demo.samples, from, to, profile: KFW55_PROFILE, weather: demo.weather, demo: true
  });
  assert.ok(analysis.theoreticalCurve.length);
  assert.ok(analysis.measuredPoints.length > 10);
  assert.equal(analysis.weather.source, 'Demo');
  assert.ok(analysis.weather.meanShortwaveRadiationWm2 > 0);
  assert.ok(analysis.recommendations.some((hint) => hint.text.includes('Demo-Kurvenpunkte')));
  const monthEnd = makeDemoHeatingCurve({
    from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z', profile: KFW55_PROFILE
  });
  assert.equal(monthEnd.samples.at(-1).at, '2026-02-01T00:00:00.000Z');
  assert.ok(monthEnd.samples.length > 2000);
});
