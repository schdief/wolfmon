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

export function collectHighlights(summary, curve, status) {
  const entries = [];
  for (const [name, metric] of Object.entries({ ...summary.metrics, ...summary.liveMetrics })) {
    if (!['bad', 'warn'].includes(metric?.trafficLight?.level)) continue;
    const label = name === 'flowRate' && summary.operatingMode?.isDefrost
      ? 'Durchfluss (Abtauen)' : metricLabels[name] ?? 'Kennzahl';
    entries.push({ label, level: metric.trafficLight.level, text: metric.trafficLight.reason || 'Wert prüfen.' });
  }
  for (const hint of curve.recommendations ?? []) {
    if (['bad', 'warn'].includes(hint.level)) {
      entries.push({ label: hint.category === 'room' ? 'Raumklima' : 'Heizkurve', level: hint.level, text: hint.text });
    }
  }
  if (status?.faultCode > 0) entries.unshift({ label: 'Störung', level: 'bad', text: `Störcode ${status.faultCode}` });
  return uniqueHighlights(entries);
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
