import { KFW55_PROFILE } from './building-profile.js';

const asNumber = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const number = Number(value.replace(',', '.').replace(/[^\d.+-]/g, ''));
    return Number.isFinite(number) ? number : null;
  }
  return null;
};

const key = (sample) => `${sample.id} ${sample.name}`.toLowerCase();
const monthlyDegreeDays = [170, 150, 130, 80, 40, 14, 7, 10, 30, 80, 120, 160];
const annualDegreeDays = monthlyDegreeDays.reduce((sum, value) => sum + value, 0);

export function resolveRange(from, to, now = new Date()) {
  const end = to ? new Date(`${to}T23:59:59.999`) : now;
  const start = from ? new Date(`${from}T00:00:00.000`) : new Date(end.getTime() - 7 * 86400000);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start > end) {
    throw new Error('Ungültiger Zeitraum.');
  }
  return { from: start.toISOString(), to: end.toISOString() };
}

function daysInYear(year) {
  return new Date(year, 1, 29).getMonth() === 1 ? 366 : 365;
}

export function calculateSeasonalTargets(profile, fromIso, toIso) {
  const from = new Date(fromIso).getTime();
  const to = new Date(toIso).getTime();
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) throw new Error('Ungültiger Zeitraum für KfW-55-Sollwerte.');
  const endExclusive = to + 1;
  let heatHeatingKwh = 0;
  let hotWaterKwh = 0;
  let days = 0;
  for (let cursor = from; cursor < endExclusive;) {
    const date = new Date(cursor);
    const dayStart = new Date(date);
    dayStart.setHours(0, 0, 0, 0);
    const nextDay = new Date(dayStart);
    nextDay.setDate(nextDay.getDate() + 1);
    const segmentEnd = Math.min(endExclusive, nextDay.getTime());
    const dayFraction = (segmentEnd - cursor) / (nextDay.getTime() - dayStart.getTime());
    const month = date.getMonth();
    const monthDays = new Date(date.getFullYear(), month + 1, 0).getDate();
    days += dayFraction;
    heatHeatingKwh += profile.annualHeatHeatingKwh
      * monthlyDegreeDays[month] / annualDegreeDays * dayFraction / monthDays;
    hotWaterKwh += profile.annualHeatHotWaterKwh
      * dayFraction / daysInYear(date.getFullYear());
    cursor = segmentEnd;
  }
  const heatTotalKwh = heatHeatingKwh + hotWaterKwh;
  const annualHeatTotalKwh = profile.annualHeatHeatingKwh + profile.annualHeatHotWaterKwh;
  const electricityWpKwh = annualHeatTotalKwh > 0
    ? heatTotalKwh * profile.annualElectricityWpKwh / annualHeatTotalKwh
    : 0;
  return {
    from: fromIso,
    to: toIso,
    days: Number(days.toFixed(4)),
    heatingDegreeDaysTotal: annualDegreeDays,
    heatHeatingKwh: Number(heatHeatingKwh.toFixed(6)),
    hotWaterKwh: Number(hotWaterKwh.toFixed(6)),
    heatTotalKwh: Number(heatTotalKwh.toFixed(6)),
    electricityWpKwh: Number(electricityWpKwh.toFixed(6)),
    electricityMethod: 'WP-Jahresstrom proportional zur saisonalen Soll-Wärmemenge'
  };
}

function chooseByName(samples, predicate) {
  const seen = new Set();
  return samples.filter((sample) => {
    if (seen.has(sample.id) || !predicate(key(sample), sample) || asNumber(sample.value) === null) return false;
    seen.add(sample.id);
    return true;
  });
}

function energyToKwh(value, unit = '') {
  const normalized = String(unit ?? '').toLowerCase().replace(/\s/g, '');
  return normalized === 'wh' || normalized.includes('wattstunde') ? value / 1000 : value;
}

function isStartsCounter(name) {
  return !/max\.?|pro\s+stunde|wp\d+/i.test(name)
    && /verdichter.*starts?|starts?.*verdichter|anzahl\s+starts?/i.test(name);
}

export function isStartParameter(parameter) {
  return isStartsCounter(key(parameter));
}

export function cyclingRate(samples, from, to) {
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (sampleSpanMs(samples, start, end) < 3600000) return null;
  const groups = Map.groupBy(samples, (sample) => sample.id);
  const counters = [...groups.values()].filter((rows) => isStartParameter(rows[0]));
  const frequency = [...groups.values()].find((rows) => isCompressorFrequency(key(rows[0])));
  const starts = counters.length
    ? counters.reduce((sum, rows) => sum + counterDelta(rows, start, end), 0)
    : frequencyStarts(frequency ?? [], start, end).starts;
  return starts * 86400000 / (end - start);
}

export function isMeasuredSupplyTemperature(name) {
  return /vorlauf|flow|kesseltemperatur/i.test(name)
    && !/heizkurve|pool|kühl|kuehl|max|min|soll|korrektur|wp\d+/i.test(name);
}

export function isMeasuredReturnTemperature(name) {
  return /ruecklauf|rücklauf|return/i.test(name)
    && !/korrektur|soll|wp\d+/i.test(name);
}

export function isMeasuredOutdoorTemperature(name) {
  return /außentemperatur|aussentemperatur|outdoor/i.test(name)
    && !/norm|korrektur|heizkurve|freigabe|bivalenz|wp\d+|a\d+/i.test(name);
}

function isFlowMeter(name) {
  return /dfl|durchfluss|volumenstrom/i.test(name)
    && !/wp\d+|soll|einstellung|grenze|freigabe|korrektur/i.test(name);
}

function isHeatingCircuitPressure(name) {
  return /dhk|druck.*heizkreis|heizkreis.*druck|anlagendruck|wasserdruck/i.test(name)
    && !/heißgas|heissgas|sauggas|kältemittel|kaeltemittel|p[_\s-]?(?:heiß|heiss|saug)/i.test(name);
}

function isHeatingPump(name) {
  return /heizkreispumpe|zhp.*(?:zubringer|heizkreis|pumpe)/i.test(name)
    && !/wp\d+|soll|freigabe|einstellung/i.test(name);
}

function flowRateLpm(sample) {
  const value = asNumber(sample.value);
  if (value === null) return null;
  const unit = String(sample.unit ?? '').trim().toLowerCase().replace(/\s/g, '');
  if (!unit || /^(?:l\/min|lpm|liter\/min|litre\/min)$/.test(unit)) return value;
  if (/^(?:l\/h|lph|liter\/h|litre\/h)$/.test(unit)) return value / 60;
  if (/^(?:m3\/h|m³\/h)$/.test(unit)) return value * 1000 / 60;
  return null;
}

function waterPressureBar(sample) {
  const value = asNumber(sample.value);
  if (value === null) return null;
  const unit = String(sample.unit ?? '').trim().toLowerCase().replace(/\s/g, '');
  if (!unit || unit === 'bar') return value;
  if (unit === 'kpa') return value / 100;
  if (unit === 'pa') return value / 100000;
  return null;
}

function isEnergyCounterUnit(unit = '') {
  return /^(?:wh|kwh|mwh)(?:;(?:wh|kwh|mwh))*$/i.test(String(unit ?? '').toLowerCase().replace(/\s/g, ''));
}

function isCompressorHours(name) {
  return /(?:verdichter|kompressor).*?(?:betriebs|lauf).*stunden|(?:betriebs|lauf).*stunden.*(?:verdichter|kompressor)/i.test(name);
}

export function isCompressorFrequency(name) {
  return /(?:verdichter|kompressor).*?(?:frequenz|frequency)|(?:frequenz|frequency).*?(?:verdichter|kompressor)/i.test(name);
}

function counterDelta(samples, from, to) {
  const rows = samples
    .map((sample) => ({ ...sample, ms: new Date(sample.at).getTime(), number: asNumber(sample.value) }))
    .filter((sample) => sample.number !== null)
    .sort((a, b) => a.ms - b.ms);
  let previous = null;
  let total = 0;
  for (const row of rows) {
    if (row.ms < from) { previous = row; continue; }
    if (row.ms > to) break;
    if (previous && row.ms > previous.ms) {
      const delta = row.number >= previous.number ? row.number - previous.number : row.number;
      const overlap = Math.max(0, Math.min(row.ms, to) - Math.max(previous.ms, from));
      if (delta >= 0) total += energyToKwh(delta, row.unit) * overlap / (row.ms - previous.ms);
    }
    previous = row;
  }
  return total;
}

function frequencyStarts(samples, from, to, maxGapMs = 5 * 60000) {
  const rows = samples
    .map((sample) => ({ ...sample, ms: new Date(sample.at).getTime(), number: asNumber(sample.value) }))
    .filter((sample) => sample.number !== null)
    .sort((a, b) => a.ms - b.ms);
  let starts = 0;
  let previous = null;
  let runHours = 0;
  for (const row of rows) {
    if (previous && row.ms > previous.ms && row.ms - previous.ms <= maxGapMs
      && previous.number <= 0 && row.number > 0 && row.ms >= from && row.ms <= to) starts += 1;
    if (previous && row.ms > previous.ms && row.ms - previous.ms <= maxGapMs
      && previous.number > 0 && row.ms > from && previous.ms < to) {
      runHours += (Math.min(row.ms, to) - Math.max(previous.ms, from)) / 3600000;
    }
    previous = row;
  }
  return { starts, runHours };
}

function powerKw(value, unit = '') {
  return String(unit ?? '').toLowerCase().includes('kw') ? value : value / 1000;
}

function integrationKwh(samples, from, to, maxGapMs) {
  const rows = samples
    .map((sample) => ({ ...sample, ms: new Date(sample.at).getTime(), number: asNumber(sample.value) }))
    .filter((sample) => sample.number !== null)
    .sort((a, b) => a.ms - b.ms);
  let total = 0;
  for (let i = 1; i < rows.length; i += 1) {
    const a = rows[i - 1];
    const b = rows[i];
    const gap = b.ms - a.ms;
    if (gap <= 0 || gap > maxGapMs || b.ms <= from || a.ms >= to) continue;
    const left = Math.max(a.ms, from);
    const right = Math.min(b.ms, to);
    const leftRatio = (left - a.ms) / gap;
    const rightRatio = (right - a.ms) / gap;
    const kwLeft = powerKw(a.number + (b.number - a.number) * leftRatio, a.unit);
    const kwRight = powerKw(a.number + (b.number - a.number) * rightRatio, b.unit);
    total += Math.max(0, (kwLeft + kwRight) / 2) * (right - left) / 3600000;
  }
  return total;
}

const minutes = (ms) => Number((ms / 60000).toFixed(1));

function detectDataGaps(samples, from, to, options) {
  const now = new Date(options.now ?? Date.now()).getTime();
  const end = Math.min(now, to);
  const threshold = Math.max(options.maxGapMs ?? 0, 5 * 60000);
  const polls = options.pollTimestamps;
  const timestamps = new Set(polls?.length ? polls : samples.map((sample) => sample.at));
  if (!polls?.length && options.nextSampleAt) timestamps.add(options.nextSampleAt);
  const times = [...timestamps].map(Date.parse).filter((at) => at <= now).sort((a, b) => a - b);
  const gaps = [];
  let missing = 0;
  function addGap(start, finish, ongoing) {
    if (finish - start <= threshold) return;
    const left = Math.max(start, from);
    const right = Math.min(finish, end);
    if (right <= left) return;
    missing += right - left;
    gaps.push({
      from: new Date(left).toISOString(), to: new Date(right).toISOString(),
      durationMinutes: minutes(right - left), ongoing
    });
  }
  for (let i = 1; i < times.length; i++) addGap(times[i - 1], times[i], false);
  // Demo history is a fixed snapshot, not a running collector.
  if (!options.demo && times.length) addGap(times.at(-1), end, end === now);
  return { count: gaps.length, totalMissingMinutes: minutes(missing), gaps };
}

function bucketStart(ms, mode) {
  const date = new Date(ms);
  if (mode === 'hour') date.setMinutes(0, 0, 0);
  else if (mode === 'day') date.setHours(0, 0, 0, 0);
  else if (mode === 'week') {
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  } else date.setDate(1), date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function nextBucketStart(ms, mode) {
  const date = new Date(ms);
  if (mode === 'hour') date.setHours(date.getHours() + 1);
  else if (mode === 'day') date.setDate(date.getDate() + 1);
  else if (mode === 'week') date.setDate(date.getDate() + 7);
  else date.setMonth(date.getMonth() + 1, 1);
  return date.getTime();
}

const electricalPower = /leistungsaufnahme|stromleistung|elektrische leistung|aufnahmeleistung/i;
const thermalPower = /waermeleistung|wärmeleistung|heizleistung|waermepumpenleistung|wärmepumpenleistung|aktuelle\s+sekundärleistung|aktuelle\s+sekundaerleistung/i;
const heaterEnergyPattern = (name) => /energiemenge.*(?:heizstab|ehz)|(?:heizstab|ehz).*energiemenge/i.test(name);
const heatCounter = (name) => name.includes('energiemenge') && /(hz|ww|warmwasser|kuehl|kühl)/i.test(name);
const powerCounter = (name, sample) => /s0|stromzaehler|stromzähler|zaehler wp|zähler wp/i.test(name)
  && !/wertigkeit|impuls|pls\/kwh|wp\d+|einstellung/i.test(name)
  && isEnergyCounterUnit(sample.unit ?? '');

const modeLabels = new Map([
  [4, 'Durchfluss zu gering'], [6, 'Abtauen'], [7, 'Antilegionellen'],
  [8, 'Warmwasser'], [10, 'Heizbetrieb'], [15, 'Standby']
]);

export const isOperatingMode = (p) => String(p.id) === '27005000001' || /^betriebsart heizger(?:ä|ae)t$/i.test(p.name);
const isTargetSpread = (name) => /(?:^|\s)27007500001(?:\s|$)|\bwp010\b|soll[-\s]?spreizung/i.test(name);
const isFaultCode = (p) => String(p.id) === '27015800001' || /^sub-st(?:ö|oe)rcode$/i.test(p.name);
export const isOperatingParameter = (p) => isOperatingMode(p) || isFaultCode(p);

export function decodeMode(value) {
  if (!/^\d+$/.test(String(value).trim())) return null;
  const code = Number(value);
  return {
    code, label: modeLabels.get(code) ?? `Betriebsart ${code}`,
    isHeating: code === 10, isHotWater: code === 7 || code === 8,
    isDefrost: code === 6, isLowFlow: code === 4, isStandby: code === 15
  };
}

export function operatingState(samples, from, to) {
  let operatingMode = null;
  let faultCode = null;
  let defrostCount = 0;
  const events = samples.filter(isOperatingParameter).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  for (const sample of events) {
    const at = Date.parse(sample.at);
    if (at > to || !/^\d+$/.test(String(sample.value).trim())) continue;
    if (isFaultCode(sample)) {
      faultCode = Number(sample.value);
      continue;
    }
    const next = decodeMode(sample.value);
    if (at >= from && next.isDefrost && operatingMode && !operatingMode.isDefrost) defrostCount++;
    operatingMode = next;
  }
  return { operatingMode, faultCode, defrostCount };
}

export function isSummaryParameter(parameter) {
  const name = key(parameter);
  return isOperatingParameter(parameter) || isTargetSpread(name) || /\bwp0(?:11|20)\b/.test(name)
    || heatCounter(name) || powerCounter(name, parameter) || heaterEnergyPattern(name)
    || electricalPower.test(name) || thermalPower.test(name)
    || isStartsCounter(name) || isCompressorFrequency(name) || isCompressorHours(name)
    || isMeasuredOutdoorTemperature(name) || isMeasuredSupplyTemperature(name) || isMeasuredReturnTemperature(name)
    || isFlowMeter(name) || isHeatingCircuitPressure(name) || isHeatingPump(name)
    || heaterPowerPattern(name) || heaterStatusPattern(name) || heaterHoursPattern(name) || hotWaterStatusPattern(name);
}

// Reconstruct only observed polls. Keep both ends of a plateau so changes
// are integrated over the final poll interval, never over the whole plateau.
export function restorePollSamples(samples, pollTimestamps, from, to, { dense = false } = {}) {
  if (!pollTimestamps.length || !samples.length) return samples;
  const latest = new Map();
  const rows = [];
  let index = 0;
  let previous;
  for (const at of pollTimestamps) {
    if (at > to) break;
    const gap = previous && Date.parse(at) - Date.parse(previous) > 5 * 60000;
    const boundary = !previous || (previous < from && at >= from) || gap;
    const changes = new Map();
    let pumpChanged = false;
    while (index < samples.length && samples[index].at <= at) {
      const sample = samples[index++];
      changes.set(sample.id, sample);
      if (isHeatingPump(key(sample)) || isCompressorFrequency(key(sample))) pumpChanged = true;
    }
    for (const [id, prior] of latest) {
      const next = changes.get(id);
      const name = key(prior);
      const continuous = electricalPower.test(name) || thermalPower.test(name)
        || isCompressorFrequency(name) || heaterPowerPattern(name);
      const longInterval = continuous && Date.parse(at) - Date.parse(prior.at) > 5 * 60000;
      if (!dense && prior.at < previous && (gap || longInterval || (next && prior.value !== next.value))) {
        prior.pollCount--;
        rows.push({ ...prior, at: previous, pollCount: 1 });
      }
      if (!next && (dense || boundary || longInterval || (pumpChanged && isFlowMeter(name)))) changes.set(id, prior);
      else if (!next) prior.pollCount++;
    }
    for (const [id, sample] of changes) {
      const reading = { ...sample, at, pollCount: 1 };
      rows.push(reading);
      latest.set(id, reading);
    }
    previous = at;
  }
  if (!dense && previous) {
    for (const sample of latest.values()) {
      if (sample.at !== previous) {
        sample.pollCount--;
        rows.push({ ...sample, at: previous, pollCount: 1 });
      }
    }
  }
  // Preserve the database tie-breaker when several sensors report the same
  // temperature and some readings were carried forward instead of written.
  return rows.sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function calculateAnalytics(inputSamples, fromIso, toIso, priceCents = 0, options = {}) {
  const from = new Date(fromIso).getTime();
  const to = new Date(toIso).getTime();
  const samples = inputSamples;
  const byId = Map.groupBy(samples, (sample) => sample.id);
  const sensors = chooseByName(samples, () => true);
  const select = (predicate) => sensors.filter((sensor) => predicate(key(sensor), sensor));
  const heatCounters = select(heatCounter);
  const heatHeatingCounters = select((name) =>
    name.includes('energiemenge') && /\bhz\b/i.test(name) && !/\bww\b|warmwasser|kuehl|kühl/i.test(name));
  const heatHotWaterCounters = select((name) =>
    name.includes('energiemenge') && (/\bww\b|warmwasser/i.test(name)) && !/\bhz\b|kuehl|kühl/i.test(name));
  const profileHeatCounters = [...heatHeatingCounters, ...heatHotWaterCounters];
  const powerCounters = select(powerCounter);
  const powerReadings = select((name) => electricalPower.test(name));
  const thermalReadings = select((name) => thermalPower.test(name));
  const startCounters = select(isStartsCounter);
  const compressorHoursCounters = select(isCompressorHours);
  const frequencySensors = select(isCompressorFrequency);
  const hasCurrentSample = (sensor) => byId.get(sensor.id).some((sample) =>
    new Date(sample.at).getTime() >= from && new Date(sample.at).getTime() <= to);
  const hasSampleInterval = (sensor, maxGapMs = Infinity) => {
    const points = byId.get(sensor.id).filter((sample) => asNumber(sample.value) !== null)
      .map((sample) => new Date(sample.at).getTime())
      .sort((a, b) => a - b);
    return points.some((at, index) => {
      if (index === 0) return false;
      const gap = at - points[index - 1];
      return gap > 0 && gap <= maxGapMs && at > from && points[index - 1] < to;
    });
  };
  const heatCountersInRange = heatCounters.filter(hasCurrentSample);
  const heatHeatingCountersInRange = heatHeatingCounters.filter((sensor) =>
    hasCurrentSample(sensor) && hasSampleInterval(sensor));
  const heatHotWaterCountersInRange = heatHotWaterCounters.filter((sensor) =>
    hasCurrentSample(sensor) && hasSampleInterval(sensor));
  const profileHeatCountersInRange = profileHeatCounters.filter(hasCurrentSample);
  const thermalReadingsInRange = thermalReadings.filter(hasCurrentSample).sort((a, b) =>
    Number(/heizleistung/i.test(b.name)) - Number(/heizleistung/i.test(a.name))).slice(0, 1);
  const powerReadingsInRange = powerReadings.filter(hasCurrentSample);
  const startCountersInRange = startCounters.filter(hasCurrentSample);
  const compressorHoursInRange = compressorHoursCounters.filter(hasCurrentSample);
  const frequencySensorsInRange = frequencySensors.filter(hasCurrentSample);

  let heatEnergyKwh = heatCountersInRange.length
    ? heatCountersInRange.reduce((sum, sample) => sum + counterDelta(
      byId.get(sample.id), from, to
    ), 0)
    : thermalReadingsInRange.reduce((sum, sample) => sum + integrationKwh(
      byId.get(sample.id), from, to, options.maxGapMs ?? 5 * 60000
    ), 0);
  const heatHeatingUsesThermalFallback = !heatCountersInRange.length
    && thermalReadingsInRange.some((sensor) => hasSampleInterval(sensor, options.maxGapMs ?? 5 * 60000));
  let heatHeatingKwhPrecise = heatHeatingCountersInRange.length
    ? heatHeatingCountersInRange.reduce((sum, sample) => sum + counterDelta(
      byId.get(sample.id), from, to
    ), 0)
    : heatHeatingUsesThermalFallback
      ? thermalReadingsInRange.reduce((sum, sample) => sum + integrationKwh(
        byId.get(sample.id), from, to, options.maxGapMs ?? 5 * 60000
      ), 0)
      : 0;
  let heatHotWaterKwhPrecise = heatHotWaterCountersInRange.reduce((sum, sample) => sum + counterDelta(
    byId.get(sample.id), from, to
  ), 0);
  let heatHeatingAvailable = heatHeatingCountersInRange.length > 0 || heatHeatingUsesThermalFallback;
  let heatHotWaterAvailable = heatHotWaterCountersInRange.length > 0;
  let profileHeatEnergyKwh = profileHeatCountersInRange.length
    ? profileHeatCountersInRange.reduce((sum, sample) => sum + counterDelta(
      byId.get(sample.id), from, to
    ), 0)
    : heatCountersInRange.length ? 0 : heatEnergyKwh;
  let profileHeatAvailable = profileHeatCountersInRange.length > 0
    || (!heatCountersInRange.length && thermalReadingsInRange.length > 0);
  const measuredCounters = powerCounters.filter((sample) =>
    byId.get(sample.id).some((row) => new Date(row.at).getTime() >= from
      && new Date(row.at).getTime() <= to && energyToKwh(asNumber(row.value), row.unit) > 0));
  const consumptionKwh = measuredCounters.length
    ? measuredCounters.reduce((sum, sample) => sum + counterDelta(
      byId.get(sample.id), from, to
    ), 0)
    : powerReadingsInRange.reduce((sum, sample) => sum + integrationKwh(
      byId.get(sample.id), from, to, options.maxGapMs ?? 5 * 60000
    ), 0);
  const countersUnchanged = heatCountersInRange.length > 0 && heatEnergyKwh === 0 && consumptionKwh > 0;
  const integratedHeat = countersUnchanged ? thermalReadingsInRange.reduce((sum, sample) =>
    sum + integrationKwh(byId.get(sample.id), from, to, options.maxGapMs ?? 5 * 60000), 0) : 0;
  if (countersUnchanged) {
    heatHeatingAvailable = false;
    heatHotWaterAvailable = false;
    profileHeatAvailable = integratedHeat > 0;
    if (integratedHeat > 0) heatEnergyKwh = profileHeatEnergyKwh = integratedHeat;
  }

  const frequency = frequencyStarts(byId.get(frequencySensorsInRange[0]?.id) ?? [], from, to, options.maxGapMs);
  const counterStarts = startCountersInRange.length
    ? startCountersInRange.reduce((sum, sample) => sum + counterDelta(
      byId.get(sample.id), from, to
    ), 0)
    : null;
  const compressorStarts = counterStarts ?? frequency.starts;
  const compressorStartsMethod = counterStarts !== null ? 'Zähler'
    : frequencySensorsInRange.length ? 'Frequenz-Flanken (geschätzt)' : 'keine Daten';
  const compressorStartsAvailable = counterStarts !== null || frequencySensorsInRange.length > 0;
  const operatingHours = compressorHoursInRange.reduce((sum, sample) => sum + counterDelta(
    byId.get(sample.id), from, to
  ), 0);
  const compressorRunHours = operatingHours > 0 ? operatingHours : frequency.runHours;
  const compressorRunTimeMethod = operatingHours > 0 ? 'Betriebsstundenzähler'
    : frequencySensorsInRange.length ? 'Frequenz-Laufzeit' : 'keine Daten';
  const periodDays = Math.max(0, (to - from) / 86400000);
  const startsPerDay = periodDays > 0 ? compressorStarts / periodDays : 0;
  const averageRunTimeMinutes = compressorStarts > 0 ? compressorRunHours * 60 / compressorStarts : null;

  const mode = to - from <= 2 * 86400000 ? 'hour'
    : to - from <= 45 * 86400000 ? 'day'
      : to - from <= 200 * 86400000 ? 'week' : 'month';
  const bucketMap = new Map();
  const splitEvents = samples.filter((sample) => isOperatingMode(sample) || /3wuv.*hz\/ww/i.test(key(sample)))
    .map((sample) => ({ at: Date.parse(sample.at), value: sample.value, mode: isOperatingMode(sample) }))
    .filter((event) => Number.isFinite(event.at)).sort((a, b) => a.at - b.at);
  let splitIndex = 0;
  let activeMode = null;
  let valve = null;
  let classifiedMs = 0;
  let unclassifiedMs = 0;
  const advanceSplit = (at) => {
    while (splitIndex < splitEvents.length && splitEvents[splitIndex].at <= at) {
      const event = splitEvents[splitIndex++];
      if (event.mode) activeMode = decodeMode(event.value);
      else {
        const n = asNumber(event.value);
        valve = n === 0 || n === 1 ? n : null;
      }
    }
  };
  const emptyBucket = () => ({ heat: 0, heatHeating: 0, heatHotWater: 0, power: 0, starts: 0, runHours: 0 });
  for (const sample of [...heatCounters, ...measuredCounters, ...startCounters, ...frequencySensors, ...compressorHoursCounters]) {
    const ms = new Date(sample.at).getTime();
    if (ms >= from && ms <= to && !bucketMap.has(bucketStart(ms, mode))) {
      bucketMap.set(bucketStart(ms, mode), emptyBucket());
    }
  }
  const energySeries = (rows, target, convert = energyToKwh) => {
    for (const sample of rows) {
      const points = byId.get(sample.id)
        .map((row) => ({ ...row, ms: new Date(row.at).getTime(), number: asNumber(row.value) }))
        .filter((row) => row.number !== null)
        .sort((a, b) => a.ms - b.ms);
      for (let index = 1; index < points.length; index += 1) {
        const previous = points[index - 1];
        const row = points[index];
        if (row.ms <= from || previous.ms >= to) continue;
        const delta = row.number >= previous.number ? row.number - previous.number : row.number;
        let cursor = Math.max(previous.ms, from);
        const finish = Math.min(row.ms, to);
        while (cursor < finish) {
          const idx = bucketStart(cursor, mode);
          const segmentEnd = Math.min(finish, nextBucketStart(idx, mode));
          const bucket = bucketMap.get(idx) ?? emptyBucket();
          bucket[target] += convert(delta, row.unit) * (segmentEnd - cursor) / (row.ms - previous.ms);
          bucketMap.set(idx, bucket);
          cursor = segmentEnd;
        }
      }
    }
  };
  if (heatCountersInRange.length && !countersUnchanged) energySeries(heatCountersInRange, 'heat');
  if (heatHeatingCountersInRange.length && !countersUnchanged) energySeries(heatHeatingCountersInRange, 'heatHeating');
  if (heatHotWaterCountersInRange.length && !countersUnchanged) energySeries(heatHotWaterCountersInRange, 'heatHotWater');
  if (measuredCounters.length) energySeries(measuredCounters, 'power');
  const integrateSeries = (rows, target, splitByMode = false) => {
    for (const sensor of rows) {
      const points = byId.get(sensor.id)
        .map((row) => ({ ...row, ms: new Date(row.at).getTime(), number: asNumber(row.value) }))
        .filter((row) => row.number !== null).sort((a, b) => a.ms - b.ms);
      for (let i = 1; i < points.length; i += 1) {
        const a = points[i - 1];
        const b = points[i];
        const gap = b.ms - a.ms;
        if (gap <= 0 || gap > (options.maxGapMs ?? 5 * 60000) || b.ms <= from || a.ms >= to) continue;
        let cursor = Math.max(a.ms, from);
        const finish = Math.min(b.ms, to);
        while (cursor < finish) {
          if (splitByMode) advanceSplit(cursor);
          const bucketAt = bucketStart(cursor, mode);
          const nextBoundary = nextBucketStart(bucketAt, mode);
          const nextEvent = splitByMode ? splitEvents[splitIndex]?.at ?? Infinity : Infinity;
          const segmentEnd = Math.min(finish, nextBoundary > cursor ? nextBoundary : finish, nextEvent);
          const t0 = (cursor - a.ms) / gap;
          const t1 = (segmentEnd - a.ms) / gap;
          const startKw = powerKw(a.number + (b.number - a.number) * t0, a.unit);
          const endKw = powerKw(a.number + (b.number - a.number) * t1, b.unit);
          const bucket = bucketMap.get(bucketAt) ?? emptyBucket();
          const energy = Math.max(0, (startKw + endKw) / 2) * (segmentEnd - cursor) / 3600000;
          bucket[target] += energy;
          if (splitByMode) {
            const phase = activeMode ? (activeMode.isHeating ? 'heatHeating'
              : activeMode.isHotWater ? 'heatHotWater'
                : modeLabels.has(activeMode.code) ? 'other' : null)
              : valve === 0 ? 'heatHeating' : valve === 1 ? 'heatHotWater' : null;
            if (phase === 'heatHeating' || phase === 'heatHotWater') {
              bucket[phase] += energy;
              if (phase === 'heatHeating') heatHeatingKwhPrecise += energy;
              else heatHotWaterKwhPrecise += energy;
              classifiedMs += segmentEnd - cursor;
            } else if (phase === null) unclassifiedMs += segmentEnd - cursor;
          }
          bucketMap.set(bucketAt, bucket);
          cursor = segmentEnd;
        }
      }
    }
  };
  if (!heatCountersInRange.length || integratedHeat > 0) {
    if (integratedHeat > 0) {
      heatHeatingKwhPrecise = heatHotWaterKwhPrecise = 0;
    }
    integrateSeries(thermalReadingsInRange, 'heat', integratedHeat > 0);
    if (integratedHeat > 0 && classifiedMs > 0 && unclassifiedMs === 0) {
      heatHeatingAvailable = heatHotWaterAvailable = true;
    }
    if (!heatCountersInRange.length) integrateSeries(thermalReadingsInRange, 'heatHeating');
  }
  if (!measuredCounters.length) integrateSeries(powerReadingsInRange, 'power');

  const frequencySensor = frequencySensorsInRange[0];
  if (frequencySensor) {
    const points = byId.get(frequencySensor.id)
      .map((row) => ({ ms: Date.parse(row.at), number: asNumber(row.value) }))
      .filter((row) => row.number !== null && Number.isFinite(row.ms))
      .sort((a, b) => a.ms - b.ms);
    for (let index = 1; index < points.length; index += 1) {
      const previous = points[index - 1];
      const row = points[index];
      const gap = row.ms - previous.ms;
      if (previous.number <= 0 || gap <= 0 || gap > (options.maxGapMs ?? 5 * 60000)
        || row.ms <= from || previous.ms >= to) continue;
      let cursor = Math.max(previous.ms, from);
      const finish = Math.min(row.ms, to);
      while (cursor < finish) {
        const bucketAt = bucketStart(cursor, mode);
        const segmentEnd = Math.min(finish, nextBucketStart(bucketAt, mode));
        const bucket = bucketMap.get(bucketAt) ?? emptyBucket();
        bucket.runHours += (segmentEnd - cursor) / 3600000;
        bucketMap.set(bucketAt, bucket);
        cursor = segmentEnd;
      }
    }
  } else if (compressorHoursInRange.length) {
    energySeries(compressorHoursInRange, 'runHours', (value) => value);
  }

  if (counterStarts !== null) {
    for (const sample of startCountersInRange) {
      const points = byId.get(sample.id)
        .map((row) => ({ ...row, ms: new Date(row.at).getTime(), number: asNumber(row.value) }))
        .filter((row) => row.number !== null)
        .sort((a, b) => a.ms - b.ms);
      for (let index = 1; index < points.length; index += 1) {
        const previous = points[index - 1];
        const row = points[index];
        if (row.ms <= from || previous.ms >= to) continue;
        const delta = row.number >= previous.number ? row.number - previous.number : row.number;
        let cursor = Math.max(previous.ms, from);
        const finish = Math.min(row.ms, to);
        while (cursor < finish) {
          const idx = bucketStart(cursor, mode);
          const segmentEnd = Math.min(finish, nextBucketStart(idx, mode));
          const bucket = bucketMap.get(idx) ?? emptyBucket();
          bucket.starts += delta * (segmentEnd - cursor) / (row.ms - previous.ms);
          bucketMap.set(idx, bucket);
          cursor = segmentEnd;
        }
      }
    }
  } else {
    for (const sample of frequencySensorsInRange.slice(0, 1)) {
      const points = byId.get(sample.id)
        .map((row) => ({ ...row, ms: new Date(row.at).getTime(), number: asNumber(row.value) }))
        .filter((row) => row.number !== null).sort((a, b) => a.ms - b.ms);
      for (let index = 1; index < points.length; index += 1) {
        const previous = points[index - 1];
        const row = points[index];
        if (row.ms > previous.ms && row.ms - previous.ms <= (options.maxGapMs ?? 5 * 60000)
          && previous.number <= 0 && row.number > 0 && row.ms >= from && row.ms <= to) {
          const bucket = bucketMap.get(bucketStart(row.ms, mode)) ?? emptyBucket();
          bucket.starts += 1;
          bucketMap.set(bucketStart(row.ms, mode), bucket);
        }
      }
      break;
    }
  }

  const dataGaps = detectDataGaps(samples, from, to, options);
  for (const gap of dataGaps.gaps) {
    const start = Date.parse(gap.from);
    const end = Date.parse(gap.to);
    for (let ms = bucketStart(start, mode); ms < end; ms = nextBucketStart(ms, mode)) {
      const bucket = bucketMap.get(ms) ?? emptyBucket();
      const overlap = Math.min(end, nextBucketStart(ms, mode)) - Math.max(start, ms);
      bucket.missingMs = (bucket.missingMs ?? 0) + overlap;
      bucketMap.set(ms, bucket);
    }
  }
  const series = [...bucketMap.entries()].sort((a, b) => a[0] - b[0]).map(([ms, bucket]) => ({
    at: new Date(ms).toISOString(),
    hasGap: bucket.missingMs > 0,
    missingMinutes: minutes(bucket.missingMs ?? 0),
    heatKwh: Number(bucket.heat.toFixed(3)),
    heatHeatingKwh: Number(bucket.heatHeating.toFixed(3)),
    heatHotWaterKwh: Number(bucket.heatHotWater.toFixed(3)),
    consumptionKwh: Number(bucket.power.toFixed(3)),
    compressorStarts: Number(bucket.starts.toFixed(2)),
    compressorRunHours: Number(bucket.runHours.toFixed(2)),
    compressorRunMinutes: Number((bucket.runHours * 60).toFixed(1)),
    averageRunTimeMinutes: bucket.starts > 0 ? Number((bucket.runHours * 60 / bucket.starts).toFixed(1)) : null,
    startsPerDay: Number((bucket.starts / Math.max(0.0001, (Math.min(to, nextBucketStart(ms, mode)) - Math.max(from, ms)) / 86400000)).toFixed(2)),
    jaz: bucket.power > 0 && (!countersUnchanged || bucket.heat > 0) ? Number((bucket.heat / bucket.power).toFixed(2)) : null,
    cost: Number((bucket.power * priceCents / 100).toFixed(2))
  }));

  return {
    from: fromIso,
    to: toIso,
    ...operatingState(samples, from, to),
    dataGaps,
    heatEnergyKwh: Number(heatEnergyKwh.toFixed(2)),
    heatHeatingKwh: Number(heatHeatingKwhPrecise.toFixed(2)),
    heatHeatingKwhPrecise,
    heatHeatingAvailable,
    heatHotWaterKwh: Number(heatHotWaterKwhPrecise.toFixed(2)),
    heatHotWaterKwhPrecise,
    heatHotWaterAvailable,
    heatCountersUnchanged: countersUnchanged,
    heatSplitMethod: countersUnchanged && integratedHeat > 0 && heatHeatingAvailable ? 'integriert (nach Betriebsart)' : null,
    profileHeatEnergyKwh: Number(profileHeatEnergyKwh.toFixed(2)),
    profileHeatEnergyKwhPrecise: profileHeatEnergyKwh,
    profileHeatAvailable,
    consumptionKwh: Number(consumptionKwh.toFixed(2)),
    consumptionKwhPrecise: consumptionKwh,
    jaz: consumptionKwh > 0 && (!countersUnchanged || integratedHeat > 0) ? Number((heatEnergyKwh / consumptionKwh).toFixed(2)) : null,
    electricityCost: Number((consumptionKwh * priceCents / 100).toFixed(2)),
    compressorStarts: Number(compressorStarts.toFixed(2)),
    compressorStartsMethod,
    compressorStartsAvailable,
    startsPerDay: Number(startsPerDay.toFixed(2)),
    averageRunTimeMinutes: averageRunTimeMinutes == null ? null : Number(averageRunTimeMinutes.toFixed(1)),
    compressorRunTimeMethod,
    compressorRunTimeSeriesMethod: frequencySensor ? 'Frequenz-Laufzeit'
      : compressorHoursInRange.length ? 'Betriebsstundenzähler (verteilt)' : 'keine Daten',
    consumptionMethod: measuredCounters.length ? 'gemessen' : powerReadingsInRange.length ? 'integriert' : 'keine Daten',
    heatMethod: integratedHeat > 0 ? 'integriert (Zähler unverändert)' : heatCountersInRange.length ? 'Zähler' : thermalReadingsInRange.length ? 'integriert' : 'keine Daten',
    interval: mode,
    series
  };
}

function trafficLight(level, reason) {
  const labels = { good: 'Gut', warn: 'Auffällig', bad: 'Schlecht', neutral: 'Neutral' };
  return { level, label: labels[level], reason };
}

function trendFor(value, previousValue, higherIsBetter = null) {
  if (!Number.isFinite(value) || !Number.isFinite(previousValue)) {
    return {
      direction: 'flat', sentiment: 'neutral', delta: null, deltaPct: null,
      previousValue: Number.isFinite(previousValue) ? previousValue : null,
      label: 'Kein Vorzeitraum'
    };
  }
  const delta = value - previousValue;
  const tolerance = Math.max(Math.abs(previousValue) * 0.005, 0.01);
  const direction = delta > tolerance ? 'up' : delta < -tolerance ? 'down' : 'flat';
  const sentiment = direction === 'flat' || higherIsBetter === null
    ? 'neutral'
    : ((direction === 'up') === higherIsBetter ? 'better' : 'worse');
  const sign = delta > 0 ? '+' : '';
  const roundedDelta = Number(delta.toFixed(2));
  const deltaPct = previousValue === 0 ? null : Number((delta / Math.abs(previousValue) * 100).toFixed(1));
  const pctLabel = deltaPct === null ? '' : ` (${deltaPct > 0 ? '+' : ''}${new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 }).format(deltaPct)} %)`;
  const sentimentLabel = direction === 'flat' ? 'gleich zum Vorzeitraum'
    : sentiment === 'better' ? 'besser als im Vorzeitraum'
      : sentiment === 'worse' ? 'schlechter als im Vorzeitraum'
        : direction === 'up' ? 'höher als im Vorzeitraum' : 'niedriger als im Vorzeitraum';
  return {
    direction,
    sentiment,
    delta: roundedDelta,
    deltaPct,
    previousValue,
    label: `${sign}${new Intl.NumberFormat('de-DE', { maximumFractionDigits: 2 }).format(roundedDelta)}${pctLabel} · ${sentimentLabel}`
  };
}

function compareMetric(value, previousValue, unit, higherIsBetter = null) {
  const trend = trendFor(value, previousValue, higherIsBetter);
  return { value, unit, trend, trafficLight: trafficLight('neutral', 'Kein Vergleich verfügbar.') };
}

function trafficForJaz(value, profile, outdoorC) {
  if (!Number.isFinite(value)) return trafficLight('neutral', 'Keine JAZ berechenbar.');
  if (Number.isFinite(outdoorC) && outdoorC < 0) {
    const condition = `Frostperiode, Ø ${new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 }).format(outdoorC)} °C`;
    if (value >= 3.5) return trafficLight('good', `JAZ ≥ 3,5; ${condition}.`);
    if (value >= 2.8) return trafficLight('warn', `JAZ 2,8–3,49; ${condition}.`);
    return trafficLight('bad', `JAZ < 2,8; ${condition}.`);
  }
  const format = (number) => new Intl.NumberFormat('de-DE', { maximumFractionDigits: 2 }).format(number);
  if (value >= profile.targetJazGood) return trafficLight('good', `JAZ ${format(value)} · mindestens KfW-55-Praxisziel (${format(profile.targetJazGood)}).`);
  if (value >= profile.referenceJazDin) return trafficLight('warn', `JAZ ${format(value)} · mindestens DIN-Nachweis (${format(profile.referenceJazDin)}), unter KfW-55-Praxisziel (${format(profile.targetJazGood)}).`);
  return trafficLight('bad', `JAZ ${format(value)} · unter DIN-Nachweis (${format(profile.referenceJazDin)}).`);
}

function trafficForTargetRatio(percent, metricName) {
  if (!Number.isFinite(percent)) return trafficLight('neutral', `Kein saisonaler Sollwert für ${metricName} verfügbar.`);
  if (percent <= 100) return trafficLight('good', `≤ 100 % des saisonalen KfW-55-Solls (${percent.toFixed(1)} %).`);
  if (percent <= 120) return trafficLight('warn', `100–120 % des saisonalen KfW-55-Solls (${percent.toFixed(1)} %).`);
  return trafficLight('bad', `> 120 % des saisonalen KfW-55-Solls (${percent.toFixed(1)} %).`);
}

function trafficForStarts(value, available) {
  if (!available || !Number.isFinite(value)) return trafficLight('neutral', 'Keine Starts berechenbar.');
  if (value <= 4) return trafficLight('good', '≤ 4 Starts pro Tag (FBH mit hoher Speichermasse).');
  if (value <= 8) return trafficLight('warn', '5–8 Starts pro Tag; Taktung beobachten.');
  return trafficLight('bad', '> 8 Starts pro Tag; häufiges Takten.');
}

function trafficForRuntime(value) {
  if (!Number.isFinite(value)) return trafficLight('neutral', 'Keine Laufzeit pro Start berechenbar.');
  if (value >= 90) return trafficLight('good', 'Ø Laufzeit ≥ 90 Minuten pro Start (FBH-Ziel).');
  if (value >= 45) return trafficLight('warn', 'Ø Laufzeit 45–89 Minuten pro Start.');
  return trafficLight('bad', 'Ø Laufzeit < 45 Minuten pro Start.');
}

function trafficForCycling(startsPerDay, startsAvailable, runtimeMinutes) {
  const startStatus = trafficForStarts(startsPerDay, startsAvailable);
  const runtimeStatus = trafficForRuntime(runtimeMinutes);
  const severity = { neutral: 0, good: 1, warn: 2, bad: 3 };
  const candidates = [startStatus, runtimeStatus].filter((status) => status.level !== 'neutral');
  if (!candidates.length) return trafficLight('neutral', 'Keine Taktungswerte verfügbar.');
  const selected = candidates.reduce((worst, status) =>
    severity[status.level] > severity[worst.level] ? status : worst);
  return trafficLight(selected.level, candidates.map((status) => status.reason).join(' '));
}

function matchingLatestSample(samples, pattern, from, to) {
  const matches = typeof pattern === 'function' ? pattern : (name) => pattern.test(name);
  return samples.filter((sample) => matches(key(sample))
    && new Date(sample.at).getTime() >= from && new Date(sample.at).getTime() <= to && asNumber(sample.value) !== null)
    .sort((a, b) => new Date(b.at) - new Date(a.at))[0] ?? null;
}

function asMetric(sample, fallbackUnit) {
  const value = sample ? asNumber(sample.value) : null;
  return value === null ? null : { value, unit: fallbackUnit ?? sample.unit ?? '', sampledAt: sample.at };
}

function numericStateTimeline(samples, predicate) {
  const rows = samples.filter((sample) => predicate(key(sample)) && asNumber(sample.value) !== null)
    .sort((a, b) => new Date(a.at) - new Date(b.at));
  const latestById = new Map();
  let index = 0;
  return (at) => {
    const time = new Date(at).getTime();
    while (index < rows.length && new Date(rows[index].at).getTime() <= time) {
      latestById.set(rows[index].id, asNumber(rows[index].value));
      index += 1;
    }
    const values = [...latestById.values()];
    return {
      available: values.length > 0,
      active: values.some((value) => value > 0),
      off: values.length > 0 && values.every((value) => value <= 0)
    };
  };
}

function averageMetricValue(samples, predicate, normalize, from, to) {
  let sum = 0;
  let count = 0;
  for (const sample of samples) {
    if (!predicate(key(sample))) continue;
    const at = Date.parse(sample.at);
    const value = normalize(sample);
    if (at < from || at > to || !Number.isFinite(value)) continue;
    sum += value * (sample.pollCount ?? 1);
    count += sample.pollCount ?? 1;
  }
  return count ? sum / count : null;
}

function flowRateStatistics(samples, from, to) {
  const flowIds = new Set(chooseByName(samples, isFlowMeter).map((sample) => sample.id));
  const pumpAt = numericStateTimeline(samples, isHeatingPump);
  const compressorAt = numericStateTimeline(samples, isCompressorFrequency);
  const readings = samples.filter((sample) => flowIds.has(sample.id)
    && new Date(sample.at).getTime() >= from && new Date(sample.at).getTime() <= to
    && flowRateLpm(sample) !== null)
    .sort((a, b) => new Date(a.at) - new Date(b.at));
  let sum = 0;
  let count = 0;
  for (const sample of readings) {
    const pump = pumpAt(sample.at);
    const compressor = compressorAt(sample.at);
    if (!(pump.available && compressor.available && pump.off && compressor.off)) {
      sum += flowRateLpm(sample) * (sample.pollCount ?? 1);
      count += sample.pollCount ?? 1;
    }
  }
  return {
    average: count ? sum / count : null,
    activity: {
      pump: pumpAt(to),
      compressor: compressorAt(to)
    }
  };
}

function latestSpread(samples, from, to) {
  const readings = new Map();
  for (const sample of samples) {
    const ms = new Date(sample.at).getTime();
    if (ms < from || ms > to) continue;
    const name = key(sample);
    const number = asNumber(sample.value);
    if (number === null) continue;
    const kind = isMeasuredSupplyTemperature(name) ? 'flow'
      : isMeasuredReturnTemperature(name) ? 'return' : null;
    if (!kind) continue;
    const values = readings.get(ms) ?? {};
    values[kind] = number;
    readings.set(ms, values);
  }
  const matching = [...readings.entries()].filter(([, row]) => Number.isFinite(row.flow) && Number.isFinite(row.return))
    .sort((a, b) => b[0] - a[0])[0];
  return matching ? matching[1].flow - matching[1].return : null;
}

function trafficForSpread(value, targetSpreadK) {
  if (!Number.isFinite(value)) return trafficLight('neutral', 'Keine Spreizung berechenbar.');
  const configured = Number.isFinite(targetSpreadK) && targetSpreadK > 0;
  const target = configured ? targetSpreadK : 5;
  const lowGood = Math.min(3, Math.max(1.5, target - 1.5));
  const highGood = Math.max(7, target + 2);
  const fmt = (number) => new Intl.NumberFormat('de-DE', { maximumFractionDigits: 2 }).format(number);
  const targetLabel = configured ? `Soll WP010 ${fmt(target)} K` : `angenommenes Soll ${fmt(target)} K`;
  if (value < 0) return trafficLight('bad', 'Negative Spreizung (Rücklauf > Vorlauf) – Fühler oder Abtau-/Umschaltphase prüfen.');
  if (value < 1) return trafficLight('warn', 'Sehr kleine Spreizung (< 1 K) – kurz nach Takt-/WW-Wechsel oder bei sehr hohem Durchfluss normal; nur bei Dauerzustand prüfen.');
  if (value < lowGood) return trafficLight('warn', `Kleine Spreizung (${fmt(value)} K bei ${targetLabel}) – hoher Durchfluss bzw. kleine Teillast; für die WP-Effizienz unkritisch.`);
  if (value <= highGood) return trafficLight('good', configured
    ? `Spreizung im Zielbereich (${fmt(lowGood)}–${fmt(highGood)} K; Soll WP010: ${fmt(target)} K).`
    : 'Spreizung 3–7 K (Auslegung 35/28 °C; Sollwert nicht verfügbar).');
  if (value <= highGood + 2) return trafficLight('warn', `Große Spreizung (> ${fmt(highGood)} K) – Durchfluss bzw. abgeregelte Heizkreise prüfen.`);
  return trafficLight('bad', `Sehr große Spreizung (> ${fmt(highGood + 2)} K) – zu geringer Durchfluss; Ventile, Pumpe und Filter prüfen.`);
}

function trafficForFlow(value, pump, compressor, mode) {
  if (mode?.isLowFlow) return trafficLight('bad', 'Anlage meldet Durchflussmangel (Betriebsart 4).');
  if (mode?.isStandby || (pump.available && compressor.available && pump.off && compressor.off)) {
    return trafficLight('neutral', 'Pumpe im Standby – Durchfluss wird im Betrieb bewertet.');
  }
  if (!Number.isFinite(value)) return trafficLight('neutral', 'Kein Durchflussmesswert verfügbar.');
  const formatted = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 });
  const detail = `${formatted.format(value)} l/min (${formatted.format(value * 60)} l/h)`;
  if (mode?.isDefrost) {
    if (value >= 27) return trafficLight('good', `${detail} – Wolf-Abtaumindestwert 27 l/min erreicht.`);
    if (value >= 26.5) return trafficLight('warn', `${detail} – Knapp unter Wolf-Abtaumindestwert 27 l/min (1.620 l/h); Messgenauigkeit beachten.`);
    return trafficLight(value >= 20 ? 'warn' : 'bad', `${detail} – Unter Wolf-Abtaumindestwert 27 l/min (1.620 l/h).`);
  }
  if (value >= 16) return trafficLight('good', `${detail} – ≥ 16 l/min (Nennwert CHA-07: 20 l/min bei 5 K).`);
  if (value >= 10) return trafficLight('warn', `${detail} – 10–15,9 l/min; unter 16 l/min, Heizkreise/Ventile prüfen.`);
  return trafficLight('bad', `${detail} – < 10 l/min; Wolf-Prüfschwelle für Durchflussmangel.`);
}

function trafficForWaterPressure(value) {
  if (!Number.isFinite(value)) return trafficLight('neutral', 'Kein Heizkreis-Druckmesswert verfügbar.');
  if (value < 1) return trafficLight('bad', 'Unter 1,0 bar Mindestdruck (Fehler 107 ab < 0,5 bar).');
  if (value < 1.5) return trafficLight('warn', 'Unter Wolf-Nachfüllgrenze 1,5 bar; Druck prüfen/nachfüllen.');
  if (value <= 2.3) return trafficLight('good', 'Optimaler CHA-07-Betriebsdruck (1,5–2,3 bar; Kaltfüllung ~2,0 bar).');
  if (value <= 2.5) return trafficLight('warn', 'Nahe max. CHA-07-Betriebsdruck / Außen-Sicherheitsventil 2,5 bar.');
  return trafficLight('bad', 'Über max. CHA-07-Betriebsdruck / Sicherheitsventil 2,5 bar.');
}

function sampleSpanMs(samples, from, to) {
  let first = Infinity;
  let last = -Infinity;
  for (const sample of samples) {
    const at = new Date(sample.at).getTime();
    if (at < from || at > to || asNumber(sample.value) === null) continue;
    first = Math.min(first, at);
    last = Math.max(last, at);
  }
  return Number.isFinite(first) ? last - first : 0;
}

export function isHotWaterActive(samples, from, to, mode = operatingState(samples, from, to).operatingMode) {
  if (mode && modeLabels.has(mode.code)) return mode.isHotWater;
  const sample = samples.filter((row) => hotWaterStatusPattern(key(row))
    && new Date(row.at).getTime() >= from && new Date(row.at).getTime() <= to)
    .sort((a, b) => new Date(b.at) - new Date(a.at))[0];
  return isHotWaterStatusValue(sample);
}

export function isHotWaterStatusParameter(name) {
  return hotWaterStatusPattern(String(name ?? '').toLocaleLowerCase('de-DE'));
}

export function isHotWaterStatusValue(sample) {
  if (!sample) return false;
  if (/3wuv/i.test(key(sample))) {
    const valvePosition = asNumber(sample.value);
    return valvePosition === 1 || /warmwasser|ww|bereitung/i.test(String(sample.value ?? ''));
  }
  const numeric = asNumber(sample.value);
  return numeric === null ? /^(true|on|aktiv|ein|bereitung)$/i.test(String(sample.value)) : numeric > 0;
}

function heaterPowerPattern(name) {
  return !/\bwp\s*\+\s*ehz\b/i.test(name)
    && /heizstab.*(?:leistung|power)|(?:leistung|power).*heizstab|ehz.*(?:leistung|power)|(?:leistung|power).*ehz|elektroheizung.*(?:leistung|power)/i.test(name);
}

function heaterStatusPattern(name) {
  return /^\S+ e-?heizung(?: phase (?:1|2 und 3))?$/i.test(name);
}

function heaterHoursPattern(name) {
  return /(?:betriebsstunden.*e-?heizung|e-?heizung.*betriebsstunden)/i.test(name);
}

function hotWaterStatusPattern(name) {
  if (/wp\d+|freigabe|max\.|verz\.|hysterese|priorit|betriebsart|korrektur/i.test(name)) return false;
  return /3wuv.*(?:hz\s*\/\s*ww|warmwasser|umschaltventil)|warmwasser.*(?:status|aktiv|bereitung|betrieb)|(?:status|aktiv|bereitung|betrieb).*warmwasser/i.test(name);
}

function heaterStatusValue(value) {
  const numeric = asNumber(value);
  if (numeric !== null) {
    return numeric > 0;
  }
  const normalized = String(value ?? '').trim().toLocaleLowerCase('de-DE');
  if (/^(true|on|ein|aktiv|an)$/.test(normalized)) return true;
  if (/^(false|off|aus|inaktiv)$/.test(normalized)) return false;
  return null;
}

function trafficForSupply(value, outdoorC, hotWaterActive) {
  if (hotWaterActive) return trafficLight('neutral', 'Warmwasserbereitung aktiv; FBH-Vorlauf-Soll ist in dieser Phase nicht anwendbar.');
  if (!Number.isFinite(value)) return trafficLight('neutral', 'Keine Vorlauftemperatur verfügbar.');
  const frost = Number.isFinite(outdoorC) && outdoorC < 0;
  const limit = frost ? 35 : 33;
  const weather = frost ? `Frostperiode (Ø außen ${outdoorC.toFixed(1)} °C)` : 'FBH-Auslegung 35/28 °C';
  if (value <= limit) return trafficLight('good', `Vorlauf ≤ ${limit} °C; ${weather}.`);
  if (value <= 38) return trafficLight('warn', `Vorlauf über ${limit} bis 38 °C; ${weather}.`);
  return trafficLight('bad', 'Vorlauf > 38 °C; Heizkurve und Betriebszustand prüfen.');
}

function trafficForHeater(sensorAvailable, powerKwValue, sharePercent, outdoorC, profile, statusActive, statusOff) {
  if (!sensorAvailable) return trafficLight('neutral', 'Kein separater Heizstab-Messwert verfügbar; WP+EHZ-Sammelleistung ist nicht ausreichend.');
  const active = (Number.isFinite(powerKwValue) && powerKwValue > 0) || statusActive;
  if (statusOff && !active) return trafficLight('good', 'Heizstab aus (Statussensor).');
  if (active && Number.isFinite(outdoorC) && outdoorC > profile.bivalenceTempC) {
    return trafficLight('bad', `Heizstab aktiv bei Ø außen ${outdoorC.toFixed(1)} °C, oberhalb des Bivalenzpunkts ${profile.bivalenceTempC} °C.`);
  }
  if (active && !Number.isFinite(outdoorC)) return trafficLight('warn', 'Heizstab aktiv; Außentemperatur für den Bivalenzvergleich fehlt.');
  if (Number.isFinite(sharePercent) && sharePercent > 5) return trafficLight('bad', `Heizstabanteil ${sharePercent.toFixed(1)} % (> 5 %).`);
  if (Number.isFinite(sharePercent) && sharePercent > 2) return trafficLight('warn', `Heizstabanteil ${sharePercent.toFixed(1)} % (2–5 %).`);
  if (Number.isFinite(sharePercent) || !active || (Number.isFinite(outdoorC) && outdoorC <= profile.bivalenceTempC)) {
    return trafficLight('good', Number.isFinite(outdoorC) && outdoorC <= profile.bivalenceTempC && active
      ? `Heizstab nur unterhalb des Bivalenzpunkts ${profile.bivalenceTempC} °C aktiv.`
      : 'Heizstab aus bzw. Anteil ≤ 2 %.');
  }
  return trafficLight('neutral', 'Heizstabanteil im Zeitraum nicht berechenbar.');
}

export function compareAnalytics(current, previous, currentSamples, previousSamples, previousAvailable, profile = KFW55_PROFILE) {
  const currentFrom = new Date(current.from).getTime();
  const currentTo = new Date(current.to).getTime();
  const previousFrom = new Date(previous.from).getTime();
  const previousTo = new Date(previous.to).getTime();
  const prev = previousAvailable ? previous : null;
  const targets = calculateSeasonalTargets(profile, current.from, current.to);
  const outdoorC = averageMetricValue(currentSamples, isMeasuredOutdoorTemperature,
    (sample) => asNumber(sample.value), currentFrom, currentTo);
  const recordedSampleSpanMs = sampleSpanMs(currentSamples, currentFrom, currentTo);
  const sampleSpanSufficient = recordedSampleSpanMs >= 60 * 60 * 1000;
  const actualWpElectricityKwh = current.consumptionKwhPrecise ?? current.consumptionKwh;
  const actualHeatKwh = current.profileHeatEnergyKwhPrecise ?? current.profileHeatEnergyKwh;
  const actualHeatHeatingKwh = current.heatHeatingAvailable
    ? current.heatHeatingKwhPrecise ?? current.heatHeatingKwh : null;
  const actualHeatHotWaterKwh = current.heatHotWaterAvailable
    ? current.heatHotWaterKwhPrecise ?? current.heatHotWaterKwh : null;
  const consumptionTargetPct = targets.electricityWpKwh > 0
    ? actualWpElectricityKwh / targets.electricityWpKwh * 100 : null;
  const heatTargetPct = targets.heatTotalKwh > 0
    ? actualHeatKwh / targets.heatTotalKwh * 100 : null;
  const heatHeatingTargetPct = sampleSpanSufficient && actualHeatHeatingKwh !== null && targets.heatHeatingKwh > 0
    ? actualHeatHeatingKwh / targets.heatHeatingKwh * 100 : null;
  const heatHotWaterTargetPct = sampleSpanSufficient && actualHeatHotWaterKwh !== null && targets.hotWaterKwh > 0
    ? actualHeatHotWaterKwh / targets.hotWaterKwh * 100 : null;
  const currentPeriodSamples = currentSamples.filter((sample) => {
    const at = new Date(sample.at).getTime();
    return at >= currentFrom && at <= currentTo;
  });
  const heaterPowerSensors = chooseByName(currentPeriodSamples, heaterPowerPattern);
  const heaterEnergySensors = chooseByName(currentPeriodSamples, heaterEnergyPattern);
  const heaterHoursSensors = chooseByName(currentPeriodSamples, heaterHoursPattern);
  const heaterStatusById = new Map();
  for (const sample of currentPeriodSamples) {
    if (!heaterStatusPattern(key(sample))) continue;
    const previousStatus = heaterStatusById.get(sample.id);
    if (!previousStatus || new Date(sample.at).getTime() > new Date(previousStatus.at).getTime()) {
      heaterStatusById.set(sample.id, sample);
    }
  }
  const heaterStatusValues = [...heaterStatusById.values()]
    .map((sample) => heaterStatusValue(sample.value))
    .filter((value) => value !== null);
  const heaterStatusActive = heaterStatusValues.includes(true);
  const heaterStatusOff = heaterStatusValues.length > 0 && heaterStatusValues.every((value) => value === false);
  const heaterIds = new Set([...heaterEnergySensors, ...heaterPowerSensors, ...heaterHoursSensors].map((sensor) => sensor.id));
  const heaterRows = Map.groupBy(currentSamples.filter((row) => heaterIds.has(row.id)), (row) => row.id);
  const heaterHours = heaterHoursSensors.reduce((sum, sensor) =>
    sum + counterDelta(heaterRows.get(sensor.id), currentFrom, currentTo), 0);
  const heaterEnergyKwh = heaterEnergySensors.reduce((sum, sensor) => sum + counterDelta(
    heaterRows.get(sensor.id), currentFrom, currentTo
  ), 0) + heaterPowerSensors.reduce((sum, sensor) => sum + integrationKwh(
    heaterRows.get(sensor.id), currentFrom, currentTo, 5 * 60000
  ), 0);
  const heaterSharePercent = actualWpElectricityKwh > 0
    ? heaterEnergyKwh / actualWpElectricityKwh * 100 : null;
  const metrics = {
    consumptionKwh: compareMetric(current.consumptionKwh, prev?.consumptionKwh ?? null, 'kWh', false),
    electricityCost: compareMetric(current.electricityCost, prev?.electricityCost ?? null, '€', false),
    jaz: compareMetric(current.jaz, prev?.jaz ?? null, '', true),
    heatEnergyKwh: compareMetric(current.heatEnergyKwh, prev?.heatEnergyKwh ?? null, 'kWh', null),
    heatHeatingKwh: compareMetric(
      current.heatHeatingAvailable ? current.heatHeatingKwh : null,
      prev?.heatHeatingAvailable ? prev.heatHeatingKwh : null, 'kWh', false
    ),
    heatHotWaterKwh: compareMetric(
      current.heatHotWaterAvailable ? current.heatHotWaterKwh : null,
      prev?.heatHotWaterAvailable ? prev.heatHotWaterKwh : null, 'kWh', false
    ),
    compressorStarts: compareMetric(current.compressorStarts, prev?.compressorStarts ?? null, 'Starts', false),
    startsPerDay: compareMetric(current.startsPerDay, prev?.startsPerDay ?? null, 'Starts/Tag', false),
    averageRunTimeMinutes: compareMetric(current.averageRunTimeMinutes, prev?.averageRunTimeMinutes ?? null, 'min/Start', true)
  };
  metrics.consumptionKwh.trafficLight = !sampleSpanSufficient
    ? trafficLight('neutral', 'Noch zu wenig Messzeit im gewählten Zeitraum.')
    : current.consumptionMethod === 'keine Daten'
      ? trafficLight('neutral', 'Kein WP-Strommesswert für den Zeitraum verfügbar.')
      : trafficForTargetRatio(consumptionTargetPct, 'WP-Strom');
  metrics.electricityCost.trafficLight = prev
    ? (metrics.electricityCost.trend.sentiment === 'better' ? trafficLight('good', 'Niedrigere Stromkosten als im Vorzeitraum.')
      : metrics.electricityCost.trend.sentiment === 'worse' ? trafficLight('warn', 'Höhere Stromkosten als im Vorzeitraum.')
        : trafficLight('neutral', 'Kein wesentlicher Kostenunterschied zum Vorzeitraum.'))
    : trafficLight('neutral', 'Kein Vorzeitraum für den Kostenvergleich.');
  metrics.jaz.trafficLight = current.heatCountersUnchanged && current.jaz === null
    ? trafficLight('neutral', 'Wartet auf Wärmezähler-Aktualisierung.')
    : trafficForJaz(current.jaz, profile, outdoorC);
  metrics.heatEnergyKwh.trafficLight = !sampleSpanSufficient
    ? trafficLight('neutral', 'Noch zu wenig Messzeit im gewählten Zeitraum.')
    : !current.profileHeatAvailable
      ? trafficLight('neutral', 'Kein Wärmemesswert für den Zeitraum verfügbar.')
      : trafficForTargetRatio(heatTargetPct, 'Wärmemenge');
  metrics.heatHeatingKwh.trafficLight = current.heatCountersUnchanged && !current.heatHeatingAvailable
    ? trafficLight('neutral', 'Zähler noch nicht aktualisiert.')
    : !sampleSpanSufficient
    ? trafficLight('neutral', 'Noch zu wenig Messzeit im gewählten Zeitraum.')
    : !current.heatHeatingAvailable
      ? trafficLight('neutral', 'Kein Wärmemesswert für Heizen im Zeitraum verfügbar.')
      : trafficForTargetRatio(heatHeatingTargetPct, 'Heizen');
  metrics.heatHotWaterKwh.trafficLight = current.heatCountersUnchanged && !current.heatHotWaterAvailable
    ? trafficLight('neutral', 'Zähler noch nicht aktualisiert.')
    : !sampleSpanSufficient
    ? trafficLight('neutral', 'Noch zu wenig Messzeit im gewählten Zeitraum.')
    : !current.heatHotWaterAvailable
      ? trafficLight('neutral', 'Kein Wärmemesswert für Warmwasser im Zeitraum verfügbar.')
      : trafficForTargetRatio(heatHotWaterTargetPct, 'Warmwasser');
  metrics.compressorStarts.trafficLight = trafficForCycling(
    current.startsPerDay, current.compressorStartsAvailable, current.averageRunTimeMinutes
  );
  metrics.startsPerDay.trafficLight = metrics.compressorStarts.trafficLight;
  metrics.averageRunTimeMinutes.trafficLight = trafficForRuntime(current.averageRunTimeMinutes);
  if (!sampleSpanSufficient) {
    const insufficientCoverage = trafficLight('neutral', 'Noch zu wenig Messzeit im gewählten Zeitraum.');
    metrics.compressorStarts.trafficLight = insufficientCoverage;
    metrics.startsPerDay.trafficLight = insufficientCoverage;
  }
  metrics.consumptionKwh.benchmark = {
    actualKwh: actualWpElectricityKwh,
    targetKwh: targets.electricityWpKwh,
    percentOfTarget: consumptionTargetPct === null ? null : Number(consumptionTargetPct.toFixed(1)),
    deltaKwh: Number((current.consumptionKwh - targets.electricityWpKwh).toFixed(2))
  };
  metrics.heatEnergyKwh.benchmark = {
    actualKwh: actualHeatKwh,
    targetKwh: targets.heatTotalKwh,
    percentOfTarget: heatTargetPct === null ? null : Number(heatTargetPct.toFixed(1)),
    deltaKwh: Number((current.profileHeatEnergyKwh - targets.heatTotalKwh).toFixed(2))
  };
  metrics.heatHeatingKwh.benchmark = {
    actualKwh: actualHeatHeatingKwh,
    targetKwh: targets.heatHeatingKwh,
    percentOfTarget: heatHeatingTargetPct === null ? null : Number(heatHeatingTargetPct.toFixed(1)),
    deltaKwh: actualHeatHeatingKwh === null ? null : Number((actualHeatHeatingKwh - targets.heatHeatingKwh).toFixed(2))
  };
  metrics.heatHotWaterKwh.benchmark = {
    actualKwh: actualHeatHotWaterKwh,
    targetKwh: targets.hotWaterKwh,
    percentOfTarget: heatHotWaterTargetPct === null ? null : Number(heatHotWaterTargetPct.toFixed(1)),
    deltaKwh: actualHeatHotWaterKwh === null ? null : Number((actualHeatHotWaterKwh - targets.hotWaterKwh).toFixed(2))
  };

  const liveValues = {
    supplyTemperature: asMetric(matchingLatestSample(currentSamples, isMeasuredSupplyTemperature, currentFrom, currentTo), '°C'),
    electricalPowerKw: asMetric(matchingLatestSample(currentSamples, /leistungsaufnahme|stromleistung|aufnahmeleistung/i, currentFrom, currentTo), 'kW'),
    compressorFrequencyHz: asMetric(matchingLatestSample(currentSamples, isCompressorFrequency, currentFrom, currentTo), 'Hz'),
    heaterPowerKw: asMetric(matchingLatestSample(currentSamples, heaterPowerPattern, currentFrom, currentTo), 'kW')
  };
  for (const keyName of ['electricalPowerKw', 'heaterPowerKw']) {
    if (liveValues[keyName]) {
      liveValues[keyName].value = powerKw(liveValues[keyName].value, liveValues[keyName].unit);
      liveValues[keyName].unit = 'kW';
    }
  }
  if (heaterStatusOff && !(liveValues.heaterPowerKw?.value > 0)) {
    const lastStatusAt = [...heaterStatusById.values()]
      .sort((a, b) => new Date(b.at) - new Date(a.at))[0]?.at;
    liveValues.heaterPowerKw = { value: 0, unit: 'kW', sampledAt: lastStatusAt };
  }
  const currentSpread = latestSpread(currentSamples, currentFrom, currentTo);
  const targetSpread = asNumber(matchingLatestSample(currentSamples, isTargetSpread, -Infinity, currentTo)?.value);
  const previousSpread = previousAvailable ? latestSpread(previousSamples, previousFrom, previousTo) : null;
  const currentSupply = liveValues.supplyTemperature?.value ?? null;
  const previousSupply = previousAvailable
    ? asNumber(matchingLatestSample(previousSamples, isMeasuredSupplyTemperature, previousFrom, previousTo)?.value) : null;
  const previousPowerSample = previousAvailable
    ? matchingLatestSample(previousSamples, /leistungsaufnahme|stromleistung|aufnahmeleistung/i, previousFrom, previousTo) : null;
  const previousPower = previousPowerSample
    ? powerKw(asNumber(previousPowerSample.value), previousPowerSample.unit) : null;
  const heaterPower = liveValues.heaterPowerKw?.value ?? null;
  const previousHeaterSample = previousAvailable
    ? matchingLatestSample(previousSamples, heaterPowerPattern, previousFrom, previousTo) : null;
  const previousHeaterPower = previousHeaterSample
    ? powerKw(asNumber(previousHeaterSample.value), previousHeaterSample.unit) : null;
  const previousFrequency = previousAvailable
    ? asNumber(matchingLatestSample(previousSamples, isCompressorFrequency, previousFrom, previousTo)?.value) : null;
  const mode = current.operatingMode;
  const hotWaterActive = isHotWaterActive(currentSamples, currentFrom, currentTo, mode);
  const phase = mode?.isDefrost ? 'Abtaubetrieb' : mode?.isHotWater ? mode.label : null;
  const phaseLight = phase && trafficLight('neutral', `${phase} aktiv – Vorlauf/Spreizung in dieser Phase nicht für FBH-Soll bewertbar.`);
  const currentFlowSample = matchingLatestSample(currentSamples, isFlowMeter, currentFrom, currentTo);
  const currentFlowValue = currentFlowSample ? flowRateLpm(currentFlowSample) : null;
  const currentFlowStats = flowRateStatistics(currentSamples, currentFrom, currentTo);
  const previousFlowStats = previousAvailable
    ? flowRateStatistics(previousSamples, previousFrom, previousTo) : { average: null };
  const flowTrendHigherIsBetter = Number.isFinite(currentFlowStats.average)
    && Number.isFinite(previousFlowStats.average)
    && !(currentFlowStats.average >= 16 && previousFlowStats.average >= 16)
    ? true : null;
  const flowMetric = compareMetric(
    currentFlowStats.average, previousFlowStats.average, 'l/min', flowTrendHigherIsBetter
  );
  flowMetric.value = currentFlowValue;
  flowMetric.sampledAt = currentFlowSample?.at ?? null;
  const currentPressureSample = matchingLatestSample(currentSamples, isHeatingCircuitPressure, currentFrom, currentTo);
  const currentPressureValue = currentPressureSample ? waterPressureBar(currentPressureSample) : null;
  const currentPressureAverage = averageMetricValue(
    currentSamples, isHeatingCircuitPressure, waterPressureBar, currentFrom, currentTo
  );
  const previousPressureAverage = previousAvailable
    ? averageMetricValue(previousSamples, isHeatingCircuitPressure, waterPressureBar, previousFrom, previousTo) : null;
  const pressureMetric = compareMetric(currentPressureAverage, previousPressureAverage, 'bar', null);
  pressureMetric.value = currentPressureValue;
  pressureMetric.sampledAt = currentPressureSample?.at ?? null;
  const annualizedWpKwhPerM2 = targets.days > 0
    ? actualWpElectricityKwh * 365 / targets.days / profile.areaM2 : null;
  const liveMetrics = {
    supplyTemperature: compareMetric(currentSupply, previousSupply, '°C', null),
    spread: compareMetric(currentSpread, previousSpread, 'K', null),
    flowRate: flowMetric,
    waterPressure: pressureMetric,
    electricalPowerKw: compareMetric(liveValues.electricalPowerKw?.value ?? null, previousPower, 'kW', null),
    compressorFrequencyHz: compareMetric(liveValues.compressorFrequencyHz?.value ?? null, previousFrequency, 'Hz', null),
    heaterPowerKw: compareMetric(heaterPower, previousHeaterPower, 'kW', false)
  };
  liveMetrics.supplyTemperature.trafficLight = phaseLight ?? trafficForSupply(liveValues.supplyTemperature?.value, outdoorC, hotWaterActive);
  liveMetrics.flowRate.trafficLight = trafficForFlow(
    currentFlowValue, currentFlowStats.activity.pump, currentFlowStats.activity.compressor, mode
  );
  liveMetrics.waterPressure.trafficLight = trafficForWaterPressure(currentPressureValue);
  const compressorInStandby = liveValues.compressorFrequencyHz?.value <= 0
    || liveValues.electricalPowerKw?.value <= 0;
  liveMetrics.spread.trafficLight = phaseLight ?? (compressorInStandby
    ? trafficLight('neutral', 'Verdichter im Standby – Spreizung wird im Betrieb bewertet.')
    : trafficForSpread(currentSpread, targetSpread));
  liveMetrics.electricalPowerKw.trafficLight = trafficLight('neutral', 'Momentanleistung ist lastabhängig; der Zeitraumverbrauch ist aussagekräftiger.');
  liveMetrics.compressorFrequencyHz.trafficLight = trafficLight('neutral', 'CHA-07-Bereich 20–95 Hz (Hz = Drehzahl, kein Startzähler).');
  liveMetrics.heaterPowerKw.trafficLight = trafficForHeater(
    heaterPowerSensors.length > 0 || heaterEnergySensors.length > 0
      || heaterStatusById.size > 0 || heaterHoursSensors.length > 0,
    heaterPower,
    heaterSharePercent,
    outdoorC,
    profile,
    heaterStatusActive,
    heaterStatusOff
  );
  if (heaterHours > 0) {
    liveMetrics.heaterPowerKw.trafficLight.reason += ` Im Zeitraum: ${heaterHours.toLocaleString('de-DE')} Betriebsstunden.`;
  }

  return {
    ...current,
    buildingProfile: profile,
    measurementCoverage: {
      sampleSpanMinutes: Number((recordedSampleSpanMs / 60000).toFixed(1)),
      sufficient: sampleSpanSufficient,
      minimumMinutes: 60
    },
    kfw55: {
      seasonalTargets: targets,
      actualHeatKwh,
      actualHeatHeatingKwh,
      actualHeatHotWaterKwh,
      actualWpElectricityKwh,
      heatPercentOfTarget: heatTargetPct === null ? null : Number(heatTargetPct.toFixed(1)),
      heatHeatingPercentOfTarget: heatHeatingTargetPct === null ? null : Number(heatHeatingTargetPct.toFixed(1)),
      heatHotWaterPercentOfTarget: heatHotWaterTargetPct === null ? null : Number(heatHotWaterTargetPct.toFixed(1)),
      electricityPercentOfTarget: consumptionTargetPct === null ? null : Number(consumptionTargetPct.toFixed(1)),
      averageOutdoorTemperatureC: outdoorC,
      annualizedWpKwhPerM2: annualizedWpKwhPerM2 === null ? null : Number(annualizedWpKwhPerM2.toFixed(2)),
      referenceWpKwhPerM2: Number((profile.annualElectricityWpKwh / profile.areaM2).toFixed(2)),
      referenceTotalEnergyKwhPerM2: Number((profile.annualElectricityTotalKwh / profile.areaM2).toFixed(2)),
      electricityMethod: targets.electricityMethod,
      heatingElementSharePercent: heaterSharePercent === null ? null : Number(heaterSharePercent.toFixed(1)),
      hotWaterActive
    },
    metrics,
    liveMetrics,
    previousPeriod: {
      from: previous.from,
      to: previous.to,
      available: previousAvailable,
      ...(previousAvailable ? { consumptionKwh: previous.consumptionKwh, electricityCost: previous.electricityCost, jaz: previous.jaz } : {})
    }
  };
}
