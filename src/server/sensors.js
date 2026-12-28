import { isIPv4 } from 'node:net';
import { insertRoomReadings } from './database.js';
import { TadoClient } from './tado-client.js';
import { shellyCloud, shellyConfig, shellyReading, validWebhookToken } from './shelly-client.js';

function privateAddress(address) {
  if (address === '::1' || address === '[::1]' || address === 'localhost') return true;
  if (!isIPv4(address)) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function sensorAccessAllowed(request) {
  const { origin, host } = request.headers;
  const secure = Boolean(request.socket.encrypted);
  const expected = new URL(`${secure ? 'https' : 'http'}://${host}`);
  if (origin && origin !== expected.origin) return false;
  if (request.headers['sec-fetch-site'] === 'cross-site') return false;
  if (request.method === 'POST' && !request.headers['content-type']?.startsWith('application/json')) return false;
  return secure || (privateAddress(request.socket.remoteAddress?.replace(/^::ffff:/, '')) && privateAddress(expected.hostname));
}

function safeError(error) {
  return /^(?:Tado|Shelly|Sensorabruf läuft|Sensoren nur|Keine? (?:Tado|Shelly)|Ungültige[sr]? (?:Tado|Shelly)|Bitte Tado|Bis zu 20)/.test(error.message)
    ? error.message : 'Sensorabruf fehlgeschlagen. Verbindung und Einstellungen prüfen.';
}

export class Sensors {
  constructor(store, database, fetchFn = fetch) {
    this.store = store;
    this.database = database;
    this.fetch = fetchFn;
    this.tado = new TadoClient(store, fetchFn);
    this.active = new Map();
    this.errors = new Map();
    this.next = new Map();
    this.lastCloudRequest = 0;
  }

  start() {
    this.tick();
    this.timer = setInterval(() => this.tick(), 30000);
  }

  async stop() {
    clearInterval(this.timer);
    await Promise.allSettled(this.active.values());
  }

  config() {
    const t = this.tado.config;
    const s = this.store.get('shelly');
    return {
      enabled: Boolean(this.database()),
      tado: {
        connected: Boolean(t.refresh_token), interval: t.interval ?? 20, quota: t.quota ?? null,
        lastPoll: t.lastPoll, error: this.errors.get('tado')
      },
      shelly: {
        webhookConfigured: Boolean(s.webhookToken), webhookUrl: '/api/sensors/shelly/push?token=••••',
        cloudHost: s.cloudHost ?? '', cloudConfigured: Boolean(s.cloudAuthKey), devices: s.devices ?? [],
        lastPoll: s.lastPoll, error: this.errors.get('shelly')
      }
    };
  }

  tick() {
    if (!this.database()) return;
    for (const source of ['tado', 'shelly']) {
      const cfg = this.store.get(source);
      if (source === 'tado' ? !cfg.refresh_token : !cfg.cloudHost) continue;
      const due = (cfg.lastPoll ?? 0) + (source === 'tado' ? cfg.interval ?? 20 : 15) * 60000;
      if (this.active.has(source) || Date.now() < Math.max(due, this.next.get(source) ?? 0, cfg.quota?.pauseUntil ?? 0)) continue;
      this.run(source, () => this.collect(source)).catch((error) => console.warn(source, safeError(error)));
    }
  }

  async run(source, action) {
    if (this.active.has(source)) throw new Error('Sensorabruf läuft bereits.');
    const task = Promise.resolve().then(action);
    this.active.set(source, task);
    try {
      const result = await task;
      this.errors.delete(source);
      return result;
    } catch (error) {
      this.errors.set(source, safeError(error));
      throw error;
    } finally {
      this.active.delete(source);
    }
  }

  async collect(source, sync = false, config = this.store.get(source)) {
    const db = this.database();
    if (!db) throw new Error('Sensoren nur im Live-Modus verfügbar.');
    const interval = source === 'tado' ? config.interval ?? 20 : 15;
    if (source === 'shelly') {
      if (Date.now() - this.lastCloudRequest < 1000) throw new Error('Shelly: Einen Moment warten.');
      this.lastCloudRequest = Date.now();
    }
    this.next.set(source, Date.now() + interval * 60000);
    const rows = source === 'tado' ? await this.tado.readings(sync) : await shellyCloud(config, this.fetch);
    if (db !== this.database()) throw new Error('Sensorbetrieb unterbrochen.');
    insertRoomReadings(db, rows);
    const updated = source === 'tado' ? this.tado.config : config;
    this.store.save(source, { ...updated, lastPoll: Date.now() });
  }

  async configure(path, input) {
    const [source, action] = path.split('/');
    if (!['shelly', 'tado'].includes(source) || !this.database()) throw new Error('Sensoren nur im Live-Modus verfügbar.');
    if (source === 'tado' && action === 'disconnect') {
      await Promise.allSettled([this.active.get(source)]);
      this.store.save(source, {});
      this.tado.pending = null;
      this.errors.delete(source);
      this.next.delete(source);
      return { connected: false };
    }
    return this.run(source, async () => {
      if (source === 'tado') {
        if (action === 'start') return this.tado.start();
        if (action === 'poll') {
          if (!await this.tado.confirm()) return { pending: true };
          await this.collect(source);
          return { connected: true };
        }
        if (action === 'config') {
          if (!Number.isInteger(input.interval) || input.interval < 10 || input.interval > 60) {
            throw new Error('Tado: Intervall von 10 bis 60 Minuten wählen.');
          }
          this.tado.save({ interval: input.interval });
          this.next.delete(source);
          if (input.sync) await this.collect(source, true);
          return { ok: true };
        }
      } else if (action === 'webhook') {
        if (!/^[0-9a-f]{64}$/.test(input.token)) throw new Error('Ungültiger Shelly-Token.');
        this.store.save(source, { ...this.store.get(source), webhookToken: input.token });
        return { ok: true };
      } else if (action === 'config') {
        const config = shellyConfig(input, this.store.get(source));
        if (config.cloudHost) await this.collect(source, false, config);
        else this.store.save(source, { ...config, lastPoll: null });
        return { ok: true };
      }
      throw new Error('Unbekannte Sensoraktion.');
    });
  }

  async handle(request, response, url, readJson, send) {
    const path = url.pathname.slice('/api/sensors/'.length);
    try {
      if (path === 'shelly/push' && ['GET', 'POST'].includes(request.method)) {
        const config = this.store.get('shelly');
        // Gen1 firmware can append "?hum=..." to an existing report URL query.
        const query = new URLSearchParams(url.search.slice(1).replace(/\?(?=(?:hum|temp|id)=)/, '&'));
        const token = request.headers['x-wolfmon-token'] ?? query.get('token');
        if (!validWebhookToken(token, config.webhookToken)) return send(response, 403, { error: 'Webhook nicht autorisiert.' });
        const db = this.database();
        if (!db) return send(response, 409, { error: 'Live-Modus erforderlich.' });
        const data = { ...Object.fromEntries(query), ...await readJson(request) };
        insertRoomReadings(db, [shellyReading(data, config.devices)]);
        return send(response, 200, { ok: true });
      }
      if (!sensorAccessAllowed(request)) return send(response, 403, { error: 'Sensorzugriff nur im lokalen Netz oder über HTTPS.' });
      if (request.method === 'GET' && path === 'config') return send(response, 200, this.config());
      if (request.method === 'POST') return send(response, 200, await this.configure(path, await readJson(request)));
      return send(response, 404, { error: 'Unbekannte Sensoraktion.' });
    } catch (error) {
      return send(response, 400, { error: safeError(error) });
    }
  }
}
