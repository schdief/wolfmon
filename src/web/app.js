import { renderRooms, sensorSettings } from './rooms.js';
import { collectHighlights } from './highlights.js';

const $ = (selector) => document.querySelector(selector);
const state = { status: null, summary: null, curve: null, parameters: [], from: '', to: '', price: 35, liveConfigLoaded: false, profileLoaded: false, buildingProfile: null };
const nf = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 });
const money = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
const dateFormatter = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit' });

function dateInputValue(date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

function renderProfileForm(profile) {
  $('#profile-name').value = profile.name;
  document.querySelectorAll('[data-profile-key]').forEach((input) => {
    input.value = profile[input.dataset.profileKey];
  });
}

function readProfileForm() {
  const profile = { name: $('#profile-name').value };
  document.querySelectorAll('[data-profile-key]').forEach((input) => {
    profile[input.dataset.profileKey] = Number(input.value);
  });
  return profile;
}

function setRange(kind, load = true) {
  const end = new Date();
  let start = new Date(end);
  if (kind === 'today') start.setHours(0, 0, 0, 0);
  else if (kind === '7') start.setDate(start.getDate() - 6);
  else if (kind === '30') start.setDate(start.getDate() - 29);
  else if (kind === 'month') start = new Date(end.getFullYear(), end.getMonth(), 1);
  else if (kind === 'year') start = new Date(end.getFullYear(), 0, 1);
  else if (kind === 'all') start = new Date('2000-01-01T00:00:00');
  state.from = dateInputValue(start);
  state.to = dateInputValue(end);
  $('#date-from').value = state.from;
  $('#date-to').value = state.to;
  document.querySelectorAll('#range-quick button').forEach((button) => {
    button.classList.toggle('active', button.dataset.range === kind);
  });
  if (load) loadSummary();
}

function selectTab(tab) {
  const buttons = [...document.querySelectorAll('[role="tab"][data-tab]')];
  if (!buttons.some((button) => button.dataset.tab === tab)) tab = 'overview';
  for (const button of buttons) {
    const active = button.dataset.tab === tab;
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
    document.getElementById(button.getAttribute('aria-controls')).hidden = !active;
  }
  try { sessionStorage.setItem('wolfmon-tab', tab); } catch { /* Storage is optional. */ }
}

function renderHighlights() {
  if (!state.summary || !state.curve) return;
  const unique = collectHighlights(state.summary, state.curve, state.status);
  const nodes = unique.map((entry) => {
    const node = document.createElement('div');
    node.className = `curve-hint ${entry.level}`;
    const title = document.createElement('strong');
    title.textContent = `${entry.label}:`;
    node.append(title, document.createTextNode(` ${entry.text}`));
    return node;
  });
  if (!nodes.length) {
    const node = document.createElement('span');
    const allMetrics = [...Object.values(state.summary.metrics ?? {}), ...Object.values(state.summary.liveMetrics ?? {})];
    const hasGood = allMetrics.some((metric) => metric?.trafficLight?.level === 'good');
    node.className = `traffic-light ${hasGood ? 'good' : 'neutral'}`;
    node.textContent = hasGood ? 'Aktuell keine Auffälligkeiten' : 'Noch keine Bewertung verfügbar';
    nodes.push(node);
  }
  $('#highlights').replaceChildren(...nodes);
}

async function api(url, options) {
  const response = await fetch(url, options);
  const data = response.headers.get('content-type')?.includes('json') ? await response.json() : await response.text();
  if (!response.ok) throw new Error(data?.error ?? `HTTP ${response.status}`);
  return data;
}

function paramsQuery() {
  return `from=${encodeURIComponent(state.from)}&to=${encodeURIComponent(state.to)}`;
}

function gapDuration(minutes) {
  const rounded = Math.round(minutes);
  if (!rounded) return 'unter 1 Min.';
  const hours = Math.floor(rounded / 60);
  const rest = rounded % 60;
  return [hours && `${hours} Std.`, rest && `${rest} Min.`].filter(Boolean).join(' ');
}

function renderDataGaps({ count, totalMissingMinutes, gaps }) {
  $('#gap-warning').hidden = !count;
  if (!count) return;
  $('#gap-count').textContent = `${count} ${count === 1 ? 'Datenlücke' : 'Datenlücken'} im gewählten Zeitraum`;
  $('#gap-duration').textContent = `Insgesamt ${gapDuration(totalMissingMinutes)} ohne Daten`;
  const clock = new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' });
  const entries = [...gaps].reverse().map((gap) => {
    const start = new Date(gap.from);
    const end = new Date(gap.to);
    const when = `${dateFormatter.format(start)}, ${clock.format(start)}`;
    const nextDay = start.toDateString() !== end.toDateString() ? `${dateFormatter.format(end)}, ` : '';
    const item = document.createElement('li');
    item.textContent = gap.ongoing
      ? `seit ${when} Uhr (${gapDuration(gap.durationMinutes)}, läuft)`
      : `${when}–${nextDay}${clock.format(end)} Uhr (${gapDuration(gap.durationMinutes)})`;
    return item;
  });
  $('#gap-recent').replaceChildren(...entries.slice(0, 3));
  $('#gap-history').hidden = count <= 3;
  $('#gap-history ul').replaceChildren(...entries.slice(3));
}

function renderChart(container, points, kind) {
  const hasGaps = points.some((point) => point.hasGap);
  if (!points.length || (kind === 'jaz' && !hasGaps && !points.some((point) => point.jaz != null))) {
    container.innerHTML = '<p class="empty-state">Für diesen Zeitraum liegen noch keine Messwerte vor.</p>';
    return;
  }
  const width = 720;
  const height = 228;
  const hasSecondary = kind !== 'jaz';
  const hourly = state.summary?.interval === 'hour';
  const runtimeUnit = hourly ? 'Min.' : 'Std.';
  const runtimeFormat = new Intl.NumberFormat('de-DE', { maximumFractionDigits: hourly ? 1 : 2 });
  const runtimeValue = (point) => hourly ? point.compressorRunMinutes : point.compressorRunHours;
  const lineValue = (point) => kind === 'energy' ? point.cost : kind === 'starts' ? point.startsPerDay
    : kind === 'runtime' ? point.averageRunTimeMinutes : point.jaz;
  const pointFormatter = hourly
    ? new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' })
    : dateFormatter;
  const tooltipFormatter = hourly
    ? new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
    : dateFormatter;
  const tooltip = (point) => {
    const date = tooltipFormatter.format(new Date(point.at));
    if (kind === 'energy') return `${date}: ${nf.format(point.consumptionKwh)} kWh · ${money.format(point.cost)}`;
    if (kind === 'starts') return `${date}: ${nf.format(point.compressorStarts)} Starts · ${nf.format(point.startsPerDay)} Starts/Tag`;
    if (kind === 'runtime') return `${date}: ${runtimeFormat.format(runtimeValue(point))} ${runtimeUnit} Laufzeit · ${point.averageRunTimeMinutes == null ? 'kein Start im Intervall' : `Ø ${nf.format(point.averageRunTimeMinutes)} Min./Start`}`;
    return `${date}: JAZ ${nf.format(point.jaz)} · ${nf.format(point.heatKwh)} kWh Wärme`;
  };
  const pad = kind === 'runtime' ? { top: 18, right: 95, bottom: 32, left: 65 }
    : { top: 18, right: hasSecondary ? 60 : 28, bottom: 32, left: 43 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const primary = kind === 'energy' ? points.map((point) => point.consumptionKwh)
    : kind === 'starts' ? points.map((point) => point.compressorStarts)
      : kind === 'runtime' ? points.map(runtimeValue)
      : points.map((point) => point.jaz).filter(Number.isFinite);
  const secondary = kind === 'energy' ? points.map((point) => point.cost)
    : kind === 'starts' ? points.map((point) => point.startsPerDay)
      : kind === 'runtime' ? points.map(lineValue).filter(Number.isFinite) : [];
  const maxPrimaryValue = Math.max(...primary, 0);
  const maxPrimary = Math.max(maxPrimaryValue, 1) * 1.15;
  const maxSecondary = Math.max(...secondary, 1) * 1.15;
  const step = plotW / points.length;
  const x = (index) => pad.left + (index + 0.5) * step;
  const bands = points.map((point, i) => point.hasGap
    ? `<g class="gap-band" transform="translate(${pad.left + i * step} ${pad.top})"><title>Datenlücke: ${gapDuration(point.missingMinutes)}</title><rect width="${step}" height="${plotH}"/><rect width="${step}" height="5"/></g>`
    : '').join('');
  const y = (value, max) => pad.top + plotH - ((value ?? 0) / max) * plotH;
  const bars = hasSecondary ? points.map((point, i) => {
    const barW = Math.min(24, Math.max(5, plotW / points.length * 0.62));
    const value = kind === 'energy' ? point.consumptionKwh : kind === 'starts' ? point.compressorStarts : runtimeValue(point);
    const label = tooltip(point);
    const accessible = kind === 'runtime' ? '' : `tabindex="0" role="img" aria-label="${label}"`;
    return `<rect class="chart-bar" x="${x(i) - barW / 2}" y="${y(value, maxPrimary)}" width="${barW}" height="${Math.max(0, pad.top + plotH - y(value, maxPrimary))}" rx="3" ${accessible}><title>${label}</title></rect>`;
  }).join('') : '';
  const coords = points.map((point, i) => {
    const value = lineValue(point);
    const move = !i || lineValue(points[i - 1]) == null;
    return value == null ? null : `${move ? 'M' : 'L'} ${x(i).toFixed(1)} ${y(value, hasSecondary ? maxSecondary : maxPrimary).toFixed(1)}`;
  }).filter(Boolean).join(' ');
  const color = kind === 'energy' ? 'cost-line' : kind === 'starts' || kind === 'runtime' ? 'starts-line' : 'jaz-line';
  const line = coords ? `<path class="${color}" d="${coords}" />` : '';
  const dots = points.map((point, i) => {
    const value = lineValue(point);
    if (value == null) return '';
    const label = tooltip(point);
    const accessible = kind === 'runtime' ? '' : `tabindex="0" role="img" aria-label="${label}"`;
    return `<circle class="${color}-dot" cx="${x(i)}" cy="${y(value, hasSecondary ? maxSecondary : maxPrimary)}" r="5" ${accessible}><title>${label}</title></circle>`;
  }).join('');
  const hitAreas = kind === 'runtime' ? points.map((point, i) => {
    const label = tooltip(point);
    return `<rect class="chart-hit" x="${pad.left + i * step}" y="${pad.top}" width="${step}" height="${plotH}" tabindex="0" role="img" aria-label="${label}"><title>${label}</title></rect>`;
  }).join('') : '';
  const guides = [0, 0.5, 1].map((factor) => {
    const gy = pad.top + plotH * factor;
    const rightLabel = hasSecondary
      ? `<text class="axis-label" x="${width - pad.right + 8}" y="${gy + 4}">${kind === 'energy' ? money.format(maxSecondary * (1 - factor)) : `${nf.format(maxSecondary * (1 - factor))}${kind === 'runtime' ? ' Min.' : '/Tag'}`}</text>`
      : '';
    return `<line class="chart-grid-line" x1="${pad.left}" x2="${width - pad.right}" y1="${gy}" y2="${gy}" /><text class="axis-label" x="${pad.left - 8}" y="${gy + 4}" text-anchor="end">${kind === 'runtime' ? runtimeFormat.format(maxPrimary * (1 - factor)) : nf.format(maxPrimary * (1 - factor))}</text>${rightLabel}`;
  }).join('');
  const labelIndexes = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])];
  const labels = labelIndexes.map((index) => `<text class="axis-label" x="${x(index)}" y="${height - 8}" text-anchor="middle">${pointFormatter.format(new Date(points[index].at))}</text>`).join('');
  const title = kind === 'energy' ? 'Stromverbrauch und Stromkosten' : kind === 'starts' ? 'Verdichterstarts und Starts pro Tag' : kind === 'runtime' ? 'Verdichterlaufzeit und durchschnittliche Laufzeit pro Start' : 'Jahresarbeitszahl';
  const caption = kind === 'energy' ? `${nf.format(maxPrimary / 1.15)} kWh Verbrauch` : kind === 'starts' ? `${nf.format(maxPrimary / 1.15)} Starts im Intervall` : kind === 'runtime' ? `${runtimeFormat.format(maxPrimaryValue)} ${runtimeUnit} maximale Laufzeit im Intervall` : `JAZ ${nf.format(maxPrimary / 1.15)}`;
  const legend = hasGaps ? '<span class="gap-key">Datenlücke</span>' : '';
  container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${title}">${bands}${guides}${bars}${line}${dots}${hitAreas}${labels}</svg>${legend}<div class="chart-touch" aria-live="polite">${primary.length ? caption : 'Keine JAZ berechenbar'}</div>`;
  container.querySelectorAll(kind === 'runtime' ? '.chart-hit' : 'circle, rect.chart-bar').forEach((dot) => {
    const title = dot.querySelector('title')?.textContent ?? '';
    const output = container.querySelector('.chart-touch');
    dot.addEventListener('pointerenter', () => { output.textContent = title; });
    dot.addEventListener('focus', () => { output.textContent = title; });
    dot.addEventListener('click', () => { output.textContent = title; });
  });
}

function renderMetricStatus(id, metric) {
  const light = $(`#${id}-light`);
  const trend = $(`#${id}-trend`);
  const reason = $(`#${id}-reason`);
  if (!metric) return;
  light.className = `traffic-light ${metric.trafficLight?.level ?? 'neutral'}`;
  light.textContent = metric.trafficLight?.label ?? 'Neutral';
  light.title = metric.trafficLight?.reason ?? '';
  if (reason) reason.textContent = metric.trafficLight?.reason ?? '';
  trend.textContent = metric.trend?.label ?? 'Kein Vorzeitraum';
  trend.hidden = metric.trend?.delta == null;
}

function renderSummary(data) {
  $('#defrost-count').textContent = data.operatingMode || data.defrostCount
    ? `Abtauvorgänge im Zeitraum: ${data.defrostCount}` : '';
  state.summary = data;
  renderDataGaps(data.dataGaps);
  $('#consumption-kpi').textContent = `${nf.format(data.consumptionKwh)} kWh`;
  $('#consumption-method').textContent = `${data.consumptionMethod} · für den gewählten Zeitraum`;
  $('#cost-kpi').textContent = money.format(data.electricityCost);
  $('#jaz-kpi').textContent = data.jaz == null ? '–' : nf.format(data.jaz);
  $('#heat-kpi').textContent = `Wärmemenge ${nf.format(data.heatEnergyKwh)} kWh`;
  $('#heat-value-kpi').textContent = `${nf.format(data.heatEnergyKwh)} kWh`;
  $('#heat-method').textContent = data.heatMethod;
  const heatBenchmark = data.metrics?.heatEnergyKwh?.benchmark;
  const heatHeatingBenchmark = data.metrics?.heatHeatingKwh?.benchmark;
  const heatHotWaterBenchmark = data.metrics?.heatHotWaterKwh?.benchmark;
  const electricityBenchmark = data.metrics?.consumptionKwh?.benchmark;
  const insufficientCoverage = data.measurementCoverage?.sufficient === false;
  $('#consumption-target').textContent = insufficientCoverage
    ? 'Noch zu wenig Messzeit im gewählten Zeitraum'
    : electricityBenchmark?.percentOfTarget == null
    ? 'Kein KfW-55-Stromsoll für diesen Zeitraum'
    : `${nf.format(electricityBenchmark.percentOfTarget)} % vom KfW-55-Soll · ${nf.format(electricityBenchmark.actualKwh)} / ${nf.format(electricityBenchmark.targetKwh)} kWh`;
  $('#heat-target').textContent = insufficientCoverage
    ? 'Noch zu wenig Messzeit im gewählten Zeitraum'
    : heatBenchmark?.percentOfTarget == null
    ? 'Kein KfW-55-Wärmesoll für diesen Zeitraum'
    : `${nf.format(heatBenchmark.percentOfTarget)} % vom KfW-55-Soll · ${nf.format(heatBenchmark.actualKwh)} / ${nf.format(heatBenchmark.targetKwh)} kWh Wärme`;
  $('#heat-heating-kpi').textContent = data.heatHeatingAvailable
    ? `${nf.format(data.heatHeatingKwh)} kWh` : '–';
  $('#heat-heating-method').textContent = data.heatSplitMethod ?? '';
  $('#heat-heating-target').textContent = data.heatCountersUnchanged && !data.heatHeatingAvailable ? 'Zähler noch nicht aktualisiert' : insufficientCoverage
    ? 'Noch zu wenig Messzeit im gewählten Zeitraum'
    : heatHeatingBenchmark?.percentOfTarget == null
      ? 'Kein Wärmemengenzähler für Heizen verfügbar'
      : `${nf.format(heatHeatingBenchmark.percentOfTarget)} % vom KfW-55-Soll · ${nf.format(heatHeatingBenchmark.actualKwh)} / ${nf.format(heatHeatingBenchmark.targetKwh)} kWh`;
  $('#heat-hot-water-kpi').textContent = data.heatHotWaterAvailable
    ? `${nf.format(data.heatHotWaterKwh)} kWh` : '–';
  $('#heat-hot-water-method').textContent = data.heatSplitMethod ?? '';
  $('#heat-hot-water-target').textContent = data.heatCountersUnchanged && !data.heatHotWaterAvailable ? 'Zähler noch nicht aktualisiert' : insufficientCoverage
    ? 'Noch zu wenig Messzeit im gewählten Zeitraum'
    : heatHotWaterBenchmark?.percentOfTarget == null
      ? 'Kein Wärmemengenzähler für Warmwasser verfügbar'
      : `${nf.format(heatHotWaterBenchmark.percentOfTarget)} % vom KfW-55-Soll · ${nf.format(heatHotWaterBenchmark.actualKwh)} / ${nf.format(heatHotWaterBenchmark.targetKwh)} kWh`;
  const kfw = data.kfw55;
  if (kfw) {
    $('#kfw-profile-name').textContent = data.buildingProfile?.name ?? 'Gebäudeprofil';
    const heatPart = (actual, percent, target) => `${nf.format(target)} kWh Soll (Ist ${actual == null ? '–' : nf.format(actual)}${percent == null ? '' : ` · ${nf.format(percent)} %`})`;
    $('#kfw-period-targets').textContent = `Soll Zeitraum: Heizen ${heatPart(kfw.actualHeatHeatingKwh, kfw.heatHeatingPercentOfTarget, kfw.seasonalTargets.heatHeatingKwh)} · Warmwasser ${heatPart(kfw.actualHeatHotWaterKwh, kfw.heatHotWaterPercentOfTarget, kfw.seasonalTargets.hotWaterKwh)} · Gesamt ${nf.format(kfw.seasonalTargets.heatTotalKwh)} kWh Wärme · ${nf.format(kfw.seasonalTargets.electricityWpKwh)} kWh WP-Strom`;
    $('#kfw-annualized').textContent = kfw.annualizedWpKwhPerM2 == null
      ? 'Jahreshochrechnung nicht verfügbar.'
      : `Hochrechnung ${nf.format(kfw.annualizedWpKwhPerM2)} kWh/(m²·a) WP-Strom · Nachweis ${nf.format(kfw.referenceWpKwhPerM2)} WP / ${nf.format(kfw.referenceTotalEnergyKwhPerM2)} gesamt inkl. Hilfsenergie.`;
  }
  $('#starts-kpi').textContent = `${nf.format(data.compressorStarts)}`;
  $('#starts-method').textContent = `${data.compressorStartsMethod} · ${nf.format(data.startsPerDay)} Starts/Tag`;
  $('#runtime-kpi').textContent = data.averageRunTimeMinutes == null ? '–' : `${nf.format(data.averageRunTimeMinutes)} min`;
  $('#runtime-method').textContent = data.compressorRunTimeMethod;
  renderMetricStatus('consumption', data.metrics?.consumptionKwh);
  renderMetricStatus('cost', data.metrics?.electricityCost);
  renderMetricStatus('jaz', data.metrics?.jaz);
  renderMetricStatus('heat', data.metrics?.heatEnergyKwh);
  renderMetricStatus('heat-heating', data.metrics?.heatHeatingKwh);
  renderMetricStatus('heat-hot-water', data.metrics?.heatHotWaterKwh);
  renderMetricStatus('starts', data.metrics?.startsPerDay);
  renderMetricStatus('runtime', data.metrics?.averageRunTimeMinutes);
  const live = data.liveMetrics ?? {};
  const renderLive = (id, metric) => {
    $(`#${id}-value`).textContent = metric?.value == null ? '–' : formatValue(metric.value, metric.unit);
    renderMetricStatus(id, metric);
  };
  renderLive('supply', live.supplyTemperature);
  renderLive('flow-rate', live.flowRate);
  renderLive('water-pressure', live.waterPressure);
  renderLive('spread', live.spread);
  renderLive('heater', live.heaterPowerKw);
  renderLive('frequency', live.compressorFrequencyHz);
  const powerMetric = live.electricalPowerKw;
  if (powerMetric) {
    $('#live-power-light').className = `traffic-light ${powerMetric.trafficLight?.level ?? 'neutral'}`;
    $('#live-power-light').textContent = powerMetric.trafficLight?.label ?? 'Neutral';
    $('#live-power-light').title = powerMetric.trafficLight?.reason ?? '';
    $('#live-power-reason').textContent = powerMetric.trafficLight?.reason ?? '';
    $('#live-power-trend').textContent = powerMetric.trend?.label ?? 'Kein Vorzeitraum';
    $('#live-power-trend').hidden = powerMetric.trend?.delta == null;
  }
  renderChart($('#energy-chart'), data.series, 'energy');
  renderChart($('#jaz-chart'), data.series, 'jaz');
  renderChart($('#starts-chart'), data.series, 'starts');
  $('#runtime-chart-unit').textContent = data.interval === 'hour' ? 'Min.' : 'Std.';
  $('#runtime-chart-method').textContent = `Quelle: ${data.compressorRunTimeSeriesMethod} · Starts aus Zählerständen werden anteilig verteilt; Ø ist ein Intervallwert.`;
  renderChart($('#runtime-chart'), data.series, 'runtime');
}

function renderHeatingCurve(data) {
  $('#heating-curve-source').textContent = data.weather?.location
    ? `${data.weather.source} · ${data.weather.location}` : data.weather?.source ?? 'Heizkurve';
  const width = 720;
  const height = 260;
  const pad = { left: 48, right: 20, top: 16, bottom: 34 };
  const plotWidth = width - pad.left - pad.right;
  const plotHeight = height - pad.top - pad.bottom;
  const curve = data.theoreticalCurve ?? [];
  const actual = data.actualCurve ?? [];
  const flows = [data.designFlowC, ...curve.map((p) => p.flowC), ...actual.map((p) => p.supplyC)].filter(Number.isFinite);
  const low = 5 * Math.floor(Math.min(20, Math.min(...flows) - 2) / 5);
  const high = 5 * Math.ceil(Math.max(40, Math.max(...flows) + 4) / 5);
  const left = 5 * Math.floor(Math.min(-15, actual[0]?.outdoorC ?? -15) / 5);
  const right = 5 * Math.ceil(Math.max(20, actual.at(-1)?.outdoorC ?? 20) / 5);
  const ticks = (a, b) => Array.from({ length: (b - a) / 5 + 1 }, (_, i) => a + i * 5);
  const x = (value) => pad.left + (value - left) / (right - left) * plotWidth;
  const y = (value) => pad.top + (high - value) / (high - low) * plotHeight;
  const grid = ticks(low, high).map((temp) => `<line class="curve-grid" x1="${pad.left}" x2="${width - pad.right}" y1="${y(temp)}" y2="${y(temp)}"/><text class="curve-label" x="${pad.left - 8}" y="${y(temp) + 4}" text-anchor="end">${temp}°</text>`).join('');
  const xLabels = ticks(left, right).map((temp) => `<text class="curve-label" x="${x(temp)}" y="${height - 10}" text-anchor="middle">${temp}°</text>`).join('');
  const curvePath = curve.length
    ? `<path class="curve-theory" d="${curve.map((point, index) => `${index ? 'L' : 'M'} ${x(point.outdoorC).toFixed(1)} ${y(point.flowC).toFixed(1)}`).join(' ')}"/>`
    : '';
  const design = Number.isFinite(data.designFlowC)
    ? `<line class="curve-design" x1="${pad.left}" x2="${width - pad.right}" y1="${y(data.designFlowC)}" y2="${y(data.designFlowC)}"><title>KfW-55 FBH-Auslegung ${nf.format(data.designFlowC)} °C</title></line>` : '';
  const actualPath = actual.length > 1
    ? `<polyline class="curve-actual" points="${actual.map((p) => `${x(p.outdoorC)},${y(p.supplyC)}`).join(' ')}"/>` : '';
  const points = actual.map((point) => {
    const title = `Ø Vorlauf ${nf.format(point.supplyC)} °C · Außentemp. ${nf.format(point.outdoorC)} °C · ${point.count} ${point.count === 1 ? 'Messpunkt' : 'Messpunkte'} · ${nf.format(point.minSupplyC)}–${nf.format(point.maxSupplyC)} °C${point.solar ? ' · Sonne' : ''}`;
    return `<circle class="curve-measured${point.solar ? ' sunny' : ''}" cx="${x(point.outdoorC)}" cy="${y(point.supplyC)}" r="6" tabindex="0"><title>${title}</title></circle>`;
  }).join('');
  const chart = $('#heating-curve-chart');
  chart.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Wolf-Heizkurve und mittlere Ist-Kurve je Grad Außentemperatur">${grid}<line class="curve-axis" x1="${pad.left}" x2="${width - pad.right}" y1="${height - pad.bottom}" y2="${height - pad.bottom}"/>${design}${curvePath}${actualPath}${points}${xLabels}</svg><div class="curve-legend"><span><i></i>Wolf-Sollkurve</span><span><i class="design-key"></i>FBH-Auslegung</span><span><i class="point-key"></i>Gemessene Ist-Kurve</span><span><i class="sun-key"></i>Messpunkt bei Sonne</span></div><div class="chart-touch" aria-live="polite"></div>`;
  for (const dot of chart.querySelectorAll('.curve-measured')) {
    const show = () => { chart.querySelector('.chart-touch').textContent = dot.querySelector('title').textContent; };
    dot.onpointerdown = dot.onfocus = show;
  }
  const parameterLabels = [
    ['startOutdoorC', 'Startpunkt'],
    ['normOutdoorC', 'Normaußen'],
    ['normFlowC', 'Vorlauf Kurve'],
    ['minFlowC', 'TK-min'],
    ['maxFlowC', 'TV-max'],
    ['hysteresisK', 'WP011 Heizen'],
    ['hotWaterHysteresisK', 'WP020 Warmwasser']
  ];
  $('#heating-curve-parameters').replaceChildren(...parameterLabels.map(([key, label]) => {
    const item = data.parameters?.[key];
    const chip = document.createElement('span');
    chip.className = 'curve-chip';
    const strong = document.createElement('strong');
    strong.textContent = label;
    chip.append(strong, item ? `${nf.format(item.value)} ${key.endsWith('K') ? 'K' : item.unit || '°C'}` : '–');
    return chip;
  }));
  const weather = data.weather ?? {};
  const wolf = weather.wolfOutdoorAverageC;
  const openMeteo = weather.openMeteoOutdoorAverageC;
  const difference = Number.isFinite(weather.deltaC)
    ? ` · Wolf/Open-Meteo-Abweichung ${nf.format(weather.deltaC)} °C` : '';
  const solar = weather.meanShortwaveRadiationWm2 == null
    ? 'Keine Strahlungsdaten für den Zeitraum.'
    : `Solarstrahlung im Mittel ${nf.format(weather.meanShortwaveRadiationWm2)} W/m² · ${nf.format(weather.sunshineHours)} Sonnenstunden`;
  $('#heating-curve-weather').textContent = `Außenmittel Wolf ${wolf == null ? '–' : `${nf.format(wolf)} °C`} · Open-Meteo ${openMeteo == null ? '–' : `${nf.format(openMeteo)} °C`}${difference} · über ${weather.overlapHours ?? 0} gemeinsame Messstunden · ${solar}${weather.error ? ` · Wetterfehler: ${weather.error}` : ''}`;
  const hints = data.recommendations ?? [];
  $('#heating-curve-hints').replaceChildren(...hints.map((hint) => {
    const node = document.createElement('div');
    node.className = `curve-hint ${hint.level ?? 'neutral'}`;
    node.textContent = hint.text;
    return node;
  }));
  if (!hints.length) {
    const empty = document.createElement('div');
    empty.className = 'curve-hint neutral';
    empty.textContent = 'Noch keine Heizkurven-Hinweise verfügbar.';
    $('#heating-curve-hints').replaceChildren(empty);
  }
}

function formatValue(value, unit) {
  if (value == null) return '–';
  const number = typeof value === 'number' ? nf.format(value) : String(value);
  return `${number}${unit ? ` ${unit}` : ''}`;
}

function renderReadings() {
  const query = $('#search-values').value.trim().toLocaleLowerCase('de-DE');
  const visible = state.parameters.filter((parameter) =>
    `${parameter.name} ${parameter.unit ?? ''} ${parameter.tab ?? ''} ${parameter.device ?? ''}`.toLocaleLowerCase('de-DE').includes(query));
  const groups = new Map();
  for (const parameter of visible) {
    const group = parameter.tab || parameter.device || 'Weitere Werte';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(parameter);
  }
  if (!groups.size) {
    $('#readings').innerHTML = '<p class="empty-state">Keine passenden Werte gefunden.</p>';
    return;
  }
  $('#readings').innerHTML = [...groups].map(([title, items]) => `<details class="reading-group" open><summary>${title}<span>${items.length}</span></summary><div class="reading-grid">${items.map((item) => `<article class="reading-item"><span>${item.name}</span><strong>${formatValue(item.value, item.unit)}</strong><small>${item.sampledAt ? new Date(item.sampledAt).toLocaleString('de-DE') : 'Noch kein Messwert'}</small></article>`).join('')}</div></details>`).join('');
}

function renderLivePower() {
  const match = state.parameters.find((item) => /leistungsaufnahme|stromleistung|aufnahmeleistung/i.test(item.name));
  const container = $('#live-power');
  if (!match) {
    container.querySelector('strong').textContent = '–';
    return;
  }
  container.querySelector('strong').textContent = `${formatValue(match.value, match.unit)}`;
  container.querySelector('span > small').textContent = 'Elektrische Momentanleistung';
}

async function loadSummary() {
  api(`/api/rooms?${paramsQuery()}`).then(({ rooms }) => renderRooms(rooms))
    .catch((error) => { $('#rooms').textContent = error.message; });
  try {
    const [summary, heatingCurve] = await Promise.all([
      api(`/api/summary?${paramsQuery()}`),
      api(`/api/heating-curve?${paramsQuery()}`)
    ]);
    renderSummary(summary);
    renderHeatingCurve(heatingCurve);
    state.curve = heatingCurve;
    renderHighlights();
    $('#export-link').href = `/api/export.csv?${paramsQuery()}`;
    $('#system-export').href = `/api/export.csv?${paramsQuery()}`;
    $('#settings-export').href = `/api/export.csv?${paramsQuery()}`;
  } catch (error) { showToast(error.message); }
}

async function loadAll() {
  try {
    const [status, parameters, settings, liveConfig, profileResponse] = await Promise.all([
      api('/api/status'), api('/api/parameters'), api('/api/settings'), api('/api/live/config'), api('/api/building-profile')
    ]);
    state.status = status;
    if (!state.from) {
      const age = status.earliestSampleAt ? Date.now() - Date.parse(status.earliestSampleAt) : 0;
      setRange(age < 2 * 86400000 ? 'today' : age < 14 * 86400000 ? '7' : '30', false);
    }
    const badge = $('#operating-mode');
    const warning = status.faultCode > 0 || status.operatingMode?.isLowFlow;
    badge.textContent = [status.operatingMode?.label, status.faultCode > 0 ? `Störcode ${status.faultCode}` : null]
      .filter(Boolean).join(' · ');
    badge.hidden = !badge.textContent;
    badge.className = `traffic-light ${warning ? 'bad' : 'neutral'}`;
    state.parameters = parameters;
    state.price = settings.electricityPriceCents;
    state.buildingProfile = profileResponse.profile;
    if (!state.profileLoaded) {
      renderProfileForm(profileResponse.profile);
      state.profileLoaded = true;
    }
    if (!state.liveConfigLoaded) {
      $('#connection-mode').value = liveConfig.mode;
      $('#system-id').value = liveConfig.systemId ?? '';
      $('#expert-enabled').checked = liveConfig.expertEnabled;
      $('#wolf-password').value = '';
      $('#expert-pin').value = '';
      $('#expert-pin').placeholder = liveConfig.expertPinConfigured ? '•••• (leer = gespeicherte PIN)' : '1111';
      $('#saved-credential-state').textContent = liveConfig.passwordConfigured
        ? `Zugangsdaten gespeichert: ${liveConfig.usernameMask} · Passwort ${liveConfig.passwordMask}`
        : 'Noch keine gespeicherten Zugangsdaten.';
      state.liveConfigLoaded = true;
    }

    const demo = status.mode === 'demo';
    $('#mode-badge').textContent = demo ? 'Demo' : 'Live';
    $('#mode-badge').className = `mode-badge ${demo ? 'demo' : 'live'}`;
    $('#status-line').textContent = status.latestSampleAt
      ? `Letzter Abruf ${new Date(status.latestSampleAt).toLocaleString('de-DE')} · ${status.collector?.message ?? (demo ? 'Demo-Daten' : 'Collector aktiv')}`
      : status.collector?.message ?? 'Warte auf den ersten Abruf.';
    $('#footer-status').textContent = `Datenbank: ${status.database} · ${demo ? 'Demo-Modus' : 'Live-Modus'}`;
    $('#settings-status').textContent = `${status.collector?.status ?? 'wird gestartet'}${status.collector?.message ? ` · ${status.collector.message}` : ''}`;
    const size = nf.format(status.databaseSizeBytes / 1000000);
    $('#settings-database').textContent = `Datenbank: ${status.database} (${size} MB)${status.changeOnly ? ' · Change-Only aktiv' : ''} · letzter Abruf: ${status.latestSampleAt ? new Date(status.latestSampleAt).toLocaleString('de-DE') : 'noch keiner'}`;
    $('#price-input').value = state.price;
    $('#price-pill').textContent = `${nf.format(state.price)} ct/kWh`;
    $('#wolf-pill').textContent = demo ? 'Demo' : 'Live';
    $('#profile-pill').textContent = `${nf.format(profileResponse.profile.areaM2)} m² · JAZ ${nf.format(profileResponse.profile.targetJazGood)}`;
    const savedWeatherLocation = settings.weatherLocation?.label;
    $('#weather-pill').textContent = savedWeatherLocation ? 'Aktiv' : 'Aus';
    $('#weather-location-state').textContent = savedWeatherLocation
      ? `Gespeicherter Standort: ${savedWeatherLocation}` : 'Kein Wetter-Standort gespeichert.';
    renderReadings();
    renderLivePower();
    $('#export-link').href = `/api/export.csv?${paramsQuery()}`;
    await loadSummary();
  } catch (error) {
    $('#status-line').textContent = `Server nicht erreichbar: ${error.message}`;
    $('#mode-badge').textContent = 'Offline';
    showToast(error.message);
  }
}

let toastTimer;
function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 3200);
}

$('.tabs').addEventListener('click', (event) => {
  const button = event.target.closest('[role="tab"]');
  if (button) selectTab(button.dataset.tab);
});
$('.tabs').addEventListener('keydown', (event) => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const tabs = [...document.querySelectorAll('[role="tab"][data-tab]')];
  const index = tabs.indexOf(document.activeElement);
  if (index < 0) return;
  event.preventDefault();
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
    : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  selectTab(tabs[next].dataset.tab);
  tabs[next].focus();
});
$('#range-quick').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-range]');
  if (button) setRange(button.dataset.range);
});
$('#apply-range').addEventListener('click', () => {
  if (!$('#date-from').value || !$('#date-to').value || $('#date-from').value > $('#date-to').value) {
    showToast('Bitte einen gültigen Zeitraum auswählen.');
    return;
  }
  state.from = $('#date-from').value;
  state.to = $('#date-to').value;
  document.querySelectorAll('#range-quick button').forEach((button) => button.classList.remove('active'));
  loadSummary();
});
$('#search-values').addEventListener('input', renderReadings);
$('#refresh-button').addEventListener('click', async () => {
  $('#refresh-button').classList.add('spinning');
  try {
    if (state.status?.mode !== 'demo') await api('/api/collect', { method: 'POST' });
    await loadAll();
  } catch (error) { showToast(error.message); }
  finally { $('#refresh-button').classList.remove('spinning'); }
});
const loadSensors = sensorSettings(api, loadSummary);
$('#settings-button').addEventListener('click', () => {
  $('#settings-dialog').showModal();
  loadSensors();
});
$('#close-settings').addEventListener('click', () => $('#settings-dialog').close());
$('#cancel-settings').addEventListener('click', () => $('#settings-dialog').close());
$('#settings-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const result = await api('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ electricityPriceCents: Number($('#price-input').value) })
    });
    state.price = result.electricityPriceCents;
    $('#price-pill').textContent = `${nf.format(state.price)} ct/kWh`;
    $('#settings-dialog').close();
    await loadSummary();
    showToast('Strompreis gespeichert.');
  } catch (error) { showToast(error.message); }
});

$('#save-profile').addEventListener('click', async () => {
  try {
    const result = await api('/api/building-profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile: readProfileForm() })
    });
    state.buildingProfile = result.profile;
    $('#profile-pill').textContent = `${nf.format(result.profile.areaM2)} m² · JAZ ${nf.format(result.profile.targetJazGood)}`;
    renderProfileForm(result.profile);
    $('#profile-diagnosis').textContent = 'Gebäudeprofil lokal gespeichert.';
    await loadSummary();
    showToast('Gebäudeprofil gespeichert.');
  } catch (error) {
    $('#profile-diagnosis').textContent = error.message;
    showToast(error.message);
  }
});

$('#reset-profile').addEventListener('click', async () => {
  try {
    const result = await api('/api/building-profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reset: true })
    });
    state.buildingProfile = result.profile;
    renderProfileForm(result.profile);
    $('#profile-diagnosis').textContent = 'KfW-55-Standardwerte wiederhergestellt.';
    await loadSummary();
    showToast('KfW-55-Standard wiederhergestellt.');
  } catch (error) {
    $('#profile-diagnosis').textContent = error.message;
    showToast(error.message);
  }
});

$('#toggle-wolf-password').addEventListener('click', () => {
  const password = $('#wolf-password');
  const button = $('#toggle-wolf-password');
  const reveal = password.type === 'password';
  password.type = reveal ? 'text' : 'password';
  button.textContent = reveal ? 'Verbergen' : 'Anzeigen';
  button.setAttribute('aria-pressed', String(reveal));
  button.setAttribute('aria-label', reveal ? 'Passwort verbergen' : 'Passwort anzeigen');
});

$('#save-weather-location').addEventListener('click', async () => {
  const diagnosis = $('#weather-location-diagnosis');
  const city = $('#weather-city').value.trim();
  const latitude = $('#weather-latitude').value;
  const longitude = $('#weather-longitude').value;
  if (!city && (!latitude || !longitude)) {
    diagnosis.textContent = 'Ort/PLZ oder beide Koordinaten eingeben.';
    return;
  }
  try {
    const payload = city ? { city } : { latitude: Number(latitude), longitude: Number(longitude) };
    const result = await api('/api/weather-location', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    $('#weather-location-state').textContent = `Gespeicherter Standort: ${result.location.label}`;
    $('#weather-pill').textContent = 'Aktiv';
    diagnosis.textContent = 'Standort lokal gespeichert. Wetterdaten werden für den gewählten Zeitraum geladen.';
    await loadSummary();
  } catch (error) {
    diagnosis.textContent = error.message;
  }
});

$('#clear-weather-location').addEventListener('click', async () => {
  const diagnosis = $('#weather-location-diagnosis');
  try {
    await api('/api/weather-location', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clear: true })
    });
    $('#weather-location-state').textContent = 'Kein Wetter-Standort gespeichert.';
    $('#weather-pill').textContent = 'Aus';
    $('#weather-city').value = '';
    $('#weather-latitude').value = '';
    $('#weather-longitude').value = '';
    diagnosis.textContent = 'Standort und Wetterabruf deaktiviert.';
    await loadSummary();
  } catch (error) {
    diagnosis.textContent = error.message;
  }
});

$('#live-test').addEventListener('click', async () => {
  const button = $('#live-test');
  const diagnosis = $('#live-diagnosis');
  button.disabled = true;
  button.textContent = 'Verbindung wird geprüft …';
  diagnosis.className = 'connection-diagnosis visible';
  diagnosis.textContent = 'Wolf Smartset wird kontaktiert. Je nach Anmeldung kann dies einige Sekunden dauern.';
  try {
    const response = await fetch('/api/live/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: $('#connection-mode').value,
        username: $('#wolf-username').value,
        password: $('#wolf-password').value,
        expertPin: $('#expert-pin').value,
        expertEnabled: $('#expert-enabled').checked,
        systemId: $('#system-id').value
      })
    });
    const result = await response.json();
    if (!response.ok) {
      const details = [
        result.phase ? `Phase: ${result.phase}` : '',
        result.expertLogin ? `Fachmann-Login: ${result.expertLogin}${result.expertLoginMessage ? ` · ${result.expertLoginMessage}` : ''}` : '',
        ...(result.bundleErrors ?? []),
        result.rateLimited ? 'Wolf meldet HTTP 429; bitte Backoff abwarten.' : ''
      ].filter(Boolean);
      throw new Error([result.error, ...details].filter(Boolean).join('\n'));
    }
    diagnosis.className = 'connection-diagnosis visible success';
    diagnosis.textContent = result.mode === 'demo' ? result.message
      : `${result.message}\nAnlage: ${result.system} (${result.systemId}) · ${result.systemsFound} gefunden\nParameter: ${result.parametersFound} · Werte: ${result.valuesReceived} · Bundles: ${result.bundlesRead}\nFachmann-Login: ${result.expertLogin === 'success' ? 'bestätigt' : result.expertLogin}`;
    if (result.mode !== 'demo') {
      const details = [
        result.expertLoginMessage ? `Fachmann-Login: ${result.expertLoginMessage}` : '',
        ...(result.bundleErrors ?? []),
        result.localizationError
      ].filter(Boolean);
      if (details.length) diagnosis.textContent += `\n${details.join('\n')}`;
    }
    $('#connection-mode').value = result.mode;
    if (result.usernameMask) {
      $('#saved-credential-state').textContent = `Zugangsdaten gespeichert: ${result.usernameMask} · Passwort ••••••`;
      $('#wolf-password').value = '';
      $('#expert-pin').value = '';
      $('#wolf-password').type = 'password';
      $('#toggle-wolf-password').textContent = 'Anzeigen';
      $('#toggle-wolf-password').setAttribute('aria-pressed', 'false');
      $('#toggle-wolf-password').setAttribute('aria-label', 'Passwort anzeigen');
    }
    await loadAll();
    showToast(result.mode === 'demo' ? 'Demo-Modus aktiviert.' : 'Wolf Smartset Live-Verbindung hergestellt.');
  } catch (error) {
    diagnosis.className = 'connection-diagnosis visible error';
    diagnosis.textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = 'Verbindung testen & Live-Abruf starten';
  }
});

let savedTab = 'overview';
try { savedTab = sessionStorage.getItem('wolfmon-tab') ?? savedTab; } catch { /* Storage is optional. */ }
selectTab(savedTab);
loadAll();
setInterval(loadAll, 60000);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch((error) => console.error('Service Worker:', error));
