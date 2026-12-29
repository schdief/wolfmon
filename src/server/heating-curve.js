import {
  decodeMode, isOperatingMode, isOperatingParameter, isHotWaterStatusParameter, isHotWaterStatusValue, isMeasuredOutdoorTemperature,
  isMeasuredSupplyTemperature, isCompressorFrequency
} from './analytics.js';

const numeric = (value) => {
  const parsed = typeof value === 'number' ? value : Number(String(value ?? '').replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : null;
};

const specifications = {
  startOutdoorC: (name) => /startpunkt.*heizkurve/.test(name),
  normOutdoorC: (name) => /normaußentemperatur.*heizkurve|normaussentemperatur.*heizkurve/.test(name),
  normFlowC: (name) => /vorlauftemperatur.*heizkurve/.test(name),
  minFlowC: (name) => /sockeltemperatur|wp018.*kesselminimaltemp|tk-min/.test(name),
  maxFlowC: (name) => /wp017.*kesselmaximaltemp|tv-max/.test(name),
  hysteresisK: (name) => /wp011.*hysterese.*heizbetrieb|hysterese.*heizbetrieb/.test(name),
  hotWaterHysteresisK: (name) => /wp020.*hysterese.*warmwasser/.test(name),
  boilerSetpointC: (name) => /kesselsolltemperatur/.test(name)
};

export function isCurveReading(parameter) {
  const { kind, status } = classify(parameter);
  return kind !== null || status;
}

export function isCurveSetting(parameter) {
  return classify(parameter).settings.length > 0;
}

function classify(parameter) {
  const name = `${parameter.id} ${parameter.name}`.toLowerCase();
  const kind = isMeasuredOutdoorTemperature(name) ? 'outdoor'
    : isMeasuredSupplyTemperature(name) ? 'supply' : isCompressorFrequency(name) ? 'frequency' : null;
  return {
    kind,
    status: isOperatingParameter(parameter) || isHotWaterStatusParameter(name),
    settings: Object.keys(specifications).filter((key) => specifications[key](name))
  };
}

function curveFlowAt(outdoorC, parameters) {
  const start = parameters.startOutdoorC?.value;
  const norm = parameters.normOutdoorC?.value;
  const high = parameters.normFlowC?.value;
  const low = parameters.minFlowC?.value;
  const max = parameters.maxFlowC?.value ?? Infinity;
  if (![start, norm, high, low].every(Number.isFinite) || norm >= start) return null;
  const ratio = Math.max(0, Math.min(1, (start - outdoorC) / (start - norm)));
  return Math.max(low, Math.min(max, low + ratio * (high - low)));
}

function mean(values) {
  const valid = values.filter(Number.isFinite);
  return valid.length ? valid.reduce((sum, value) => sum + value, 0) / valid.length : null;
}

function groupCurveSamples(samples, startMs, endMs) {
  const parameters = Object.fromEntries(Object.keys(specifications).map((key) => [key, null]));
  const sensors = new Map();
  const grouped = new Map();
  const statusSamples = [];
  const outdoorReadings = [];
  for (const sample of samples) {
    if (!sensors.has(sample.id)) sensors.set(sample.id, classify(sample));
    const { kind, status, settings } = sensors.get(sample.id);
    const at = Date.parse(sample.at);
    if (status && at <= endMs) statusSamples.push(sample);
    const value = numeric(sample.value);
    if (value === null) continue;
    for (const key of settings) {
      if (!parameters[key] || at > Date.parse(parameters[key].sampledAt)) {
        parameters[key] = { value, unit: sample.unit ?? '', sampledAt: sample.at, name: sample.name };
      }
    }
    if (!kind || at < startMs || at > endMs) continue;
    if (kind === 'outdoor') outdoorReadings.push({ at, value });
    const row = grouped.get(sample.at) ?? {};
    row[kind] ??= value;
    grouped.set(sample.at, row);
  }
  return { parameters, grouped, statusSamples, outdoorReadings };
}

export function aggregateOperatingPoints(points) {
  const bins = new Map();
  for (const { outdoorC, supplyC, solarWm2 } of points) {
    const degree = Math.round(outdoorC);
    const bin = bins.get(degree) ?? {
      outdoorC: 0, supplyC: 0, count: 0, minSupplyC: supplyC, maxSupplyC: supplyC, solar: false
    };
    bin.outdoorC += outdoorC;
    bin.supplyC += supplyC;
    bin.count++;
    bin.minSupplyC = Math.min(bin.minSupplyC, supplyC);
    bin.maxSupplyC = Math.max(bin.maxSupplyC, supplyC);
    bin.solar ||= solarWm2 >= 150;
    bins.set(degree, bin);
  }
  return [...bins.values()].map((bin) => ({
    ...bin, outdoorC: bin.outdoorC / bin.count, supplyC: bin.supplyC / bin.count
  })).sort((a, b) => a.outdoorC - b.outdoorC);
}

export function roomHints(rooms, startsPerDay) {
  const hints = [];
  const valid = rooms.filter((room) => Number.isFinite(room.averages.temperatureC));
  const score = ({ averages }) => averages.targetTemperatureC ?? averages.temperatureC;
  const lead = valid.sort((a, b) => score(b) - score(a))[0];
  if (lead) {
    const { targetTemperatureC, temperatureC } = lead.averages;
    const target = targetTemperatureC == null ? 'kein Sollwert' : `Soll ${targetTemperatureC.toLocaleString('de-DE')} °C`;
    hints.push({ category: 'room', level: 'neutral', text: `Führungsraum ${lead.roomName}: Ø ${temperatureC.toLocaleString('de-DE')} °C, ${target}. Vor einer Absenkung der Heizkurve prüfen, ob dieser Raum warm genug bleibt.` });
  }
  const throttled = rooms.filter(({ source, averages: a }) => source === 'tado' && (
    (Number.isFinite(a.heatingDemandPct) && a.heatingDemandPct < 25)
    || (Number.isFinite(a.targetTemperatureC) && Number.isFinite(a.temperatureC) && a.temperatureC >= a.targetTemperatureC + 0.5)
  ));
  if (startsPerDay > 8 && throttled.length) {
    hints.push({ category: 'room', level: 'warn', text: `Häufiges Takten (${startsPerDay.toFixed(1).replace('.', ',')} Starts/Tag). ${throttled.map((room) => room.roomName).join(', ')}: Ø Heizbedarf unter 25 % oder mindestens 0,5 °C über Soll. Gedrosselte Heizkreise können das Takten begünstigen. Durchfluss und Heizkurve gemeinsam prüfen.` });
  }
  return hints;
}

export function analyzeHeatingCurve({ samples, from, to, profile, weather = [], demo = false, rooms = [], startsPerDay = null }) {
  const { parameters, grouped, statusSamples, outdoorReadings } = groupCurveSamples(samples, Date.parse(from), Date.parse(to));
  const theoreticalCurve = [];
  for (let outdoorC = -15; outdoorC <= 20; outdoorC += 1) {
    const flowC = curveFlowAt(outdoorC, parameters);
    if (flowC !== null) theoreticalCurve.push({ outdoorC, flowC });
  }

  statusSamples.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const hourly = weather.map((item) => ({ item, ms: Date.parse(item.at) })).sort((a, b) => a.ms - b.ms);
  let weatherIndex = 0;
  let statusIndex = 0;
  const latestHotWaterStatuses = new Map();
  let mode = null;
  let faultCode = 0;
  const orderedReadings = [...grouped.entries()].sort((a, b) => new Date(a[0]) - new Date(b[0]));
  const measuredPoints = orderedReadings.flatMap(([at, row]) => {
    const readingTime = new Date(at).getTime();
    while (statusIndex < statusSamples.length && new Date(statusSamples[statusIndex].at).getTime() <= readingTime) {
      const sample = statusSamples[statusIndex];
      if (isOperatingMode(sample)) mode = decodeMode(sample.value);
      else if (isOperatingParameter(sample)) faultCode = numeric(sample.value);
      else latestHotWaterStatuses.set(sample.id, sample);
      statusIndex += 1;
    }
    if (!Number.isFinite(row.outdoor) || !Number.isFinite(row.supply)
      || !Number.isFinite(row.frequency) || row.frequency <= 0
      || faultCode > 0 || (mode ? !mode.isHeating : [...latestHotWaterStatuses.values()].some(isHotWaterStatusValue))) return [];
    while (weatherIndex + 1 < hourly.length
      && Math.abs(hourly[weatherIndex + 1].ms - readingTime) < Math.abs(hourly[weatherIndex].ms - readingTime)) {
      weatherIndex++;
    }
    const closest = hourly[weatherIndex];
    const matchedWeather = closest && Math.abs(closest.ms - readingTime) <= 90 * 60000 ? closest.item : null;
    return [{
      at,
      outdoorC: row.outdoor,
      supplyC: row.supply,
      frequencyHz: row.frequency,
      curveFlowC: curveFlowAt(row.outdoor, parameters),
      solarWm2: matchedWeather?.shortwaveRadiation ?? null
    }];
  });
  const outdoorValues = measuredPoints.map((point) => point.outdoorC);
  const outdoorSpreadC = outdoorValues.length ? Math.max(...outdoorValues) - Math.min(...outdoorValues) : 0;
  const pointSpanMs = measuredPoints.length > 1
    ? new Date(measuredPoints.at(-1).at).getTime() - new Date(measuredPoints[0].at).getTime() : 0;
  const sufficientlyInformative = measuredPoints.length >= 3 && pointSpanMs >= 60 * 60 * 1000 && outdoorSpreadC >= 5;
  const deviations = measuredPoints.map((point) => point.supplyC - point.curveFlowC).filter(Number.isFinite);
  const averageDeviationC = mean(deviations);
  const sunnyPoints = measuredPoints.filter((point) => (point.solarWm2 ?? 0) >= 150).length;
  const wolfByHour = Map.groupBy(outdoorReadings, (reading) => Math.floor(reading.at / 3600000));
  const matchedHours = hourly.filter(({ ms }) => wolfByHour.has(Math.floor(ms / 3600000)));
  const temperatureHours = matchedHours.filter(({ item }) => Number.isFinite(item.temperature));
  const outdoorWolf = mean(temperatureHours.map(({ ms }) =>
    mean(wolfByHour.get(Math.floor(ms / 3600000)).map((reading) => reading.value))));
  const weatherTemperatures = temperatureHours.map(({ item }) => item.temperature);
  const weatherSolar = matchedHours.map(({ item }) => item.shortwaveRadiation).filter(Number.isFinite);
  const weatherSunshineHours = matchedHours.reduce((sum, { item }) => sum + (Number.isFinite(item.sunshineDuration) ? item.sunshineDuration / 3600 : 0), 0);
  const outdoorMeteo = mean(weatherTemperatures);
  const hints = roomHints(rooms, startsPerDay);
  if (!sufficientlyInformative) {
    hints.push({
      level: 'neutral',
      text: 'Noch zu wenig Laufzeit/Temperaturspanne für eine sichere Kurven-Empfehlung.'
    });
  } else if (averageDeviationC !== null && Math.abs(averageDeviationC) > 3) {
    hints.push({
      level: 'warn',
      text: `Der gemessene Vorlauf liegt im Mittel ${averageDeviationC > 0 ? 'über' : 'unter'} der Kurve (${Math.abs(averageDeviationC).toFixed(1)} °C); Heizbetrieb und Sensorlage prüfen.`
    });
  } else {
    hints.push({ level: 'good', text: 'Messpunkte liegen im Mittel nahe der hinterlegten Wolf-Heizkurve.' });
  }
  if (parameters.normFlowC && parameters.normFlowC.value > profile.designFlowC) {
    hints.push({
      level: 'warn',
      text: `Kurven-Vorlauf bei Normaußentemperatur (${parameters.normFlowC.value} °C) liegt über der FBH-Auslegung (${profile.designFlowC} °C); Einstellung fachlich prüfen.`
    });
  }
  if (parameters.hysteresisK && parameters.hysteresisK.value <= 2) {
    hints.push({
      level: 'neutral',
      text: `WP011 = ${parameters.hysteresisK.value} K (Heizen). Wolf CHA-07: Werkswert 2023: 2 K, 2026: 5 K. Eine schrittweise Erhöhung kann häufiges Takten reduzieren. Fachlich prüfen lassen.`
    });
  } else if (parameters.hysteresisK) {
    hints.push({
      level: 'neutral',
      text: `Wolf-Hysterese ${parameters.hysteresisK.value} K; gemeinsam mit Takten und Laufzeit bewerten, nicht isoliert ändern.`
    });
  }
  if (parameters.hotWaterHysteresisK && parameters.hotWaterHysteresisK.value <= 2) {
    hints.push({
      level: 'neutral',
      text: `WP020 = ${parameters.hotWaterHysteresisK.value} K (Warmwasser). Wolf CHA-07: Werkswert 2023: 2 K, 2026: 4 K. Das ist ein Vergleichswert, kein KfW-Soll.`
    });
  }
  if (sunnyPoints > 0) {
    hints.push({ level: 'neutral', text: `${sunnyPoints} Heiz-Messpunkte fielen auf sonnige Stunden; solare Gewinne können den Wärmebedarf senken.` });
  }
  if (demo) {
    hints.push({ level: 'neutral', text: 'Demo-Kurvenpunkte sind synthetisch und keine Anlagenmessung.' });
  }

  return {
    from,
    to,
    demo,
    parameters,
    theoreticalCurve,
    designFlowC: profile.designFlowC,
    measuredPoints,
    actualCurve: aggregateOperatingPoints(measuredPoints),
    coverage: {
      pointCount: measuredPoints.length,
      outdoorSpreadC: Number(outdoorSpreadC.toFixed(1)),
      spanMinutes: Number((pointSpanMs / 60000).toFixed(1)),
      sufficientlyInformative
    },
    weather: {
      source: demo ? 'Demo' : weather.length ? 'Open-Meteo' : 'nicht konfiguriert',
      hourlyCount: weather.length,
      overlapHours: matchedHours.length,
      wolfOutdoorAverageC: outdoorWolf === null ? null : Number(outdoorWolf.toFixed(1)),
      openMeteoOutdoorAverageC: outdoorMeteo === null ? null : Number(outdoorMeteo.toFixed(1)),
      deltaC: outdoorWolf === null || outdoorMeteo === null ? null : Number((outdoorWolf - outdoorMeteo).toFixed(1)),
      meanShortwaveRadiationWm2: mean(weatherSolar) === null ? null : Number(mean(weatherSolar).toFixed(1)),
      sunshineHours: Number(weatherSunshineHours.toFixed(1))
    },
    recommendations: hints
  };
}

export function makeDemoHeatingCurve({ from, to, profile }) {
  const base = Date.parse(from);
  const end = Date.parse(to);
  const durationMs = Math.max(1, end - base);
  const count = Math.max(1, Math.min(744, Math.ceil(durationMs / 3600000)));
  const stepMs = durationMs / count;
  const samples = [];
  const weather = [];
  const curveSamples = [
    ['Startpunkt Heizkurve', 16],
    ['Normaußentemperatur Heizkurve', -14],
    ['Vorlauftemperatur Heizkurve', 33],
    ['WP018 Kesselminimaltemp TK-min', 24],
    ['WP017 Kesselmaximaltemp HZ TV-max', 55],
    ['WP011 Hysterese Heizbetrieb', 2]
  ];
  curveSamples.forEach(([name, value], index) => samples.push({
    id: `demo-curve-${index}`, name, value, unit: '°C', at: new Date(base).toISOString()
  }));
  const { parameters } = groupCurveSamples(samples, base, base);
  for (let index = 0; index <= count; index += 1) {
    const at = new Date(Math.min(end, base + index * stepMs)).toISOString();
    const date = new Date(at);
    const seasonal = Math.cos((date.getUTCMonth() - 0.5) / 12 * Math.PI * 2);
    const hour = date.getUTCHours() + date.getUTCMinutes() / 60;
    const outdoorC = 6 + seasonal * 5 + Math.sin(index / 7) * 2;
    const solar = Math.max(0, Math.sin((hour - 6) / 12 * Math.PI)) * Math.max(30, 250 + 120 * seasonal);
    const cloudFactor = 0.75 + 0.25 * Math.sin(index / 5);
    weather.push({
      at,
      temperature: Number(outdoorC.toFixed(1)),
      shortwaveRadiation: Number((solar * cloudFactor).toFixed(1)),
      sunshineDuration: solar > 80 ? 2400 : 0,
      windSpeed: Number((2 + Math.abs(Math.sin(index)) * 4).toFixed(1))
    });
    samples.push(
      { id: 'demo-outdoor', name: 'Außentemperatur', value: outdoorC, unit: '°C', at },
      { id: 'demo-flow', name: 'Vorlauftemperatur', value: Number((curveFlowAt(outdoorC, parameters) - (solar > 150 ? 1.5 : 0.3)).toFixed(1)), unit: '°C', at },
      { id: 'demo-frequency', name: 'Verdichterfrequenz', value: 30 + index % 20, unit: 'Hz', at }
    );
  }
  return { samples, weather };
}
