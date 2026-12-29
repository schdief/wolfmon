import { metricHighlights, uniqueHighlights } from '../server/highlight-rules.js';

export { uniqueHighlights };

export function collectHighlights(summary, curve, status) {
  const entries = metricHighlights(summary, ['bad', 'warn'])
    .map(({ label, level, text }) => ({ label, level, text }));
  for (const hint of curve.recommendations ?? []) {
    if (['bad', 'warn'].includes(hint.level)) {
      entries.push({ label: hint.category === 'room' ? 'Raumklima' : 'Heizkurve', level: hint.level, text: hint.text });
    }
  }
  if (status?.faultCode > 0) entries.unshift({ label: 'Störung', level: 'bad', text: `Störcode ${status.faultCode}` });
  return uniqueHighlights(entries);
}
