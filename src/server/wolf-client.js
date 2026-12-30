import { createHash, randomBytes } from 'node:crypto';

const BASE_URL = 'https://www.wolf-smartset.com';
const PORTAL = `${BASE_URL}/portal`;
const IDS = `${BASE_URL}/idsrv`;
const CLIENT_ID = 'smartset.web';
const REDIRECT_URI = `${BASE_URL}/signin-callback.html`;
const MAX_REDIRECTS = 12;
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export class WolfHttpError extends Error {
  constructor(message, status = 0, endpoint = null) {
    super(message);
    this.name = 'WolfHttpError';
    this.status = status;
    this.endpoint = endpoint;
  }
}

function isSessionError(error) {
  return error instanceof WolfHttpError && [400, 401, 403].includes(error.status);
}

function pkcePair() {
  const verifier = randomBytes(48).toString('base64url');
  return {
    verifier,
    challenge: createHash('sha256').update(verifier).digest('base64url')
  };
}

function localTimestamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function antiForgeryToken(html) {
  const match = html.match(/name=["']__RequestVerificationToken["'][^>]*value=["']([^"']+)["']/i)
    ?? html.match(/value=["']([^"']+)["'][^>]*name=["']__RequestVerificationToken["']/i);
  if (!match) throw new Error('Wolf-Anmeldeseite enthält kein Anti-Forgery-Token.');
  return match[1];
}

export function extractParameterDescriptors(description, localization = {}) {
  const descriptors = [];
  const seen = new Set();
  const walk = (node, context = {}) => {
    if (Array.isArray(node)) {
      for (const child of node) walk(child, context);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const nextContext = { ...context };
    if (node.TabName || Array.isArray(node.ParameterDescriptors) || Array.isArray(node.TabViews)) {
      nextContext.tab = node.TabName ?? node.Name ?? context.tab;
    }
    nextContext.device = node.DeviceName ?? node.GatewayName ?? context.device;
    nextContext.group = node.Group ?? node.NamePrefix ?? context.group;
    nextContext.bundleId = node.BundleId ?? context.bundleId ?? 1000;
    if (node.ValueId !== undefined && Number(node.ValueId) !== 0 && !seen.has(String(node.ValueId))) {
      seen.add(String(node.ValueId));
      const localizedName = (value) => typeof value === 'string' ? (localization[value] ?? value) : value;
      const unit = localizedName(node.Unit);
      descriptors.push({
        id: String(node.ValueId),
        parameterId: node.ParameterId,
        name: [localizedName(node.NamePrefix), localizedName(node.Name)].filter(Boolean).join(' ').trim() || String(node.ValueId),
        unit: typeof unit === 'string' && /^wh\s*;\s*kwh(?:\s*;\s*mwh)?$/i.test(unit) ? 'kWh' : unit,
        valueUnit: node.Unit,
        device: nextContext.device,
        tab: nextContext.group ?? nextContext.tab,
        bundleId: nextContext.bundleId
      });
    }
    for (const [name, child] of Object.entries(node)) {
      if (name === 'Name' || name === 'Group' || name === 'NamePrefix') continue;
      walk(child, nextContext);
    }
  };
  walk(description);
  return descriptors;
}

function parseTranslationScript(script) {
  const marker = script.indexOf('messages:');
  const start = script.indexOf('{', marker);
  if (marker < 0 || start < 0) throw new Error('Übersetzungsobjekt fehlt.');
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < script.length; index += 1) {
    const char = script[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '{') depth += 1;
    else if (char === '}' && --depth === 0) {
      const translations = JSON.parse(script.slice(start, index + 1));
      if (!translations || typeof translations !== 'object' || Array.isArray(translations)) {
        throw new Error('Ungültiges Übersetzungsobjekt.');
      }
      return translations;
    }
  }
  throw new Error('Übersetzungsobjekt ist unvollständig.');
}

function normalizeWolfValue(value, unit) {
  if (typeof unit !== 'string' || !/^wh\s*;\s*kwh(?:\s*;\s*mwh)?$/i.test(unit)) return value;
  const number = Number(value);
  return Number.isFinite(number) ? number / 1000 : value;
}

function isStaticParameter(parameter) {
  const name = parameter.name ?? '';
  if (/^(?:WP|A|HG|MI|SO)\d+\b/i.test(name)) return true;
  if (/firmware|softwareversion|hardwareversion|seriennummer|herstell(?:jahr|woche)/i.test(name)) return true;
  if (/temperatur|fühler|fuehler|leistung|frequenz|durchfluss|druck|verdichter|betriebsart|betriebsstunden|starts|wärme|waerme|energie|verbrauch|drehzahl|pumpe|ventil|status|störcode|stoercode|^DFL\b|^DHK\b/i.test(name)) {
    return /soll|korrektur|heizkurve|hysterese|grenze|minimal|maximal|freigabe|leistungsklasse/i.test(name);
  }
  return /(?:^|_)(?:ISM|Anlagenparameter|Einstellungen|Gemeinsame Einstellungen|SmartHome Info)$|BM2(?:Date|Time)$|^(?:Mo|Di|Mi|Do|Fr|Sa|So|StartDate|StartTime|StopDate|StopTime)$/i.test(parameter.tab ?? '')
    || /programmwahl|zeitprogramm|raum(?:einfluss|regler)|kreisart|reglertyp|sparfaktor|(?:party|urlaubs)modus|umschaltung/i.test(name);
}

function loginPageMessage(html) {
  const block = html.match(/<(?:div|span|p)[^>]*class=["'][^"']*(?:validation|error|alert)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span|p)>/i)?.[1];
  if (!block) return '';
  return block.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&#(?:x([0-9a-f]+)|(\d+));/gi, (_, hex, decimal) => String.fromCodePoint(parseInt(hex ?? decimal, hex ? 16 : 10)))
    .replace(/\s+/g, ' ').trim().slice(0, 240);
}

export class WolfSmartsetClient {
  constructor({ username, password, expertPin = '1111', expertEnabled = true, systemId = null, fetchFn = fetch }) {
    this.username = username;
    this.password = password;
    this.expertPin = expertPin;
    this.expertEnabled = expertEnabled;
    this.configuredSystemId = systemId;
    this.fetchFn = fetchFn;
    this.cookies = new Map();
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this.sessionId = null;
    this.lastSessionUpdate = 0;
    this.lastReadByBundle = new Map();
    this.staticBundleIntervalMs = 15 * 60 * 1000;
    this.lastValuesById = new Map();
    this.system = null;
    this.systems = [];
    this.parameters = [];
    this.expertLoginStatus = expertEnabled ? 'pending' : 'disabled';
    this.expertLoginMessage = '';
    this.localization = null;
    this.localizationError = '';
    this.lastResponseUrl = '';
    this.bundleErrors = [];
    this.phase = 'Initialisierung';
  }

  cookieHeader() {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  saveCookies(headers) {
    const setCookies = headers.getSetCookie?.() ?? (headers.get('set-cookie') ? [headers.get('set-cookie')] : []);
    for (const cookie of setCookies) {
      const [pair] = cookie.split(';', 1);
      const index = pair.indexOf('=');
      if (index > 0) this.cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
    }
  }

  async request(url, options = {}, { redirects = true, stopAt = null } = {}) {
    let target = url instanceof URL ? url : new URL(url, BASE_URL);
    let method = options.method ?? 'GET';
    let body = options.body;
    let headers = new Headers(options.headers);
    for (let i = 0; i <= (redirects ? MAX_REDIRECTS : 0); i += 1) {
      if (this.cookies.size) headers.set('Cookie', this.cookieHeader());
      const response = await this.fetchFn(target, { ...options, method, body, headers, redirect: 'manual' });
      this.saveCookies(response.headers);
      if (![301, 302, 303, 307, 308].includes(response.status) || !response.headers.get('location')) {
        this.lastResponseUrl = target.href;
        return response;
      }
      if (i === MAX_REDIRECTS) throw new Error('Zu viele Weiterleitungen beim Wolf-Login.');
      const nextTarget = new URL(response.headers.get('location'), target);
      if (stopAt?.(nextTarget)) {
        this.lastResponseUrl = nextTarget.href;
        return response;
      }
      target = nextTarget;
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        const preservedHeaders = new Headers();
        for (const name of ['User-Agent', 'Accept-Language']) {
          if (headers.has(name)) preservedHeaders.set(name, headers.get(name));
        }
        headers = preservedHeaders;
      }
    }
    throw new Error('Wolf-Anfrage konnte nicht abgeschlossen werden.');
  }

  async authenticate() {
    this.phase = 'OIDC-Anmeldung';
    this.sessionId = null;
    this.accessToken = null;
    this.cookies.clear();
    if (this.password.length > 30) throw new Error('Das Wolf-Smartset-Passwort darf höchstens 30 Zeichen enthalten.');
    const { verifier, challenge } = pkcePair();
    const state = randomBytes(18).toString('hex');
    const authorize = new URL(`${IDS}/connect/authorize`);
    const query = {
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      scope: 'openid profile api role',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      response_mode: 'query',
      lang: 'de-DE'
    };
    authorize.search = new URLSearchParams(query).toString();
    const loginPage = await this.request(authorize, {
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'de-DE,de;q=0.9,en;q=0.8',
        'User-Agent': USER_AGENT
      }
    });
    if (!loginPage.ok) throw new WolfHttpError(`Wolf-Loginseite: HTTP ${loginPage.status}`, loginPage.status);
    const loginUrl = new URL(this.lastResponseUrl);
    if (!loginUrl.pathname.endsWith('/Account/Login')) {
      throw new Error(`Wolf leitete nicht zur erwarteten Anmeldeseite um (Endpunkt ${loginUrl.pathname}).`);
    }
    const token = antiForgeryToken(await loginPage.text());
    const form = new URLSearchParams({
      'Input.Username': this.username,
      'Input.Password': this.password,
      __RequestVerificationToken: token
    });
    const callback = await this.request(loginUrl, {
      method: 'POST',
      headers: {
        Origin: BASE_URL,
        Referer: loginUrl.href,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'de-DE,de;q=0.9,en;q=0.8',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-User': '?1',
        'User-Agent': USER_AGENT,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString()
    }, { stopAt: (target) => target.pathname.endsWith('/signin-callback.html') && target.searchParams.has('code') });
    const callbackUrl = new URL(this.lastResponseUrl || callback.url || loginUrl.href);
    const code = callbackUrl.searchParams.get('code');
    if (!code || callbackUrl.searchParams.get('state') !== state) {
      const html = await callback.text().catch(() => '');
      const detail = loginPageMessage(html);
      const finalPath = callbackUrl.pathname;
      const explanation = detail || `keine gültige OIDC-Code-Weiterleitung (Endpunkt ${finalPath})`;
      if (callback.status === 429) throw new WolfHttpError(`Wolf-Anmeldung begrenzt (HTTP 429): ${explanation}`, 429);
      throw new Error(`Wolf-Anmeldung fehlgeschlagen (HTTP ${callback.status}): ${explanation}`);
    }
    const tokenResponse = await this.request(`${IDS}/connect/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: `${BASE_URL}/`,
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-origin',
        'User-Agent': USER_AGENT,
        'Cache-Control': 'no-cache'
      },
      body: new URLSearchParams({
        client_id: CLIENT_ID, code, redirect_uri: REDIRECT_URI,
        code_verifier: verifier, grant_type: 'authorization_code'
      })
    });
    let tokenJson;
    try {
      tokenJson = await tokenResponse.json();
    } catch {
      throw new Error('Der OIDC-Token-Endpunkt lieferte keine JSON-Antwort. Wolf Smartset hat möglicherweise den Anmeldeablauf geändert.');
    }
    if (!tokenResponse.ok || !tokenJson.access_token) {
      throw new WolfHttpError(`Wolf-Token konnte nicht bezogen werden (HTTP ${tokenResponse.status}).`, tokenResponse.status);
    }
    this.accessToken = tokenJson.access_token;
    this.tokenExpiresAt = Date.now() + Number(tokenJson.expires_in ?? 3600) * 1000;
    await this.createPortalSession();
  }

  async createPortalSession() {
    this.sessionId = null;
    const session = await this.portal('api/portal/CreateSession2', {
      method: 'POST',
      body: { Timestamp: localTimestamp() }
    }, true, false);
    this.sessionId = session.BrowserSessionId;
    if (this.sessionId == null) throw new Error('Wolf hat keine Portal-Session-ID zurückgegeben.');
    this.lastSessionUpdate = Date.now();
    this.lastReadByBundle.clear();
    this.lastValuesById.clear();
    if (this.expertEnabled) {
      this.expertLoginStatus = 'pending';
      this.expertLoginMessage = '';
      this.phase = 'Fachmann-Anmeldung';
      let expert;
      try {
        expert = await this.portal(`api/portal/ExpertLogin?${new URLSearchParams({ Password: this.expertPin })}`, {}, true, false);
      } catch (error) {
        if (error.status === 429) throw error;
        this.expertLoginStatus = 'failed';
        this.expertLoginMessage = error.message;
      }
      const explicitError = expert?.ErrorCode || expert?.ErrorType || expert?.Error || expert?.error
        || (expert?.Success === false ? expert.ErrorMessage || 'Wolf meldet einen Fachmann-Login-Fehler.' : null);
      if (explicitError) {
        this.expertLoginStatus = 'failed';
        this.expertLoginMessage = String(expert.ErrorMessage || explicitError);
      } else if (this.expertLoginStatus !== 'failed') {
        this.expertLoginStatus = 'success';
        this.expertLoginMessage = expert?.IsProfessional === true
          ? 'Profi-Zugang aktiv' : 'Fachmann-Zugang (PIN) aktiv';
      }
    }
  }

  async loadLocalization() {
    if (this.localization !== null) return;
    try {
      const response = await this.request(`${BASE_URL}/js/localized-text/text.culture.de.js`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      this.localization = parseTranslationScript(await response.text());
    } catch (error) {
      this.localization = {};
      this.localizationError = `Deutsche Parameternamen nicht geladen (${error.message}); Originalnamen werden verwendet.`;
    }
  }

  async ensureSession() {
    if (!this.accessToken || Date.now() >= this.tokenExpiresAt - 60000) return this.authenticate();
    if (this.sessionId != null) {
      if (Date.now() - this.lastSessionUpdate < 60000) return;
      try {
        await this.portal('api/portal/UpdateSession', {
          method: 'POST', body: { SessionId: this.sessionId }
        }, true, false);
        this.lastSessionUpdate = Date.now();
        return;
      } catch (error) {
        if (!isSessionError(error)) throw error;
      }
    }
    try {
      await this.createPortalSession();
    } catch (error) {
      if (!isSessionError(error)) throw error;
      await this.authenticate();
    }
  }

  async portal(path, { method = 'GET', body } = {}, useBearer = true, renewSession = true) {
    if (useBearer && renewSession) await this.ensureSession();
    const headers = {};
    if (useBearer) headers.Authorization = `Bearer ${this.accessToken}`;
    if (body) headers['Content-Type'] = 'application/json';
    const response = await this.request(`${PORTAL}/${path}`, {
      method, headers, body: body ? JSON.stringify(body) : undefined
    });
    if (!response.ok) {
      const endpoint = path.split('?')[0].split('/').at(-1);
      throw new WolfHttpError(`Wolf Smartset antwortet mit HTTP ${response.status} (${endpoint}).`, response.status, endpoint);
    }
    const text = await response.text();
    if (!text) return {};
    try { return JSON.parse(text); } catch { throw new Error('Wolf Smartset lieferte eine ungültige JSON-Antwort.'); }
  }

  async collect() {
    await this.ensureSession();
    try {
      return await this.collectSession();
    } catch (error) {
      if (!isSessionError(error) || (error.status === 400 && error.endpoint !== 'GetParameterValues')) throw error;
      this.sessionId = null;
      await this.authenticate();
      return this.collectSession();
    }
  }

  async collectSession() {
    if (!this.system) {
      this.phase = 'Anlagenliste';
      const systems = await this.portal('api/portal/GetSystemList', {}, true, false);
      const list = Array.isArray(systems) ? systems : systems?.Systems ?? systems?.SystemList ?? systems?.Items ?? [];
      this.systems = list;
      this.system = list.find((item) => String(item.Id) === String(this.configuredSystemId))
        ?? (this.configuredSystemId == null ? list[0] : null);
      if (!this.system) throw new Error(`Wolf-System ${this.configuredSystemId ?? '(nicht gefunden)'} nicht gefunden.`);
    }
    if (!this.parameters.length) {
      this.phase = 'Parameterbeschreibung';
      await this.loadLocalization();
      const description = await this.portal(`api/portal/GetGuiDescriptionForGateway?${new URLSearchParams({
        GatewayId: this.system.GatewayId, SystemId: this.system.Id
      })}`, {}, true, false);
      this.parameters = extractParameterDescriptors(description, this.localization);
      if (!this.parameters.length) throw new Error('Wolf lieferte keine Parameterbeschreibung für das System.');
      for (const parameter of this.parameters) parameter.device ??= this.system.Name;
    }
    const values = [];
    const failures = [];
    this.bundleErrors = [];
    const bundles = new Map();
    for (const parameter of this.parameters) {
      const bundle = String(parameter.bundleId);
      if (!bundles.has(bundle)) bundles.set(bundle, []);
      bundles.get(bundle).push(parameter);
    }
    const liveBundles = new Set([...bundles].filter(([, parameters]) =>
      parameters.some((parameter) => !isStaticParameter(parameter))).map(([id]) => id));
    if (!liveBundles.size) for (const id of bundles.keys()) liveBundles.add(id);
    // Leave the gateway on a live bundle, not on the ISM/settings page.
    const orderedBundles = [...bundles].sort(([a], [b]) =>
      Number(liveBundles.has(a)) - Number(liveBundles.has(b)));
    let requestedBundles = 0;
    for (const [bundleId, parameters] of orderedBundles) {
      const lastRead = this.lastReadByBundle.get(bundleId);
      if (!liveBundles.has(bundleId) && lastRead !== undefined
        && Date.now() - lastRead < this.staticBundleIntervalMs) continue;
      requestedBundles++;
      this.phase = `Werteabruf Bundle ${bundleId}`;
      let response;
      try {
        response = await this.portal('api/portal/GetParameterValues', {
          method: 'POST',
          body: {
            BundleId: Number(bundleId),
            IsSubBundle: false,
            ValueIdList: parameters.map((parameter) => /^\d+$/.test(parameter.id) ? Number(parameter.id) : parameter.id),
            GatewayId: this.system.GatewayId,
            SystemId: this.system.Id,
            GuiIdChanged: true,
            SessionId: this.sessionId,
            LastAccess: null
          }
        }, true, false);
        if (response.ErrorCode || response.ErrorType) {
          throw new Error(response.ErrorMessage ?? response.ErrorCode ?? response.ErrorType);
        }
      } catch (error) {
        if (error.status === 429) throw error;
        failures.push(error);
        this.bundleErrors.push(`Bundle ${bundleId}: ${error.message}`);
        continue;
      }
      this.lastReadByBundle.set(bundleId, Date.now());
      const byId = new Map(parameters.map((item) => [String(item.id), item]));
      for (const value of response.Values ?? []) {
        const parameter = byId.get(String(value.ValueId));
        if (parameter && Object.hasOwn(value, 'Value')) {
          this.lastValuesById.set(parameter.id, {
            id: parameter.id,
            value: normalizeWolfValue(value.Value, parameter.valueUnit ?? parameter.unit),
            state: value.State ?? null
          });
        }
      }
    }
    if (failures.length && failures.length === requestedBundles) {
      throw failures.find((error) => !isSessionError(error)) ?? failures[0];
    }
    values.push(...this.lastValuesById.values());
    return {
      sampledAt: new Date().toISOString(),
      system: this.system,
      systems: this.systems,
      parameters: this.parameters,
      values,
      diagnostics: {
        systemCount: this.systems.length,
        parameterCount: this.parameters.length,
        valueCount: values.length,
        bundleCount: bundles.size,
        expertLogin: this.expertLoginStatus,
        expertLoginMessage: this.expertLoginMessage,
        bundleErrors: this.bundleErrors,
        localizationError: this.localizationError
      }
    };
  }
}
