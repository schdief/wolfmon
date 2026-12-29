// Shared by the web app and the server: keep this module free of Node imports.
const metricLabels = {
  consumptionKwh: 'Stromverbrauch',
  electricityCost: 'Stromkosten',
  jaz: 'JAZ',
  heatEnergyKwh: 'Wärmemenge',
  heatHeatingKwh: 'Wärme Heizen',
  heatHotWaterKwh: 'Wärme Warmwasser',
  compressorStarts: 'Taktung',
  startsPerDay: 'Taktung',
  averageRunTimeMinutes: 'Taktung',
  supplyTemperature: 'Vorlauf',
  spread: 'Spreizung',
  flowRate: 'Durchfluss',
  waterPressure: 'Wasserdruck',
  electricalPowerKw: 'Momentanleistung',
  compressorFrequencyHz: 'Verdichterfrequenz',
  heaterPowerKw: 'Heizstab'
};

export function metricHighlights(summary, levels) {
  const entries = [];
  for (const [name, metric] of Object.entries({ ...summary.metrics, ...summary.liveMetrics })) {
    if (!levels.includes(metric?.trafficLight?.level)) continue;
    const label = name === 'flowRate' && summary.operatingMode?.isDefrost
      ? 'Durchfluss (Abtauen)' : metricLabels[name] ?? 'Kennzahl';
    entries.push({ name, label, level: metric.trafficLight.level, text: metric.trafficLight.reason || 'Wert prüfen.' });
  }
  return entries;
}

export function uniqueHighlights(entries) {
  const sorted = [...entries].sort((a, b) =>
    Number(b.level === 'bad') - Number(a.level === 'bad') || b.text.length - a.text.length);
  const result = [];
  for (const entry of sorted) {
    if (!result.some((prior) => prior.label === entry.label && prior.text.includes(entry.text))) result.push(entry);
  }
  return result;
}
