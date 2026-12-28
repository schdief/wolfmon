import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function transaction(db, callback) {
  db.exec('BEGIN');
  try {
    const result = callback();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openDatabase(databasePath) {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS parameters (
      id TEXT PRIMARY KEY,
      parameter_id TEXT,
      name TEXT NOT NULL,
      unit TEXT,
      device TEXT,
      tab TEXT,
      bundle_id TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS samples (
      id INTEGER PRIMARY KEY,
      parameter_id TEXT NOT NULL REFERENCES parameters(id),
      sampled_at TEXT NOT NULL,
      value_json TEXT,
      state TEXT
    );
    CREATE INDEX IF NOT EXISTS samples_time_parameter ON samples(sampled_at, parameter_id);
    CREATE INDEX IF NOT EXISTS idx_samples_param_time ON samples(parameter_id, sampled_at);
    DROP INDEX IF EXISTS samples_parameter_time;
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS collector_runs (
      id INTEGER PRIMARY KEY,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL,
      message TEXT
    );
    CREATE INDEX IF NOT EXISTS successful_polls ON collector_runs(finished_at) WHERE status = 'ok';
    CREATE TABLE IF NOT EXISTS room_readings (
      id INTEGER PRIMARY KEY,
      source TEXT NOT NULL,
      room_id TEXT NOT NULL,
      room_name TEXT NOT NULL,
      sampled_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      temperature_c REAL,
      target_temperature_c REAL,
      humidity_pct REAL,
      heating_demand_pct REAL,
      battery_pct REAL
    );
    CREATE INDEX IF NOT EXISTS idx_room_readings_room_time ON room_readings(room_id, sampled_at);
    CREATE TABLE IF NOT EXISTS weather_hourly (
      at TEXT NOT NULL,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      temperature REAL,
      shortwave_radiation REAL,
      sunshine_duration REAL,
      wind_speed REAL,
      fetched_at TEXT NOT NULL,
      PRIMARY KEY (at, latitude, longitude)
    );
  `);
  return db;
}

export function upsertParameters(db, parameters) {
  const now = new Date().toISOString();
  const insert = db.prepare(`
    INSERT INTO parameters (id, parameter_id, name, unit, device, tab, bundle_id, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      parameter_id=excluded.parameter_id, name=excluded.name, unit=excluded.unit,
      device=excluded.device, tab=excluded.tab, bundle_id=excluded.bundle_id,
      updated_at=excluded.updated_at
    WHERE (parameter_id, name, unit, device, tab, bundle_id) IS NOT
      (excluded.parameter_id, excluded.name, excluded.unit, excluded.device, excluded.tab, excluded.bundle_id)
  `);
  transaction(db, () => {
    for (const item of parameters) insert.run(
      String(item.id), item.parameterId == null ? null : String(item.parameterId),
      item.name || String(item.id), item.unit ?? null, item.device ?? null,
      item.tab ?? null, item.bundleId == null ? null : String(item.bundleId), now
    );
  });
}

const continuousSensor = /leistungsaufnahme|stromleistung|elektrische leistung|aufnahmeleistung|wärmeleistung|waermeleistung|heizleistung|wärmepumpenleistung|waermepumpenleistung|(?:verdichter|kompressor).*(?:frequenz|frequency)|(?:frequenz|frequency).*(?:verdichter|kompressor)/i;

export function insertSamples(db, values, sampledAt = new Date().toISOString(), { deduplicate = false, startedAt } = {}) {
  const latest = deduplicate && db.prepare(`
    SELECT p.name, s.sampled_at, s.value_json, s.state
    FROM parameters p JOIN samples s ON s.parameter_id = p.id
    WHERE p.id = ? ORDER BY s.sampled_at DESC, s.id DESC LIMIT 1
  `);
  const insert = db.prepare(`
    INSERT INTO samples (parameter_id, sampled_at, value_json, state) VALUES (?, ?, ?, ?)
  `);
  transaction(db, () => {
    for (const row of values) {
      const id = String(row.id);
      const json = JSON.stringify(row.value ?? null);
      const state = row.state == null ? null : String(row.state);
      const prior = latest && latest.get(id);
      if (prior && prior.value_json === json && prior.state === state) {
        const heartbeat = continuousSensor.test(prior.name) ? 4 : 60;
        if (Date.parse(sampledAt) - Date.parse(prior.sampled_at) < heartbeat * 60000) continue;
      }
      insert.run(id, sampledAt, json, state);
    }
    if (startedAt) recordCollectorRun(db, startedAt, 'ok', null, sampledAt);
  });
}

export function latestParameters(db, parameterIds) {
  if (parameterIds?.length === 0) return [];
  const filter = parameterIds ? `WHERE p.id IN (${parameterIds.map(() => '?').join(',')})` : '';
  return db.prepare(`
    SELECT p.*, s.sampled_at, s.value_json, s.state
    FROM parameters p
    LEFT JOIN samples s ON s.id = (
      SELECT s2.id FROM samples s2 WHERE s2.parameter_id = p.id
      ORDER BY s2.sampled_at DESC, s2.id DESC LIMIT 1
    )
    ${filter}
    ORDER BY COALESCE(p.tab, ''), COALESCE(p.device, ''), p.name
  `).all(...(parameterIds ?? [])).map((row) => ({
    id: row.id,
    parameterId: row.parameter_id,
    name: row.name,
    unit: row.unit,
    device: row.device,
    tab: row.tab,
    value: row.value_json === null ? null : JSON.parse(row.value_json),
    state: row.state,
    sampledAt: row.sampled_at
  }));
}

export function sampleTimestamps(db, from, to) {
  return db.prepare(`
    SELECT DISTINCT sampled_at FROM samples
    WHERE sampled_at BETWEEN COALESCE((SELECT MAX(sampled_at) FROM samples WHERE sampled_at < ?), ?)
      AND COALESCE((SELECT MIN(sampled_at) FROM samples WHERE sampled_at > ?), ?)
    ORDER BY sampled_at
  `).all(from, from, to, to).map((row) => row.sampled_at);
}

export function successfulPolls(db, from, to) {
  // Older runs finished a few milliseconds after the samples were timestamped.
  return db.prepare(`
    SELECT COALESCE((SELECT MAX(sampled_at) FROM samples
      WHERE sampled_at BETWEEN r.started_at AND r.finished_at), r.finished_at) AS at
    FROM collector_runs r WHERE status = 'ok'
      AND finished_at >= COALESCE((SELECT MAX(finished_at) FROM collector_runs WHERE status = 'ok' AND finished_at < ?), ?)
      AND finished_at <= COALESCE((SELECT MIN(finished_at) FROM collector_runs WHERE status = 'ok' AND finished_at > ?), ?)
    ORDER BY finished_at
  `).all(from, from, to, to).map((row) => row.at);
}

export function parameterIdsFor(db, matches) {
  return db.prepare('SELECT id, name, unit FROM parameters ORDER BY id').all()
    .filter(matches).map(({ id }) => id);
}

export function samplesForAnalytics(db, from, to, { parameterIds } = {}) {
  if (parameterIds?.length === 0) return [];
  const filter = parameterIds ? `WHERE id IN (${parameterIds.map(() => '?').join(',')})` : '';
  const query = db.prepare(`
    WITH selected AS (SELECT id, name, unit FROM parameters ${filter})
    SELECT p.id, p.name, p.unit, s.sampled_at, s.value_json FROM selected p
    JOIN samples s ON s.id = (
      SELECT id FROM samples WHERE parameter_id = p.id AND sampled_at < ?
      ORDER BY sampled_at DESC, id DESC LIMIT 1
    )
    UNION ALL
    SELECT p.id, p.name, p.unit, s.sampled_at, s.value_json FROM selected p
    CROSS JOIN samples s ON s.parameter_id = p.id
    WHERE s.sampled_at BETWEEN ? AND ?
  `);
  const rows = [];
  for (const row of query.iterate(...(parameterIds ?? []), from, from, to)) {
    const { id, name, unit } = row;
    rows.push({ id, name, unit, at: row.sampled_at, value: JSON.parse(row.value_json) });
  }
  return rows.sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

const roomFields = ['temperatureC', 'targetTemperatureC', 'humidityPct', 'heatingDemandPct', 'batteryPct'];
const roomColumns = `id, source, room_id AS roomId, room_name AS roomName, sampled_at AS sampledAt,
  last_seen_at AS lastSeenAt, temperature_c AS temperatureC, target_temperature_c AS targetTemperatureC,
  humidity_pct AS humidityPct, heating_demand_pct AS heatingDemandPct, battery_pct AS batteryPct`;

export function insertRoomReadings(db, readings, at = new Date().toISOString()) {
  const latest = db.prepare(`SELECT ${roomColumns} FROM room_readings
    WHERE room_id=? AND source=? ORDER BY sampled_at DESC, id DESC LIMIT 1`);
  const seen = db.prepare('UPDATE room_readings SET last_seen_at=? WHERE id=?');
  const insert = db.prepare(`INSERT INTO room_readings (source,room_id,room_name,sampled_at,last_seen_at,
    temperature_c,target_temperature_c,humidity_pct,heating_demand_pct,battery_pct) VALUES (?,?,?,?,?,?,?,?,?,?)`);
  transaction(db, () => {
    for (const room of readings) {
      const time = room.sampledAt ?? at;
      const prior = latest.get(room.roomId, room.source);
      if (prior && time < prior.lastSeenAt) continue;
      const values = roomFields.map((field) => room[field] === undefined ? prior?.[field] ?? null : room[field]);
      if (prior && prior.roomName === room.roomName && Date.parse(time) - Date.parse(prior.sampledAt) < 3600000
        && values.every((value, i) => value === prior[roomFields[i]])) {
        seen.run(time, prior.id);
      } else {
        insert.run(room.source, room.roomId, room.roomName, time, time, ...values);
      }
    }
  });
}

export function roomsForRange(db, { from, to }) {
  const ids = db.prepare('SELECT DISTINCT room_id, source FROM room_readings').all();
  const latest = db.prepare(`SELECT ${roomColumns} FROM room_readings
    WHERE room_id=? AND source=? ORDER BY sampled_at DESC, id DESC LIMIT 1`);
  const history = db.prepare(`SELECT ${roomColumns} FROM room_readings WHERE room_id=? AND source=?
    AND sampled_at BETWEEN ? AND ? ORDER BY sampled_at,id`);
  const start = Date.parse(from);
  const end = Math.min(Date.now(), Date.parse(to));
  const lookback = new Date(start - 7200000).toISOString();
  return ids.map(({ room_id: id, source }) => {
    const { lastSeenAt, id: rowId, ...room } = latest.get(id, source);
    const sums = roomFields.map(() => 0);
    const weights = roomFields.map(() => 0);
    // Weight plateaus by time, but never carry a disconnected sensor indefinitely.
    function add(row, next) {
      const left = Math.max(start, Date.parse(row.sampledAt));
      const right = Math.min(end, next, Date.parse(row.lastSeenAt) + 3600000);
      if (right < left) return;
      const duration = Math.max(1, right - left);
      roomFields.forEach((field, i) => {
        if (row[field] === null) return;
        sums[i] += row[field] * duration;
        weights[i] += duration;
      });
    }
    let previous;
    for (const row of history.iterate(id, source, lookback, to)) {
      if (previous) add(previous, Date.parse(row.sampledAt));
      previous = row;
    }
    if (previous) add(previous, end);
    const averages = Object.fromEntries(roomFields.map((field, i) =>
      [field, weights[i] ? Number((sums[i] / weights[i]).toFixed(2)) : null]));
    return { ...room, sampledAt: lastSeenAt, averages };
  });
}

export function getSetting(db, key, fallback) {
  const result = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return result ? result.value : fallback;
}

export function setSetting(db, key, value) {
  db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
  `).run(key, String(value), new Date().toISOString());
}

export function deleteSetting(db, key) {
  db.prepare('DELETE FROM settings WHERE key = ?').run(key);
}

export function copySettings(sourceDb, targetDb, keys = null) {
  const rows = sourceDb.prepare('SELECT key, value FROM settings').all();
  const allowed = keys ? new Set(keys) : null;
  if (allowed) {
    const remove = targetDb.prepare('DELETE FROM settings WHERE key = ?');
    transaction(targetDb, () => {
      for (const key of allowed) remove.run(key);
    });
  }
  for (const row of rows) {
    if (!allowed || allowed.has(row.key)) setSetting(targetDb, row.key, row.value);
  }
}

export function weatherForRange(db, latitude, longitude, from, to) {
  return db.prepare(`
    SELECT at, temperature, shortwave_radiation AS shortwaveRadiation,
      sunshine_duration AS sunshineDuration, wind_speed AS windSpeed
    FROM weather_hourly
    WHERE latitude = ? AND longitude = ? AND at >= ? AND at <= ?
    ORDER BY at
  `).all(latitude, longitude, from, to);
}

export function storeWeather(db, latitude, longitude, rows) {
  const insert = db.prepare(`
    INSERT INTO weather_hourly
      (at, latitude, longitude, temperature, shortwave_radiation, sunshine_duration, wind_speed, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(at, latitude, longitude) DO UPDATE SET
      temperature=excluded.temperature,
      shortwave_radiation=excluded.shortwave_radiation,
      sunshine_duration=excluded.sunshine_duration,
      wind_speed=excluded.wind_speed,
      fetched_at=excluded.fetched_at
  `);
  const fetchedAt = new Date().toISOString();
  transaction(db, () => {
    for (const row of rows) insert.run(
      row.at, latitude, longitude, row.temperature, row.shortwaveRadiation,
      row.sunshineDuration, row.windSpeed, fetchedAt
    );
  });
}

export function earliestSampleTime(db) {
  return db.prepare('SELECT MIN(sampled_at) AS value FROM samples').get().value ?? null;
}

export function latestSampleTime(db) {
  return db.prepare(`SELECT MAX(at) AS value FROM (
    SELECT MAX(sampled_at) AS at FROM samples UNION ALL
    SELECT MAX(finished_at) FROM collector_runs WHERE status = 'ok'
  )`).get().value ?? null;
}

export function collectorStatus(db) {
  return db.prepare(`
    SELECT started_at AS startedAt, finished_at AS finishedAt, status, message
    FROM collector_runs ORDER BY id DESC LIMIT 1
  `).get() ?? null;
}

export function recordCollectorRun(db, startedAt, status, message = null, finishedAt = new Date().toISOString()) {
  db.prepare(`
    INSERT INTO collector_runs (started_at, finished_at, status, message)
    VALUES (?, ?, ?, ?)
  `).run(startedAt, finishedAt, status, message);
}

export function allSamples(db, from, to) {
  return db.prepare(`
    SELECT p.name, p.unit, s.sampled_at, s.value_json
    FROM samples s JOIN parameters p ON p.id = s.parameter_id
    WHERE s.sampled_at >= ? AND s.sampled_at <= ?
    ORDER BY s.sampled_at, p.name
  `).all(from, to);
}
