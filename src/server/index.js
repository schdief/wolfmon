import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  calculateAnalytics, compareAnalytics, cyclingRate, isOperatingParameter, isStartParameter, isSummaryParameter,
  operatingState, resolveRange, restorePollSamples
} from './analytics.js';
import { buildBadge } from './badge.js';
import { getBuildingProfile, resetBuildingProfile, saveBuildingProfile } from './building-profile.js';
import { appConfig, loadEnv } from './config.js';
import {
  allSamples, collectorStatus, copySettings, deleteSetting, getSetting, insertSamples, latestParameters,
  earliestSampleTime, latestSampleTime, openDatabase, parameterIdsFor, sampleTimestamps, successfulPolls, samplesForAnalytics, setSetting, storeWeather,
  roomsForRange, upsertParameters, weatherForRange as readWeatherCache
} from './database.js';
import { seedDemoDatabase } from './demo.js';
import { Collector } from './collector.js';
import { maskUsername, readLiveCredentials, writeLiveCredentials } from './live-secrets.js';
import { WolfSmartsetClient } from './wolf-client.js';
import { analyzeHeatingCurve, isCurveReading, isCurveSetting, makeDemoHeatingCurve } from './heating-curve.js';
import { fetchOpenMeteoHourly, geocodeLocation, weatherForRange } from './open-meteo.js';
import { sensorSecrets } from './sensor-secrets.js';
import { Sensors } from './sensors.js';

loadEnv();
const config = appConfig();
let savedCredentials = readLiveCredentials(config.liveCredentialsPath);
if (savedCredentials && process.env.WOLF_DEMO !== '1' && (!config.username || !config.password)) {
  Object.assign(config, savedCredentials, { demo: false });
}
let activeDatabasePath = config.demo ? config.demoDatabasePath : config.databasePath;
let db = openDatabase(activeDatabasePath);
const sensors = new Sensors(
  sensorSecrets(path.join(path.dirname(config.databasePath), 'wolfmon-sensor-secrets.json')),
  () => config.demo ? null : db
);
if (config.demo) seedDemoDatabase(db);
if (getSetting(db, 'electricityPriceCents', null) === null) setSetting(db, 'electricityPriceCents', '35');
getBuildingProfile(db);
let collector = new Collector({ db, config });
collector.start();
sensors.start();
let liveConnectionTestActive = false;

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist');
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json'
};

function send(response, status, data, headers = {}) {
  const contentType = typeof data === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8';
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': contentType,
    ...headers
  });
  response.end(typeof data === 'string' ? data : JSON.stringify(data));
}

async function readJson(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 16_384) throw new Error('Request body too large.');
  }
  return JSON.parse(body || '{}');
}

function redactSecrets(message, credentials) {
  let safe = String(message ?? 'Unbekannter Fehler.');
  for (const secret of [credentials?.username, credentials?.password, credentials?.expertPin].filter(Boolean)) {
    safe = safe.replaceAll(secret, '••••');
  }
  return safe;
}

function localConnectionAllowed(request) {
  const address = request.socket.remoteAddress?.replace(/^::ffff:/, '');
  const loopback = address === '127.0.0.1' || address === '::1';
  const secure = Boolean(request.socket.encrypted);
  if (!loopback && !secure) return false;
  const origin = request.headers.origin;
  if (origin) {
    const protocol = secure ? 'https' : 'http';
    const expectedOrigin = `${protocol}://${request.headers.host}`;
    if (origin !== expectedOrigin) return false;
  }
  return true;
}

export async function replaceRuntime(mode, credentials = null, result = null, client = null) {
  const previousCollector = collector;
  previousCollector.stop();
  if (previousCollector.active) {
    try { await previousCollector.active; } catch { /* old collector has already recorded its failure */ }
  }
  const nextPath = path.resolve(mode === 'demo' ? config.demoDatabasePath : config.databasePath);
  const reuseDatabase = nextPath === activeDatabasePath;
  const buildingProfile = getBuildingProfile(db);
  const nextDb = reuseDatabase ? db : openDatabase(nextPath);
  try {
    if (mode === 'demo') seedDemoDatabase(nextDb);
    if (!reuseDatabase) {
      saveBuildingProfile(nextDb, buildingProfile);
      copySettings(db, nextDb, ['weatherLocation']);
    }
    if (getSetting(nextDb, 'electricityPriceCents', null) === null) setSetting(nextDb, 'electricityPriceCents', '35');
    if (result) {
      upsertParameters(nextDb, result.parameters);
      insertSamples(nextDb, result.values, result.sampledAt, { deduplicate: true, startedAt: result.sampledAt });
    }
    if (credentials) writeLiveCredentials(config.liveCredentialsPath, credentials);
    const previousDb = db;
    db = nextDb;
    activeDatabasePath = nextPath;
    config.demo = mode === 'demo';
    if (credentials) {
      Object.assign(config, credentials);
      savedCredentials = credentials;
    }
    if (result?.system?.Id != null && config.systemId == null) config.systemId = Number(result.system.Id);
    collector = new Collector({ db, config });
    if (client) collector.client = client;
    collector.start(mode === 'live' ? 60000 : 0);
    if (!reuseDatabase) previousDb.close();
  } catch (error) {
    if (!reuseDatabase) nextDb.close();
    previousCollector.start();
    throw error;
  }
}

function readPeriod({ from, to }, priceCents, parameterIds) {
  const pollTimestamps = successfulPolls(db, from, to);
  const samples = samplesForAnalytics(db, from, to, { parameterIds });
  const rows = restorePollSamples(samples, pollTimestamps, from, to);
  const analytics = calculateAnalytics(rows, from, to, priceCents, {
    demo: config.demo, pollTimestamps: pollTimestamps.length ? pollTimestamps : sampleTimestamps(db, from, to)
  });
  return { rows, analytics };
}

function currentOperatingState() {
  const readings = latestParameters(db, parameterIdsFor(db, isOperatingParameter));
  return operatingState(readings.map((row) => ({ ...row, at: row.sampledAt })), -Infinity, Date.now());
}

let badgeCache = null;

function currentBadge(maxAgeMs = 30000, now = new Date()) {
  const latestSampleAt = latestSampleTime(db);
  const run = config.demo ? null : collectorStatus(db);
  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part) => String(part).padStart(2, '0')).join('-');
  const key = [activeDatabasePath, config.demo, today, latestSampleAt, run?.status, run?.finishedAt].join('|');
  if (badgeCache?.key === key && now.getTime() - badgeCache.at < maxAgeMs) return badgeCache.badge;

  const range = resolveRange(today, null, now);
  const priceCents = Number(getSetting(db, 'electricityPriceCents', '35'));
  const { rows, analytics } = readPeriod(range, priceCents, parameterIdsFor(db, isSummaryParameter));
  // No traffic light turns red because of the previous period, so skip reading it.
  const summary = compareAnalytics(analytics, analytics, rows, [], false, getBuildingProfile(db));
  const badge = buildBadge({
    ...currentOperatingState(),
    mode: config.demo ? 'demo' : 'live',
    summary,
    latestSampleAt,
    collector: config.demo ? { status: 'demo' } : {
      status: run?.status ?? 'starting',
      message: run?.message ? redactSecrets(run.message, config) : null
    },
    now: now.getTime()
  });
  badgeCache = { key, at: now.getTime(), badge };
  return badge;
}

// Computing takes >100 ms on a UDM, so refresh ahead of requests (after each poll and before expiry).
setInterval(() => {
  try {
    currentBadge(25000);
  } catch (error) {
    console.error('Badge refresh failed:', redactSecrets(error.message, config));
  }
}, 2000).unref();

async function handleApi(request, response, url) {
  if (url.pathname.startsWith('/api/sensors/')) return sensors.handle(request, response, url, readJson, send);
  if (request.method === 'GET' && url.pathname === '/api/rooms') {
    const range = resolveRange(url.searchParams.get('from'), url.searchParams.get('to'));
    return send(response, 200, { ...range, rooms: roomsForRange(db, range) });
  }
  if (request.method === 'GET' && url.pathname === '/api/health') {
    return send(response, 200, { ok: true });
  }
  if (request.method === 'GET' && url.pathname === '/api/badge') {
    return send(response, 200, currentBadge());
  }
  if (request.method === 'GET' && url.pathname === '/api/status') {
    const status = collectorStatus(db);
    const { operatingMode, faultCode } = currentOperatingState();
    return send(response, 200, {
      operatingMode, faultCode,
      mode: config.demo ? 'demo' : 'live',
      earliestSampleAt: earliestSampleTime(db),
      latestSampleAt: latestSampleTime(db),
      collector: config.demo ? { status: 'demo', message: 'Demo-Datenbank mit 60 Tagen Beispieldaten.' } : status ?? {
        status: 'starting', message: 'Collector startet.'
      },
      system: config.demo ? 'Wolf Wärmepumpe (Demo)' : config.systemId ?? null,
      database: path.basename(activeDatabasePath),
      databaseSizeBytes: fs.statSync(activeDatabasePath).size
        + (fs.statSync(`${activeDatabasePath}-wal`, { throwIfNoEntry: false })?.size ?? 0),
      changeOnly: !config.demo
    });
  }
  if (request.method === 'GET' && url.pathname === '/api/live/config') {
    const credentials = savedCredentials ?? {
      username: config.username, password: config.password, expertPin: config.expertPin, systemId: config.systemId
    };
    return send(response, 200, {
      mode: config.demo ? 'demo' : 'live',
      usernameConfigured: Boolean(credentials.username),
      usernameMask: credentials.username ? maskUsername(credentials.username) : '',
      passwordConfigured: Boolean(credentials.password),
      passwordMask: credentials.password ? '••••••' : '',
      expertPinConfigured: Boolean(credentials.expertPin),
      expertPinMask: credentials.expertPin ? '••••' : '',
      expertEnabled: credentials.expertEnabled !== false,
      systemId: config.systemId ?? credentials.systemId ?? null,
      credentialTransport: 'Zugangsdaten nur über localhost oder HTTPS übertragen.'
    });
  }
  if (request.method === 'GET' && url.pathname === '/api/parameters') {
    return send(response, 200, latestParameters(db));
  }
  if (request.method === 'GET' && url.pathname === '/api/summary') {
    const range = resolveRange(url.searchParams.get('from'), url.searchParams.get('to'));
    const priceCents = Number(getSetting(db, 'electricityPriceCents', '35'));
    const parameterIds = parameterIdsFor(db, isSummaryParameter);
    const { rows, analytics: current } = readPeriod(range, priceCents, parameterIds);
    const duration = new Date(range.to).getTime() - new Date(range.from).getTime();
    const previousRange = {
      from: new Date(new Date(range.from).getTime() - duration).toISOString(),
      to: range.from
    };
    const { rows: previousRows, analytics: previous } = readPeriod(previousRange, priceCents, parameterIds);
    const previousAvailable = previousRows.some((sample) => {
      const at = new Date(sample.at).getTime();
      return at >= new Date(previousRange.from).getTime() && at <= new Date(previousRange.to).getTime();
    });
    return send(response, 200, compareAnalytics(current, previous, rows, previousRows, previousAvailable, getBuildingProfile(db)));
  }
  if (request.method === 'GET' && url.pathname === '/api/heating-curve') {
    const range = resolveRange(url.searchParams.get('from'), url.searchParams.get('to'));
    const profile = getBuildingProfile(db);
    const rooms = roomsForRange(db, range);
    const polls = successfulPolls(db, range.from, range.to);
    const starts = rooms.length ? samplesForAnalytics(db, range.from, range.to, { parameterIds: parameterIdsFor(db, isStartParameter) }) : [];
    const restoredStarts = restorePollSamples(starts, polls, range.from, range.to);
    if (config.demo) {
      const synthetic = makeDemoHeatingCurve({ from: range.from, to: range.to, profile });
      return send(response, 200, analyzeHeatingCurve({
        samples: synthetic.samples, from: range.from, to: range.to,
        profile, weather: synthetic.weather, demo: true, rooms, startsPerDay: cyclingRate(restoredStarts, range.from, range.to)
      }));
    }
    const samples = samplesForAnalytics(db, range.from, range.to, { parameterIds: parameterIdsFor(db, isCurveReading) });
    const combinedSamples = restorePollSamples(samples, polls, range.from, range.to, { dense: true });
    const startsPerDay = rooms.length ? cyclingRate(starts.length ? restoredStarts : combinedSamples, range.from, range.to) : null;
    combinedSamples.push(...samplesForAnalytics(db, range.to, range.to, { parameterIds: parameterIdsFor(db, isCurveSetting) }));
    let weather = [];
    let weatherError = null;
    const rawLocation = getSetting(db, 'weatherLocation', null);
    const location = rawLocation ? JSON.parse(rawLocation) : null;
    if (location) {
      try {
        weather = await weatherForRange({
          db, location, from: range.from, to: range.to,
          readCache: readWeatherCache, writeCache: storeWeather
        });
      } catch (error) {
        weatherError = error.message;
      }
    }
    const analysis = analyzeHeatingCurve({
      samples: combinedSamples, from: range.from, to: range.to, profile, weather, rooms, startsPerDay
    });
    return send(response, 200, {
      ...analysis,
      weather: {
        ...analysis.weather,
        location: location?.label ?? null,
        error: weatherError
      }
    });
  }
  if (request.method === 'GET' && url.pathname === '/api/building-profile') {
    return send(response, 200, { profile: getBuildingProfile(db) });
  }
  if (request.method === 'POST' && url.pathname === '/api/building-profile') {
    const body = await readJson(request);
    try {
      const profile = body.reset === true ? resetBuildingProfile(db) : saveBuildingProfile(db, body.profile);
      return send(response, 200, { profile });
    } catch (error) {
      return send(response, 400, { error: error.message });
    }
  }
  if (request.method === 'GET' && url.pathname === '/api/settings') {
    const rawLocation = getSetting(db, 'weatherLocation', null);
    const location = rawLocation ? JSON.parse(rawLocation) : null;
    return send(response, 200, {
      electricityPriceCents: Number(getSetting(db, 'electricityPriceCents', '35')),
      weatherLocation: location ? { label: location.label } : null
    });
  }
  if (request.method === 'POST' && url.pathname === '/api/settings') {
    const body = await readJson(request);
    const price = Number(body.electricityPriceCents);
    if (!Number.isFinite(price) || price < 0 || price > 10000) {
      return send(response, 400, { error: 'Strompreis muss zwischen 0 und 10.000 ct/kWh liegen.' });
    }
    setSetting(db, 'electricityPriceCents', String(price));
    return send(response, 200, {
      electricityPriceCents: price,
      weatherLocation: JSON.parse(getSetting(db, 'weatherLocation', 'null'))
    });
  }
  if (request.method === 'POST' && url.pathname === '/api/weather-location') {
    if (!localConnectionAllowed(request)) {
      return send(response, 403, { error: 'Wetter-Standort darf nur lokal auf dem Mac oder über HTTPS gespeichert werden.' });
    }
    const body = await readJson(request);
    if (body.clear === true) {
      deleteSetting(db, 'weatherLocation');
      return send(response, 200, { location: null });
    }
    try {
      let location;
      if (String(body.city ?? '').trim()) {
        location = await geocodeLocation(body.city);
      } else {
        const latitude = Number(body.latitude);
        const longitude = Number(body.longitude);
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
          || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
          throw new Error('Ort oder gültige Breiten- und Längengrade eingeben.');
        }
        location = {
          label: String(body.label ?? `${latitude.toFixed(3)}, ${longitude.toFixed(3)}`).slice(0, 120),
          latitude, longitude
        };
      }
      setSetting(db, 'weatherLocation', JSON.stringify(location));
      return send(response, 200, { location: { label: location.label } });
    } catch (error) {
      return send(response, 400, { error: error.message });
    }
  }
  if (request.method === 'GET' && url.pathname === '/api/export.csv') {
    const range = resolveRange(url.searchParams.get('from'), url.searchParams.get('to'));
    const rows = allSamples(db, range.from, range.to);
    const quote = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;
    const csv = ['Zeitpunkt;Parameter;Wert;Einheit', ...rows.map((row) =>
      [row.sampled_at, row.name, JSON.parse(row.value_json), row.unit].map(quote).join(';')
    )].join('\r\n');
    return send(response, 200, csv, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="wolfmon-export.csv"'
    });
  }
  if (request.method === 'POST' && url.pathname === '/api/collect') {
    if (config.demo) return send(response, 409, { error: 'Im Demo-Modus ist kein Live-Abruf verfügbar.' });
    try {
      await collector.collectOnce();
      return send(response, 200, { latestSampleAt: latestSampleTime(db) });
    } catch (error) {
      return send(response, 502, { error: redactSecrets(error.message, config) });
    }
  }
  if (request.method === 'POST' && url.pathname === '/api/live/test') {
    const body = await readJson(request);
    if (body.mode === 'demo') {
      if (liveConnectionTestActive) return send(response, 409, { error: 'Ein Wolf-Verbindungstest läuft bereits.' });
      liveConnectionTestActive = true;
      try {
        await replaceRuntime('demo');
        return send(response, 200, { ok: true, mode: 'demo', message: 'Demo-Modus aktiviert.' });
      } finally {
        liveConnectionTestActive = false;
      }
    }
    if (body.mode !== 'live') return send(response, 400, { error: 'Bitte Demo- oder Live-Modus auswählen.' });
    if (!localConnectionAllowed(request)) {
      return send(response, 403, { error: 'Live-Zugangsdaten dürfen nur lokal auf dem Mac oder über HTTPS gesendet werden.' });
    }
    const systemIdWasProvided = Object.hasOwn(body, 'systemId');
    const credentials = {
      username: String(body.username ?? '').trim() || config.username || savedCredentials?.username || '',
      password: String(body.password ?? '') || config.password || savedCredentials?.password || '',
      expertPin: String(body.expertPin ?? '').trim() || config.expertPin || savedCredentials?.expertPin || '1111',
      expertEnabled: Object.hasOwn(body, 'expertEnabled')
        ? body.expertEnabled !== false
        : config.expertEnabled ?? savedCredentials?.expertEnabled ?? true,
      systemId: systemIdWasProvided
        ? (String(body.systemId ?? '').trim() ? Number(body.systemId) : null)
        : config.systemId ?? savedCredentials?.systemId ?? null
    };
    if (!credentials.username || !credentials.password) {
      return send(response, 400, { error: 'Bitte Benutzername und Passwort für Wolf Smartset eingeben.' });
    }
    if (credentials.systemId !== null && (!Number.isInteger(credentials.systemId) || credentials.systemId <= 0)) {
      return send(response, 400, { error: 'Die System-ID muss eine positive Ganzzahl oder leer für Auto-Discovery sein.' });
    }
    if (liveConnectionTestActive) return send(response, 409, { error: 'Ein Wolf-Verbindungstest läuft bereits.' });
    liveConnectionTestActive = true;
    const previousCollector = collector;
    const resumeDelay = previousCollector.failureDelayMs;
    if (!config.demo) {
      previousCollector.stop();
      if (previousCollector.active) {
        try { await previousCollector.active; } catch { /* the collector recorded the failure before this test */ }
      }
    }
    const client = new WolfSmartsetClient({
      username: credentials.username,
      password: credentials.password,
      expertPin: credentials.expertPin,
      expertEnabled: credentials.expertEnabled,
      systemId: credentials.systemId
    });
    try {
      const result = await client.collect();
      if (!result.values.length) {
        const detail = client.bundleErrors.length ? ` Details: ${client.bundleErrors.join('; ')}` : '';
        throw new Error(`Wolf-Anmeldung war erfolgreich, aber es wurden keine Parameterwerte geliefert. Bundle-Aktivierung und Anlagen-ID prüfen.${detail}`);
      }
      await replaceRuntime('live', credentials, result, client);
      const saved = savedCredentials ?? credentials;
      return send(response, 200, {
        ok: true,
        mode: 'live',
        usernameMask: maskUsername(saved.username),
        system: result.system?.Name ?? 'Wolf-System',
        systemId: result.system?.Id ?? null,
        systemsFound: result.diagnostics.systemCount,
        parametersFound: result.diagnostics.parameterCount,
        valuesReceived: result.diagnostics.valueCount,
        bundlesRead: result.diagnostics.bundleCount,
        expertLogin: result.diagnostics.expertLogin,
        expertLoginMessage: redactSecrets(result.diagnostics.expertLoginMessage, credentials),
        bundleErrors: result.diagnostics.bundleErrors.map((message) => redactSecrets(message, credentials)),
        localizationError: result.diagnostics.localizationError,
        database: path.basename(activeDatabasePath),
        message: result.diagnostics.bundleErrors.length
          ? `Verbindung teilweise erfolgreich; ${result.diagnostics.bundleErrors.length} Bundle(s) konnten nicht gelesen werden. Der Live-Collector wird ab jetzt minütlich fortgesetzt.`
          : 'Verbindung erfolgreich. Der Live-Collector wird ab jetzt minütlich fortgesetzt.'
      });
    } catch (error) {
      return send(response, 502, {
        ok: false,
        phase: client.phase,
        expertLogin: client.expertLoginStatus,
        expertLoginMessage: redactSecrets(client.expertLoginMessage, credentials),
        bundleErrors: client.bundleErrors.map((message) => redactSecrets(message, credentials)),
        error: redactSecrets(error.message, credentials),
        rateLimited: error.status === 429
      });
    } finally {
      liveConnectionTestActive = false;
      if (!config.demo && collector === previousCollector && previousCollector.stopped) {
        previousCollector.start(resumeDelay);
      }
    }
  }
  return send(response, 404, { error: 'Nicht gefunden.' });
}

const handler = async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host ?? 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(request, response, url);
    const decoded = decodeURIComponent(url.pathname);
    const requested = decoded === '/' ? '/index.html' : decoded;
    const filePath = path.resolve(webRoot, `.${requested}`);
    if (!filePath.startsWith(`${webRoot}${path.sep}`)) return send(response, 403, 'Forbidden');
    const file = fs.existsSync(filePath) && fs.statSync(filePath).isFile() ? filePath : path.join(webRoot, 'index.html');
    if (!fs.existsSync(file)) return send(response, 503, 'Frontend nicht gebaut. Bitte zuerst npm run build ausführen.');
    response.writeHead(200, {
      'Content-Type': mimeTypes[path.extname(file)] ?? 'application/octet-stream',
      'Cache-Control': path.basename(file) === 'index.html' ? 'no-cache' : 'public, max-age=3600'
    });
    fs.createReadStream(file).pipe(response);
  } catch (error) {
    const status = error instanceof SyntaxError ? 400 : 500;
    send(response, status, { error: error.message });
  }
};

if (Boolean(config.tlsCertPath) !== Boolean(config.tlsKeyPath)) {
  throw new Error('HTTPS_CERT_FILE und HTTPS_KEY_FILE müssen gemeinsam angegeben werden.');
}
const server = config.tlsCertPath
  ? https.createServer({
    cert: fs.readFileSync(config.tlsCertPath),
    key: fs.readFileSync(config.tlsKeyPath)
  }, handler)
  : http.createServer(handler);

export async function closeRuntime() {
  collector.stop();
  if (server.listening) await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  await sensors.stop();
  db.close();
}

function shutdown() {
  closeRuntime().then(() => process.exit(0), (error) => {
    console.error('Wolfmon shutdown failed:', error);
    process.exit(1);
  });
}

const directExecution = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (directExecution) {
  server.listen(config.port, config.host, () => {
    const scheme = config.tlsCertPath ? 'https' : 'http';
    console.log(`Wolfmon ${config.demo ? '(Demo)' : '(Live)'} bereit unter ${scheme}://${config.host}:${config.port}`);
  });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
