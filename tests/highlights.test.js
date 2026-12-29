import test from 'node:test';
import assert from 'node:assert/strict';
import { collectHighlights, uniqueHighlights } from '../src/web/highlights.js';

test('suppresses duplicate runtime warning while retaining distinct recommendations', () => {
  const runtime = 'Ø Laufzeit < 45 Minuten pro Start.';
  const combined = `> 8 Starts pro Tag; häufiges Takten. ${runtime}`;
  assert.deepEqual(uniqueHighlights([
    { level: 'bad', text: runtime }, { level: 'bad', text: combined },
    { level: 'bad', text: combined }, { level: 'warn', text: 'Heizkreise prüfen.' }
  ]), [{ level: 'bad', text: combined }, { level: 'warn', text: 'Heizkreise prüfen.' }]);
});

test('labels every metric, room advice and defrost flow without duplicating cycling', () => {
  const warning = (reason) => ({ trafficLight: { level: 'warn', reason } });
  const bad = (reason) => ({ trafficLight: { level: 'bad', reason } });
  const combined = '> 8 Starts pro Tag; häufiges Takten. Ø Laufzeit < 45 Minuten pro Start.';
  const entries = collectHighlights({
    operatingMode: { isDefrost: true },
    metrics: {
      consumptionKwh: warning('Stromverbrauch prüfen.'), electricityCost: warning('Kosten erhöht.'),
      jaz: warning('Effizienz prüfen.'), heatEnergyKwh: warning('Wärme prüfen.'),
      heatHeatingKwh: warning('Heizen prüfen.'), heatHotWaterKwh: warning('Warmwasser prüfen.'),
      startsPerDay: bad(combined), averageRunTimeMinutes: bad('Ø Laufzeit < 45 Minuten pro Start.')
    },
    liveMetrics: {
      flowRate: warning('26,8 l/min – knapp unter 27 l/min.'), spread: warning('Spreizung klein.'),
      supplyTemperature: warning('Vorlauf prüfen.'), waterPressure: warning('Druck prüfen.'),
      heaterPowerKw: warning('Heizstab prüfen.')
    }
  }, { recommendations: [
    { category: 'room', level: 'warn', text: 'Heizbedarf gering.' },
    { level: 'warn', text: 'Kurve prüfen.' }
  ] }, { faultCode: 0 });
  const labels = entries.map((entry) => entry.label);
  for (const label of ['Stromverbrauch', 'Stromkosten', 'JAZ', 'Wärmemenge', 'Wärme Heizen',
    'Wärme Warmwasser', 'Taktung', 'Durchfluss (Abtauen)', 'Spreizung', 'Vorlauf',
    'Wasserdruck', 'Heizstab', 'Raumklima', 'Heizkurve']) assert.ok(labels.includes(label), label);
  assert.equal(labels.filter((label) => label === 'Taktung').length, 1);
  assert.ok(entries.every(({ label }) => label));
});

test('preserves identical reasons for different metrics', () => {
  assert.equal(uniqueHighlights([
    { label: 'Vorlauf', level: 'warn', text: 'Wert prüfen.' },
    { label: 'Durchfluss', level: 'warn', text: 'Wert prüfen.' }
  ]).length, 2);
});
