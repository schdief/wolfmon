import { insertRoomReadings, insertSamples, latestSampleTime, upsertParameters } from './database.js';

const definitions = [
  { id: 'power', name: 'Leistungsaufnahme (WP + EHZ)', unit: 'W', tab: 'Energie' },
  { id: 's0', name: 'S0 Stromzähler', unit: 'kWh', tab: 'Energie' },
  { id: 'heat-hz', name: 'Energiemenge HZ', unit: 'kWh', tab: 'Wärmemenge' },
  { id: 'heat-ww', name: 'Energiemenge WW', unit: 'kWh', tab: 'Wärmemenge' },
  { id: 'heat-cool', name: 'Energiemenge Kühl.', unit: 'kWh', tab: 'Wärmemenge' },
  { id: 'thermal-power', name: 'Wärmeleistung', unit: 'kW', tab: 'Wärmemenge' },
  { id: 'outside', name: 'Außentemperatur', unit: '°C', tab: 'Heizgerät' },
  { id: 'flow', name: 'Vorlauftemperatur', unit: '°C', tab: 'Heizgerät' },
  { id: 'return', name: 'Rücklauftemperatur', unit: '°C', tab: 'Heizgerät' },
  { id: 'flow-rate', name: 'DFL Durchflusssensor', unit: 'l/min', tab: 'Übersicht' },
  { id: 'water-pressure', name: 'DHK Druck Heizkreis', unit: 'bar', tab: 'Übersicht' },
  { id: 'heating-pump', name: 'Heizkreispumpe', unit: null, tab: 'Heizgerät' },
  { id: 'hot-water', name: 'Warmwassertemperatur', unit: '°C', tab: 'Heizgerät' },
  { id: 'compressor', name: 'Verdichterfrequenz', unit: 'Hz', tab: 'Heizgerät' },
  { id: 'compressor-starts', name: 'Verdichterstarts', unit: 'Starts', tab: 'Heizgerät' },
  { id: 'compressor-hours', name: 'Betriebsstunden Verdichter', unit: 'h', tab: 'Heizgerät' }
];

function migrateDemoReadings(db) {
  const missing = definitions.filter((item) => (item.id.startsWith('compressor-')
    || ['flow-rate', 'water-pressure', 'heating-pump'].includes(item.id))
    && !db.prepare('SELECT id FROM samples WHERE parameter_id = ? LIMIT 1').get(item.id));
  if (!missing.length) return;
  const frequency = db.prepare(`
    SELECT sampled_at, value_json FROM samples WHERE parameter_id = 'compressor'
    ORDER BY sampled_at, id
  `).all();
  if (!frequency.length) return;
  const insert = db.prepare('INSERT INTO samples (parameter_id, sampled_at, value_json, state) VALUES (?, ?, ?, ?)');
  const addReading = (id, at, value) => {
    if (missing.some((item) => item.id === id)) insert.run(id, at, JSON.stringify(value), 'ok');
  };
  let starts = 18750;
  let hours = 6100;
  let previous = null;
  let index = 0;
  db.exec('BEGIN');
  try {
    for (const row of frequency) {
      const value = Number(JSON.parse(row.value_json));
      const at = new Date(row.sampled_at).getTime();
      const previousAt = previous ? new Date(previous.sampled_at).getTime() : at;
      if (previous && value > 0 && Number(JSON.parse(previous.value_json)) <= 0
        && at - previousAt <= 5 * 60000) starts += 1;
      if (previous && Number(JSON.parse(previous.value_json)) > 0 && value > 0
        && at - previousAt <= 5 * 60000) hours += (at - previousAt) / 3600000;
      if (missing.some((item) => item.id === 'compressor-starts')) {
        insert.run('compressor-starts', row.sampled_at, JSON.stringify(starts), 'ok');
      }
      if (missing.some((item) => item.id === 'compressor-hours')) {
        insert.run('compressor-hours', row.sampled_at, JSON.stringify(Number(hours.toFixed(3))), 'ok');
      }
      const compressorOn = value > 0;
      addReading('flow-rate', row.sampled_at, compressorOn ? Number((18.4 + 1.2 * Math.sin(index / 13)).toFixed(2)) : 0);
      addReading('water-pressure', row.sampled_at, Number((1.72 + 0.06 * Math.sin(index / 800)).toFixed(2)));
      addReading('heating-pump', row.sampled_at, compressorOn ? 1 : 0);
      previous = row;
      index += 1;
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function seedDemoDatabase(db, now = new Date()) {
  const last = db.prepare('SELECT MAX(sampled_at) AS at FROM room_readings').get().at;
  const rooms = [];
  for (let hour = 60 * 24; hour >= 0; hour--) {
    const time = new Date(now.getTime() - hour * 3600000);
    const sampledAt = time.toISOString();
    if (last && Date.parse(last) + 3600000 > time.getTime()) continue;
    ['Beispielraum A', 'Beispielraum B', 'Beispielraum C', 'Beispielraum D'].forEach((roomName, i) => {
      const wave = Math.sin((time.getHours() - 10) * Math.PI / 12 + i);
      const target = [23, 21, 20, 21][i];
      rooms.push({
        source: i ? 'tado' : 'shelly', roomId: `demo-${i}`, roomName, sampledAt,
        temperatureC: Number((target + wave * 0.6).toFixed(1)), humidityPct: Math.round((i ? 45 : 60) + 5 * wave),
        targetTemperatureC: i ? target : null, heatingDemandPct: i ? Math.round(33 - 30 * wave) : null,
        batteryPct: i ? null : 87
      });
    });
  }
  if (rooms.length) insertRoomReadings(db, rooms);
  upsertParameters(db, definitions.map((item) => ({ ...item, device: 'Wärmepumpe', parameterId: item.id })));
  if (latestSampleTime(db)) {
    migrateDemoReadings(db);
    return false;
  }
  let s0 = 842.7;
  let hz = 12480;
  let ww = 2670;
  let cool = 385;
  let compressorStarts = 18750;
  let compressorHours = 6100;
  let wasCompressorOn = false;
  const start = Math.floor((now.getTime() - 60 * 86400000) / 300000) * 300000;
  const samples = [];
  for (let time = start; time <= now.getTime(); time += 300000) {
    const day = new Date(time).getTime() / 86400000;
    const phase = (time % 86400000) / 86400000;
    const outside = 7 + 8 * Math.sin((day - 85) * Math.PI * 2 / 365) + 2 * Math.sin(day * 2.17);
    const dailyDemand = Math.max(0.65, 1.25 + (16 - outside) * 0.31);
    const heatKw = dailyDemand * (0.82 + 0.18 * Math.sin(phase * Math.PI * 2 - 0.5));
    const cop = Math.min(5.1, Math.max(2.25, 4.1 + (outside - 8) * 0.055));
    const compressorOn = Math.sin(time / 1900000) > -0.48;
    if (compressorOn && !wasCompressorOn) compressorStarts += 1;
    if (compressorOn) compressorHours += 5 / 60;
    wasCompressorOn = compressorOn;
    const inputW = compressorOn ? heatKw * 1000 / cop + (outside < -2 && Math.sin(time / 9000000) > 0.84 ? 900 : 0) : 12;
    const wwBoost = phase > 0.2 && phase < 0.25 || phase > 0.72 && phase < 0.77;
    const hotWaterKw = wwBoost ? 1.1 : 0.08;
    const intervalHours = 5 / 60;
    s0 += inputW * intervalHours / 1000;
    hz += heatKw * intervalHours;
    ww += hotWaterKw * intervalHours;
    const at = new Date(time).toISOString();
    const values = [
      ['power', inputW],
      ['s0', s0],
      ['heat-hz', hz],
      ['heat-ww', ww],
      ['heat-cool', cool],
      ['thermal-power', heatKw],
      ['outside', outside],
      ['flow', 30 + Math.max(0, 12 - outside) * 0.72 + 1.5 * Math.sin(time / 4000000)],
      ['return', 25 + Math.max(0, 12 - outside) * 0.58 + Math.sin(time / 4000000)],
      ['flow-rate', compressorOn ? 18.4 + 1.2 * Math.sin(time / 3000000) : 0],
      ['water-pressure', 1.72 + 0.06 * Math.sin(time / 16000000)],
      ['heating-pump', compressorOn ? 1 : 0],
      ['hot-water', wwBoost ? 48 + 5 * Math.sin(time / 500000) : 43 + 1.7 * Math.sin(time / 3300000)],
      ['compressor', compressorOn ? 35 + 24 * Math.abs(Math.sin(time / 2300000)) : 0],
      ['compressor-starts', compressorStarts],
      ['compressor-hours', compressorHours]
    ];
    for (const [id, value] of values) samples.push({ id, value: Number(value.toFixed(2)), state: 'ok', sampledAt: at });
  }
  const insert = db.prepare('INSERT INTO samples (parameter_id, sampled_at, value_json, state) VALUES (?, ?, ?, ?)');
  db.exec('BEGIN');
  try {
    for (const row of samples) insert.run(row.id, row.sampledAt, JSON.stringify(row.value), row.state);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return true;
}
