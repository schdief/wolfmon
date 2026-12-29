import test from 'node:test';
import assert from 'node:assert/strict';
import { uniqueHighlights } from '../src/web/highlights.js';

test('suppresses duplicate runtime warning while retaining distinct recommendations', () => {
  const runtime = 'Ø Laufzeit < 45 Minuten pro Start.';
  const combined = `> 8 Starts pro Tag; häufiges Takten. ${runtime}`;
  assert.deepEqual(uniqueHighlights([
    { level: 'bad', text: runtime }, { level: 'bad', text: combined },
    { level: 'bad', text: combined }, { level: 'warn', text: 'Heizkreise prüfen.' }
  ]), [{ level: 'bad', text: combined }, { level: 'warn', text: 'Heizkreise prüfen.' }]);
});
