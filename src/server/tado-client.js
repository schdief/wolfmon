const clientId = '1bb50063-6b0c-4d11-bd99-387f4a91cc46';
const day = 86400000;
const finite = (value) => Number.isFinite(value) ? value : null;

export function tadoQuota(headers, status, now = Date.now()) {
  const policy = headers.get('RateLimit-Policy') ?? '';
  const limit = headers.get('RateLimit') ?? '';
  const remaining = limit.match(/\br\s*=\s*(\d+)/i)?.[1];
  const window = Number(policy.match(/\bw\s*=\s*(\d+)/i)?.[1]) || 86400;
  const seconds = Number(limit.match(/\bt\s*=\s*(\d+)/i)?.[1]) || window;
  const retry = headers.get('Retry-After');
  const retryAt = retry && (/^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry));
  const resetAt = status === 429 && retryAt > now ? retryAt : now + seconds * 1000;
  return {
    limit: Number(policy.match(/\bq\s*=\s*(\d+)/i)?.[1]) || null,
    remaining: remaining == null ? null : Number(remaining),
    resetAt, pauseUntil: status === 429 || Number(remaining) <= 2 ? resetAt : 0
  };
}

export class TadoClient {
  constructor(store, fetchFn = fetch) {
    this.store = store;
    this.fetch = fetchFn;
  }

  get config() { return this.store.get('tado'); }
  save(changes) { this.store.save('tado', { ...this.config, ...changes }); }

  async oauth(endpoint, fields) {
    if (this.config.quota?.pauseUntil > Date.now()) throw new Error('Tado-Kontingent pausiert.');
    const response = await this.fetch(`https://login.tado.com/oauth2/${endpoint}`, {
      method: 'POST', body: new URLSearchParams({ client_id: clientId, ...fields }),
      redirect: 'error', signal: AbortSignal.timeout(12000)
    });
    if (response.status === 429) {
      this.save({ quota: tadoQuota(response.headers, 429) });
      throw new Error('Tado-Anmeldung pausiert (HTTP 429).');
    }
    const data = await response.json();
    if (response.status === 400 && ['authorization_pending', 'slow_down'].includes(data.error)) return data;
    if (!response.ok) throw new Error(`Tado-Anmeldung: HTTP ${response.status}. Bitte erneut verbinden.`);
    return data;
  }

  async start() {
    const data = await this.oauth('device_authorize', { scope: 'offline_access' });
    const url = new URL(data.verification_uri_complete ?? data.verification_uri);
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.tado.com') || !data.device_code
      || !data.user_code || !(data.expires_in > 0)) throw new Error('Ungültige Tado-Anmeldung.');
    const interval = Math.max(1, Number(data.interval) || 5);
    this.pending = { code: data.device_code, expires: Date.now() + data.expires_in * 1000,
      interval, next: Date.now() + interval * 1000 };
    return { verificationUrl: url.href, userCode: data.user_code, expiresIn: data.expires_in, interval };
  }

  persistToken(data, initial = false) {
    if (!data.access_token || !data.refresh_token || !(data.expires_in > 0)) throw new Error('Ungültige Tado-Tokenantwort.');
    // A rotated refresh token is single-use. Commit it before any API call.
    this.store.save('tado', {
      ...(initial ? { interval: this.config.interval } : this.config),
      access_token: data.access_token, refresh_token: data.refresh_token,
      expires_at: Date.now() + data.expires_in * 1000
    });
    return data.access_token;
  }

  async confirm() {
    const pending = this.pending;
    if (!pending || pending.expires <= Date.now()) throw new Error('Tado-Code abgelaufen. Neu verbinden.');
    if (pending.next > Date.now()) return false;
    pending.next = Date.now() + pending.interval * 1000;
    const data = await this.oauth('token', {
      device_code: pending.code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
    });
    if (data.error === 'slow_down') {
      pending.interval += 5;
      pending.next = Date.now() + pending.interval * 1000;
    }
    if (data.error) return false;
    this.persistToken(data, true);
    this.pending = null;
    return true;
  }

  async accessToken() {
    const config = this.config;
    if (config.access_token && config.expires_at > Date.now() + 60000) return config.access_token;
    if (!config.refresh_token) throw new Error('Bitte Tado verbinden.');
    this.refreshing ??= this.oauth('token', {
      grant_type: 'refresh_token', refresh_token: config.refresh_token
    }).then((data) => this.persistToken(data)).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async get(path) {
    if (this.config.quota?.pauseUntil > Date.now()) throw new Error('Tado-Kontingent pausiert.');
    const token = await this.accessToken();
    const response = await this.fetch(`https://my.tado.com/api/v2/${path}`, {
      headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(12000)
    });
    if (response.status === 429 || response.headers.has('RateLimit') || response.headers.has('RateLimit-Policy')) {
      this.save({ quota: tadoQuota(response.headers, response.status) });
    }
    if (!response.ok) throw new Error(`Tado: HTTP ${response.status}.`);
    return response.json();
  }

  async readings(sync = false) {
    if (!this.config.homeId) {
      const homeId = (await this.get('me')).homes?.[0]?.id;
      if (!homeId) throw new Error('Kein Tado-Zuhause gefunden.');
      this.save({ homeId });
    }
    const base = `homes/${this.config.homeId}`;
    if (sync || !this.config.zones || !(this.config.zonesAt > Date.now() - day)) {
      const zones = (await this.get(`${base}/zones`)).filter((zone) => !zone.type || zone.type === 'HEATING')
        .map(({ id, name }) => ({ id, name }));
      this.save({ zones, zonesAt: Date.now() });
    }
    const { zoneStates } = await this.get(`${base}/zoneStates`);
    const rows = [];
    for (const { id, name } of this.config.zones) {
      const state = zoneStates?.[id];
      if (!state) continue;
      rows.push({
        source: 'tado', roomId: `${this.config.homeId}:${id}`, roomName: name,
        temperatureC: finite(state.sensorDataPoints?.insideTemperature?.celsius),
        humidityPct: finite(state.sensorDataPoints?.humidity?.percentage),
        targetTemperatureC: finite(state.setting?.temperature?.celsius),
        heatingDemandPct: finite(state.activityDataPoints?.heatingPower?.percentage)
      });
    }
    if (!rows.length) throw new Error('Keine Tado-Heizzonen empfangen.');
    return rows;
  }
}
