import { insertSamples, recordCollectorRun, upsertParameters } from './database.js';
import { WolfHttpError, WolfSmartsetClient } from './wolf-client.js';

function redactSecrets(message, config) {
  let safe = String(message ?? 'Unbekannter Fehler.');
  for (const secret of [config.username, config.password, config.expertPin].filter(Boolean)) {
    safe = safe.replaceAll(secret, '••••');
  }
  return safe;
}

export class Collector {
  constructor({ db, config, clientFactory = (options) => new WolfSmartsetClient(options), onStatus = () => {} }) {
    this.db = db;
    this.config = config;
    this.clientFactory = clientFactory;
    this.onStatus = onStatus;
    this.client = null;
    this.timer = null;
    this.stopped = true;
    this.failureDelayMs = 60000;
  }

  async collectOnce() {
    if (this.active) return this.active;
    this.active = this.runOnce();
    try {
      return await this.active;
    } finally {
      this.active = null;
    }
  }

  async runOnce() {
    const startedAt = new Date().toISOString();
    try {
      this.client ??= this.clientFactory({
        username: this.config.username,
        password: this.config.password,
        expertPin: this.config.expertPin,
        expertEnabled: this.config.expertEnabled,
        systemId: this.config.systemId
      });
      const result = await this.client.collect();
      upsertParameters(this.db, result.parameters);
      insertSamples(this.db, result.values, result.sampledAt, { deduplicate: true, startedAt });
      this.failureDelayMs = 60000;
      if (!this.stopped) this.schedule(60000);
      this.onStatus({ status: 'ok', message: null, sampledAt: result.sampledAt });
      return result;
    } catch (error) {
      const message = error instanceof WolfHttpError && error.status === 429
        ? 'Wolf Smartset begrenzt den Zugriff. Abruf wird mit Backoff fortgesetzt.'
        : redactSecrets(error.message, this.config);
      recordCollectorRun(this.db, startedAt, 'error', message);
      this.failureDelayMs = Math.min(this.failureDelayMs * 2, 60 * 60 * 1000);
      this.onStatus({ status: 'error', message, retryInMs: this.failureDelayMs });
      throw error;
    }
  }

  schedule(delay = 0) {
    clearTimeout(this.timer);
    if (!this.stopped) this.timer = setTimeout(async () => {
      try { await this.collectOnce(); } catch { this.schedule(this.failureDelayMs); }
    }, delay);
  }

  start(initialDelayMs = 0) {
    if (this.config.demo || !this.config.username || !this.config.password) return;
    this.stopped = false;
    this.schedule(initialDelayMs);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
