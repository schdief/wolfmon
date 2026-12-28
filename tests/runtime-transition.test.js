import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { allSamples, getSetting, latestParameters, openDatabase, setSetting } from '../src/server/database.js';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wolfmon-runtime-'));
const databasePath = path.join(folder, 'live.sqlite');
const demoDatabasePath = path.join(folder, 'demo.sqlite');
const liveCredentialsPath = path.join(folder, 'credentials.json');
const environmentKeys = [
  'WOLF_DEMO', 'WOLF_USERNAME', 'WOLF_PASSWORD', 'WOLF_EXPERT_PIN',
  'WOLF_SYSTEM_ID', 'HOST', 'PORT', 'DATABASE_PATH', 'DEMO_DATABASE_PATH',
  'LIVE_CREDENTIALS_PATH', 'HTTPS_CERT_FILE', 'HTTPS_KEY_FILE'
];
const previousEnvironment = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]));
Object.assign(process.env, {
  WOLF_DEMO: '1',
  WOLF_USERNAME: '',
  WOLF_PASSWORD: '',
  WOLF_EXPERT_PIN: '1111',
  WOLF_SYSTEM_ID: '',
  HOST: '127.0.0.1',
  PORT: '0',
  DATABASE_PATH: databasePath,
  DEMO_DATABASE_PATH: demoDatabasePath,
  LIVE_CREDENTIALS_PATH: liveCredentialsPath,
  HTTPS_CERT_FILE: '',
  HTTPS_KEY_FILE: ''
});

const { closeRuntime, replaceRuntime } = await import('../src/server/index.js');

test('switches from demo to live SQLite and persists mocked parameters and samples', async (t) => {
  t.after(async () => {
    await closeRuntime();
    for (const key of environmentKeys) {
      if (previousEnvironment[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnvironment[key];
    }
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const credentials = {
    username: 'owner@example.test',
    password: 'test-only-password',
    expertPin: '1111',
    expertEnabled: true,
    systemId: 12345
  };
  const sampledAt = '2026-12-28T12:00:00.000Z';
  const result = {
    sampledAt,
    system: { Id: 12345, Name: 'Mock Wärmepumpe' },
    diagnostics: { systemCount: 1, parameterCount: 2, valueCount: 2, bundleCount: 1 },
    parameters: [
      { id: '17', parameterId: '117', name: 'Vorlauftemperatur', unit: '°C', device: 'Heizgerät' },
      { id: '18', parameterId: '118', name: 'Verdichterstarts', unit: 'Starts', device: 'Heizgerät' }
    ],
    values: [
      { id: '17', value: 31.5, state: 'ok' },
      { id: '18', value: 42, state: 'ok' }
    ]
  };

  const demoDb = openDatabase(demoDatabasePath);
  setSetting(demoDb, 'weatherLocation', JSON.stringify({
    label: 'Mock test location', latitude: 1, longitude: 2
  }));
  demoDb.close();
  await replaceRuntime('live', credentials, result, { collect: async () => result });
  assert.ok(fs.existsSync(demoDatabasePath));
  assert.ok(fs.existsSync(databasePath));
  assert.ok(fs.existsSync(liveCredentialsPath));
  assert.equal(fs.statSync(liveCredentialsPath).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(liveCredentialsPath, 'utf8')), credentials);

  const liveDb = openDatabase(databasePath);
  try {
    const parameters = latestParameters(liveDb);
    assert.equal(parameters.length, 2);
    assert.equal(parameters.find((item) => item.name === 'Verdichterstarts').value, 42);
    const samples = allSamples(liveDb, sampledAt, sampledAt);
    assert.equal(samples.length, 2);
    assert.ok(samples.every((item) => item.sampled_at === sampledAt));
    assert.deepEqual(JSON.parse(getSetting(liveDb, 'weatherLocation', 'null')), {
      label: 'Mock test location', latitude: 1, longitude: 2
    });
  } finally {
    liveDb.close();
  }
});
