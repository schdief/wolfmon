import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('HTTP API serves demo telemetry, analytics, settings, and CSV export', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wolfmon-http-'));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, 'src/server/index.js')], {
    cwd: root,
    env: {
      ...process.env,
      WOLF_DEMO: '1',
      WOLF_USERNAME: '',
      WOLF_PASSWORD: '',
      WOLF_SYSTEM_ID: '',
      HOST: '127.0.0.1',
      PORT: String(port),
      DATABASE_PATH: path.join(folder, 'live.sqlite'),
      DEMO_DATABASE_PATH: path.join(folder, 'demo.sqlite'),
      LIVE_CREDENTIALS_PATH: path.join(folder, 'live-secrets.json')
    },
    stdio: 'ignore'
  });
  t.after(async () => {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) { ready = true; break; }
    } catch { /* wait for server startup */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(ready, 'demo server did not become ready');
  const statusResponse = await fetch(`${base}/api/status`);
  assert.match(statusResponse.headers.get('content-type'), /application\/json/);
  const status = await statusResponse.json();
  assert.equal(status.mode, 'demo');
  assert.equal(status.changeOnly, false);
  assert.ok(status.databaseSizeBytes >= fs.statSync(path.join(folder, 'demo.sqlite')).size);
  assert.ok(status.latestSampleAt);
  assert.ok(status.earliestSampleAt);
  assert.ok(Date.parse(status.earliestSampleAt) < Date.parse(status.latestSampleAt));
  const badge = await (await fetch(`${base}/api/badge`)).json();
  assert.deepEqual(Object.keys(badge), ['state', 'mode', 'headline', 'detail', 'operatingMode', 'latestSampleAt',
    'powerKw', 'jaz', 'collectorStatus', 'collectorMessage', 'ongoingGapMinutes', 'badAlertCount', 'topAlert']);
  assert.equal(badge.mode, 'demo');
  assert.equal(badge.collectorStatus, 'demo');
  assert.equal(badge.state, badge.badAlertCount ? 'alert' : 'ok');
  assert.equal(badge.ongoingGapMinutes, 0);
  const values = await (await fetch(`${base}/api/parameters`)).json();
  assert.ok(values.length >= 10);
  assert.ok(values.some((value) => value.name === 'Außentemperatur'));
  assert.ok(values.some((value) => value.name === 'Verdichterstarts' && value.value > 0));
  assert.ok(values.some((value) => value.name === 'Betriebsstunden Verdichter' && value.value > 0));

  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const from = yesterday.toISOString().slice(0, 10);
  const to = today.toISOString().slice(0, 10);
  const { rooms } = await (await fetch(`${base}/api/rooms?from=${from}&to=${to}`)).json();
  assert.equal(rooms.length, 4);
  assert.ok(rooms.some((room) => room.source === 'shelly' && room.batteryPct > 0));
  assert.ok(rooms.some((room) => room.source === 'tado' && room.averages.heatingDemandPct > 0));
  const sensors = await (await fetch(`${base}/api/sensors/config`)).json();
  assert.equal(sensors.enabled, false);
  assert.equal(sensors.tado.interval, 20);
  assert.equal((await fetch(`${base}/api/sensors/shelly/push?temp=21&id=test`)).status, 403);
  const summary = await (await fetch(`${base}/api/summary?from=${from}&to=${to}`)).json();
  assert.ok(summary.heatEnergyKwh > 0);
  assert.ok(summary.heatHeatingAvailable);
  assert.ok(summary.heatHotWaterAvailable);
  assert.ok(summary.heatHeatingKwh > 0);
  assert.ok(summary.heatHotWaterKwh > 0);
  assert.ok(summary.series.some((point) => point.heatHeatingKwh > 0 && point.heatHotWaterKwh > 0));
  assert.ok(summary.consumptionKwh > 0);
  assert.ok(summary.jaz > 1);
  assert.ok(summary.series.length > 0);
  assert.equal(summary.dataGaps.count, 0);
  assert.ok(summary.compressorStarts > 0);
  assert.equal(summary.compressorRunTimeSeriesMethod, 'Frequenz-Laufzeit');
  assert.ok(summary.series.some((point) => point.compressorRunMinutes > 0 && point.compressorRunHours > 0));
  assert.ok(summary.series.some((point) => point.averageRunTimeMinutes > 0));
  assert.ok(summary.metrics.jaz.trafficLight.label);
  assert.ok(summary.metrics.consumptionKwh.trend.label);
  assert.equal(summary.previousPeriod.available, true);
  assert.ok(summary.liveMetrics.spread.trafficLight.label);
  assert.equal(summary.liveMetrics.spread.unit, 'K');
  assert.equal(summary.buildingProfile.name, 'KfW 55 Effizienzhaus (2023 · FBH 35/28 °C)');
  assert.ok(summary.kfw55.seasonalTargets.electricityWpKwh > 0);
  assert.ok(summary.metrics.heatHeatingKwh.benchmark.targetKwh > 0);
  assert.ok(summary.metrics.heatHotWaterKwh.benchmark.targetKwh > 0);
  assert.ok(summary.metrics.consumptionKwh.benchmark.targetKwh > 0);
  const heatingCurve = await (await fetch(`${base}/api/heating-curve?from=${from}&to=${to}`)).json();
  assert.equal(heatingCurve.demo, true);
  assert.equal(heatingCurve.weather.source, 'Demo');
  assert.ok(heatingCurve.theoreticalCurve.length > 0);
  assert.ok(heatingCurve.measuredPoints.length > 0);

  const profileResponse = await fetch(`${base}/api/building-profile`);
  const defaultProfile = (await profileResponse.json()).profile;
  assert.equal(defaultProfile.areaM2, 193.7);
  const changedProfile = await fetch(`${base}/api/building-profile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profile: { ...defaultProfile, areaM2: 200 } })
  });
  assert.equal((await changedProfile.json()).profile.areaM2, 200);
  const invalidProfile = await fetch(`${base}/api/building-profile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profile: { ...defaultProfile, designFlowC: 20 } })
  });
  assert.equal(invalidProfile.status, 400);
  const resetProfile = await fetch(`${base}/api/building-profile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reset: true })
  });
  assert.equal((await resetProfile.json()).profile.areaM2, 193.7);

  const liveConfig = await (await fetch(`${base}/api/live/config`)).json();
  assert.equal(liveConfig.mode, 'demo');
  assert.equal(liveConfig.systemId, null);
  assert.equal(liveConfig.passwordConfigured, false);
  assert.equal(Object.hasOwn(liveConfig, 'password'), false);
  const savedWeatherLocation = await fetch(`${base}/api/weather-location`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ latitude: 1, longitude: 2, label: 'Mock test location' })
  });
  assert.equal(savedWeatherLocation.status, 200);
  assert.deepEqual((await (await fetch(`${base}/api/settings`)).json()).weatherLocation, {
    label: 'Mock test location'
  });
  const clearedWeatherLocation = await fetch(`${base}/api/weather-location`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clear: true })
  });
  assert.equal((await clearedWeatherLocation.json()).location, null);
  const missingCredentials = await fetch(`${base}/api/live/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'live', username: '', password: '' })
  });
  assert.equal(missingCredentials.status, 400);

  const settings = await fetch(`${base}/api/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ electricityPriceCents: 42.5 })
  });
  assert.equal((await settings.json()).electricityPriceCents, 42.5);
  const invalidSettings = await fetch(`${base}/api/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ electricityPriceCents: -1 })
  });
  assert.equal(invalidSettings.status, 400);
  const csv = await fetch(`${base}/api/export.csv?from=${from}&to=${to}`);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(await csv.text(), /Zeitpunkt;Parameter;Wert;Einheit/);
});
