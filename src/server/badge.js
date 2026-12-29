import { metricHighlights, uniqueHighlights } from './highlight-rules.js';

const MAX_SAMPLE_AGE_MS = 5.5 * 60000;
const decimal = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 });
const rounded = (value) => Number.isFinite(value) ? Math.round(value * 10) / 10 : null;

export function buildBadge({ mode, summary, operatingMode, faultCode, latestSampleAt, collector, now = Date.now() }) {
  const live = mode === 'live';
  const age = latestSampleAt ? now - Date.parse(latestSampleAt) : null;
  const gap = live && age > MAX_SAMPLE_AGE_MS;
  const failed = live && collector.status === 'error';

  const critical = [];
  if (faultCode > 0) critical.push(`Störcode ${faultCode}`);
  if (operatingMode?.isLowFlow) critical.push('Durchfluss zu gering');
  const metrics = uniqueHighlights(metricHighlights(summary, ['bad'])
    .filter((entry) => !(operatingMode?.isLowFlow && entry.name === 'flowRate')));
  const alerts = [...critical, ...metrics.map((entry) => `${entry.label}: ${entry.text}`)];

  const powerKw = rounded(summary.liveMetrics?.electricalPowerKw?.value);
  const jaz = rounded(summary.jaz);
  const badge = {
    state: 'ok',
    mode,
    headline: 'Wärmepumpe OK',
    detail: [
      operatingMode?.label,
      powerKw === null ? null : `${decimal.format(powerKw)} kW`,
      jaz === null ? null : `JAZ ${decimal.format(jaz)}`
    ].filter(Boolean).join(' · '),
    operatingMode: operatingMode?.label ?? null,
    latestSampleAt: latestSampleAt ?? null,
    powerKw,
    jaz,
    collectorStatus: collector.status,
    collectorMessage: failed ? collector.message ?? null : null,
    ongoingGapMinutes: gap ? Math.floor(age / 60000) : 0,
    badAlertCount: alerts.length,
    topAlert: alerts[0] ?? null
  };

  if (failed || gap || !latestSampleAt) {
    badge.state = 'collector_issue';
    badge.headline = 'Datensammlung gestört';
    badge.detail = gap ? `Keine neuen Daten seit ${badge.ongoingGapMinutes} Min.`
      : badge.collectorMessage ?? (latestSampleAt ? 'Letzter Abruf fehlgeschlagen.' : 'Noch keine Messdaten vorhanden.');
  } else if (alerts.length) {
    badge.state = 'alert';
    badge.headline = critical.length ? 'Anlagenstörung' : 'Wärmepumpe auffällig';
    badge.detail = alerts.length > 1 ? `${alerts[0]} (+${alerts.length - 1} weitere)` : alerts[0];
  }
  return badge;
}
