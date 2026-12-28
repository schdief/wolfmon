import fs from 'node:fs';
import { writePrivateJson } from './live-secrets.js';

export function sensorSecrets(file) {
  let state = {};
  if (fs.existsSync(file)) {
    fs.chmodSync(file, 0o600);
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  return {
    get: (source) => state[source] ?? {},
    save(source, settings) {
      const next = { ...state, [source]: settings };
      writePrivateJson(file, next);
      state = next;
    }
  };
}
