import test from 'node:test';
import assert from 'node:assert/strict';
import { WolfHttpError, WolfSmartsetClient, extractParameterDescriptors } from '../src/server/wolf-client.js';

function reply(status, body, headers = {}, url = 'https://www.wolf-smartset.com/') {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const responseHeaders = new Headers(headers);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: responseHeaders,
    url,
    async text() { return text; },
    async json() { return JSON.parse(text); }
  };
}

test('extracts descriptors, skips empty IDs, and localizes names and selectable units', () => {
  const result = extractParameterDescriptors({
    MenuItems: [{
      Name: 'Heizgerät',
      TabViews: [{ Name: 'Status', BundleId: 88, ParameterDescriptors: [
        { ValueId: 4, ParameterId: 8, Name: 'Vorlauftemperatur', Unit: '°C', BundleId: 99 },
        { ValueId: 5, Name: 'Verdichterstarts', Unit: 'Starts' },
        { ValueId: 6, Name: 'EnergyValue', Unit: 'Wh;kWh' },
        { ValueId: 0, Name: 'Container' },
        { ValueId: 4, Name: 'Duplikat' }
      ] }]
    }]
  }, { EnergyValue: 'Energiemenge' });
  assert.equal(result.length, 3);
  assert.equal(result[0].name, 'Vorlauftemperatur');
  assert.equal(result[0].unit, '°C');
  assert.equal(result[0].bundleId, 99);
  assert.equal(result[1].bundleId, 88);
  assert.equal(result[2].name, 'Energiemenge');
  assert.equal(result[2].unit, 'kWh');
});

test('preserves real Wolf telemetry and configuration labels for analytics matching', () => {
  const names = [
    'Leistungsaufnahme (WP + EHZ)',
    'Verdichterstarts',
    'Betriebsstunden Verdichter',
    'WP110 Wertigkeit der S0-Impulse CHA',
    'WP111 Wertigkeit der S0-Impulse Einspeisezähler',
    'WP121 Verdichter max. Starts pro Stunde',
    'Außentemperatur',
    'Gemittelte Außentemperatur',
    'Normaußentemperatur Heizkurve',
    'A15 Korrektur Außentemperatur',
    'WP053 Aussentemp. Freigabe Kühlbetrieb',
    'Vorlauftemperatur',
    'KF Kesseltemperatur',
    'Vorlauftemperatur Heizkurve',
    'WP045 Vorlauftemperatur für Poolbetrieb',
    'WP054 Min. Vorlauftemperatur für Kühlbetrieb',
    'RL Rücklauffühler',
    'Korrektur T_Rücklauf'
  ];
  const descriptors = names.map((name, index) => ({
    ValueId: index + 1, ParameterId: index + 101, Name: name, Unit: '°C', BundleId: 500
  }));
  const result = extractParameterDescriptors({
    MenuItems: [{ Name: 'Heizgerät', TabViews: [{ Name: 'Status', BundleId: 500, ParameterDescriptors: descriptors }] }]
  }, {});
  assert.deepEqual(result.map((parameter) => parameter.name), names);
});

test('performs OIDC PKCE, one portal session, expert login, and session keepalive', async (t) => {
  const calls = [];
  let oauthState;
  let expertResponse = { IsProfessional: true };
  const fetchFn = async (input, options = {}) => {
    const url = String(input);
    const method = options.method ?? 'GET';
    calls.push({ url, method, body: options.body, headers: options.headers });
    if (url.includes('/idsrv/connect/authorize?') && method === 'GET') {
      const authorizeUrl = new URL(url);
      oauthState = authorizeUrl.searchParams.get('state');
      const returnUrl = `/idsrv/connect/authorize/callback?${authorizeUrl.searchParams.toString()}`;
      const login = new URL('/idsrv/Account/Login', 'https://www.wolf-smartset.com');
      login.searchParams.set('ReturnUrl', returnUrl);
      return reply(302, '', { location: login.href }, url);
    }
    if (url.includes('/Account/Login') && method === 'GET') {
      assert.match(options.headers.get('Accept-Language'), /de-DE/);
      assert.ok(options.headers.get('User-Agent'));
      return reply(200, '<input name="__RequestVerificationToken" value="anti-token">', {
        'set-cookie': 'portal-session=kept; Path=/; Secure'
      }, url);
    }
    if (url.includes('/Account/Login') && method === 'POST') {
      return reply(302, '', { location: `https://www.wolf-smartset.com/idsrv/connect/authorize/callback?state=${oauthState}` }, url);
    }
    if (url.includes('/idsrv/connect/authorize/callback?')) {
      return reply(302, '', { location: `https://www.wolf-smartset.com/signin-callback.html?code=auth-code&state=${oauthState}` }, url);
    }
    if (url.endsWith('/connect/token')) return reply(200, { access_token: 'access-token', expires_in: 3600 }, {}, url);
    if (url.endsWith('/api/portal/CreateSession2')) return reply(200, { BrowserSessionId: 42 }, {}, url);
    if (url.includes('/api/portal/ExpertLogin')) return reply(200, expertResponse, {}, url);
    if (url.endsWith('/js/localized-text/text.culture.de.js')) {
      return reply(200, 'wb.addTranslation("de", { messages: { "Outside": "Außentemperatur" } });', {}, url);
    }
    if (url.endsWith('/api/portal/GetSystemList')) return reply(200, [{ Id: 12345, GatewayId: 12, Name: 'Heizgerät' }], {}, url);
    if (url.includes('/api/portal/GetGuiDescriptionForGateway')) {
      return reply(200, { ParameterDescriptors: [
        { ValueId: 7, ParameterId: 17, Name: 'Outside', Unit: '°C', BundleId: 1000 },
        { ValueId: 8, ParameterId: 18, Name: 'Wärmemenge', Unit: 'Wh;kWh', BundleId: 1000 },
        { ValueId: 0, Name: 'Container', BundleId: 1000 }
      ] }, {}, url);
    }
    if (url.endsWith('/api/portal/UpdateSession')) return reply(200, {}, {}, url);
    if (url.endsWith('/api/portal/GetParameterValues')) {
      const request = JSON.parse(options.body);
      assert.deepEqual(request.ValueIdList, [7, 8]);
      return reply(200, { Values: [
        { ValueId: 7, Value: 9.5, State: 'ok' },
        { ValueId: 8, Value: 1500, State: 'ok' }
      ], LastAccess: request.LastAccess ?? 10 }, {}, url);
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };
  const client = new WolfSmartsetClient({
    username: 'owner@example.test', password: 'not-logged', expertPin: '1111',
    systemId: 12345, fetchFn
  });
  client.cookies.set('stale-cookie', 'wrong');
  const first = await client.collect();
  assert.equal(first.values[0].value, 9.5);
  assert.equal(first.values.find((value) => value.id === '8').value, 1.5);
  assert.equal(first.parameters.find((parameter) => parameter.id === '7').name, 'Außentemperatur');
  assert.equal(first.diagnostics.expertLogin, 'success');
  assert.equal(first.diagnostics.expertLoginMessage, 'Profi-Zugang aktiv');
  assert.equal(first.diagnostics.systemCount, 1);
  assert.equal(client.sessionId, 42);
  const form = new URLSearchParams(calls.find((call) => call.method === 'POST' && call.url.includes('/Account/Login')).body);
  assert.equal(form.get('__RequestVerificationToken'), 'anti-token');
  assert.match(calls.find((call) => call.method === 'POST' && call.url.includes('/Account/Login')).headers.get('Cookie'), /portal-session=kept/);
  const authorizeUrl = new URL(calls.find((call) => call.method === 'GET' && call.url.includes('/idsrv/connect/authorize?')).url);
  assert.equal(authorizeUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorizeUrl.searchParams.get('client_id'), 'smartset.web');
  assert.equal(authorizeUrl.searchParams.get('redirect_uri'), 'https://www.wolf-smartset.com/signin-callback.html');
  assert.equal(authorizeUrl.searchParams.get('response_type'), 'code');
  assert.equal(authorizeUrl.searchParams.get('scope'), 'openid profile api role');
  assert.equal(authorizeUrl.searchParams.get('response_mode'), 'query');
  assert.equal(authorizeUrl.searchParams.get('lang'), 'de-DE');
  assert.ok(authorizeUrl.searchParams.get('code_challenge'));
  assert.equal(authorizeUrl.searchParams.has('ReturnUrl'), false);
  const loginPost = calls.find((call) => call.method === 'POST' && call.url.includes('/Account/Login'));
  const loginGet = calls.find((call) => call.method === 'GET' && call.url.includes('/Account/Login'));
  assert.equal(loginPost.url, loginGet.url);
  assert.match(new URL(loginGet.url).searchParams.get('ReturnUrl'), /^\/idsrv\/connect\/authorize\/callback\?/);
  assert.equal(loginPost.headers.get('Origin'), 'https://www.wolf-smartset.com');
  assert.equal(loginPost.headers.get('Referer'), loginGet.url);
  assert.equal(loginPost.headers.get('Accept'), 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8');
  assert.equal(loginPost.headers.get('Accept-Language'), 'de-DE,de;q=0.9,en;q=0.8');
  assert.equal(loginPost.headers.get('Sec-Fetch-Dest'), 'document');
  assert.equal(loginPost.headers.get('Sec-Fetch-Mode'), 'navigate');
  assert.equal(loginPost.headers.get('Sec-Fetch-Site'), 'same-origin');
  assert.equal(loginPost.headers.get('Sec-Fetch-User'), '?1');
  assert.equal(loginPost.headers.get('Content-Type'), 'application/x-www-form-urlencoded');
  assert.ok(loginPost.headers.get('User-Agent'));
  assert.equal(typeof loginPost.body, 'string');
  assert.equal(new URL(loginPost.url).search, new URL(loginGet.url).search);
  const callbackGet = calls.find((call) => call.method === 'GET' && call.url.includes('/idsrv/connect/authorize/callback?'));
  assert.ok(callbackGet);
  assert.ok(callbackGet.headers.get('User-Agent'));
  assert.equal(callbackGet.headers.get('Accept-Language'), 'de-DE,de;q=0.9,en;q=0.8');
  const tokenRequest = calls.find((call) => call.url.endsWith('/connect/token'));
  assert.equal(tokenRequest.headers.get('Sec-Fetch-Site'), 'same-origin');
  const sessionRequest = calls.find((call) => call.url.endsWith('/api/portal/CreateSession2'));
  assert.equal(sessionRequest.headers.get('Authorization'), 'Bearer access-token');
  const expertLogin = calls.find((call) => call.url.includes('/api/portal/ExpertLogin'));
  assert.equal(new URL(expertLogin.url).searchParams.get('Password'), '1111');
  const firstRead = JSON.parse(calls.find((call) => call.url.endsWith('/api/portal/GetParameterValues')).body);
  assert.equal(firstRead.GuiIdChanged, true);
  assert.equal(firstRead.SessionId, 42);
  await client.collect();
  const reads = calls.filter((call) => call.url.endsWith('/api/portal/GetParameterValues'));
  assert.equal(JSON.parse(reads[1].body).GuiIdChanged, true);
  assert.equal(JSON.parse(reads[1].body).LastAccess, null);
  client.lastSessionUpdate -= 61000;
  await client.collect();
  assert.equal(calls.filter((call) => call.url.endsWith('/api/portal/CreateSession2')).length, 1);
  assert.equal(calls.filter((call) => call.url.endsWith('/api/portal/UpdateSession')).length, 1);
  await client.collect();
  const lastRead = JSON.parse(calls.filter((call) => call.url.endsWith('/api/portal/GetParameterValues')).at(-1).body);
  assert.equal(lastRead.GuiIdChanged, true);
  assert.equal(lastRead.LastAccess, null);
  expertResponse = { IsProfessional: false };
  await client.authenticate();
  assert.equal(client.expertLoginStatus, 'success');
  assert.equal(client.expertLoginMessage, 'Fachmann-Zugang (PIN) aktiv');
  const pinResult = await client.collect();
  assert.equal(pinResult.diagnostics.expertLogin, 'success');
  assert.equal(pinResult.diagnostics.expertLoginMessage, 'Fachmann-Zugang (PIN) aktiv');
  expertResponse = { ErrorCode: 'INVALID_PIN', ErrorMessage: 'Fachmann-PIN ungültig.' };
  await client.authenticate();
  assert.equal(client.expertLoginStatus, 'failed');
  assert.equal(client.expertLoginMessage, 'Fachmann-PIN ungültig.');

  expertResponse = { IsProfessional: false };
  for (const rejectToken of [false, true]) {
    await t.test(rejectToken ? 'reauthenticates after UpdateSession 400 and CreateSession2 401'
      : 'recovers from UpdateSession 400 with the existing token', async () => {
      const endpoints = [];
      client.lastSessionUpdate -= 900000;
      client.lastValuesById.set('stale', { id: 'stale', value: 999 });
      client.fetchFn = async (input, options) => {
        const endpoint = new URL(input).pathname.split('/').at(-1);
        endpoints.push(endpoint);
        if (endpoint === 'UpdateSession') return reply(400, {});
        if (endpoint === 'CreateSession2') {
          assert.equal(options.headers.get('Authorization'), 'Bearer access-token');
          if (rejectToken && endpoints.length === 2) return reply(401, {});
          return reply(200, { BrowserSessionId: 99 });
        }
        if (endpoint === 'GetParameterValues') {
          const body = JSON.parse(options.body);
          assert.equal(body.SessionId, 99);
          assert.equal(body.GuiIdChanged, true);
          assert.equal(body.LastAccess, null);
        }
        return fetchFn(input, options);
      };
      const result = await client.collect();
      assert.deepEqual(endpoints.slice(0, 2), ['UpdateSession', 'CreateSession2']);
      assert.equal(endpoints.filter((name) => name === 'token').length, Number(rejectToken));
      assert.deepEqual(endpoints.slice(-3), ['CreateSession2', 'ExpertLogin', 'GetParameterValues']);
      assert.equal(result.diagnostics.expertLogin, 'success');
      assert.deepEqual(result.values.map(({ id }) => id), ['7', '8']);
    });
  }
});

test('refreshes both live bundles every minute and settings only every 15 minutes', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const client = new WolfSmartsetClient({ fetchFn: async (input, options) => {
    if (String(input).endsWith('/UpdateSession')) return reply(200, {});
    if (String(input).endsWith('/CreateSession2')) return reply(200, { BrowserSessionId: 1 });
    if (String(input).includes('/ExpertLogin?')) return reply(200, { IsProfessional: true });
    assert.ok(String(input).endsWith('/GetParameterValues'));
    const body = JSON.parse(options.body);
    calls.push(body);
    assert.equal(body.GuiIdChanged, true);
    assert.equal(body.LastAccess, null);
    return reply(200, { LastAccess: 123, Values: body.ValueIdList.map((ValueId) => ({ ValueId, Value: now })) });
  } });
  Object.assign(client, {
    system: { Id: 1, GatewayId: 2 }, accessToken: 'valid', tokenExpiresAt: now + 3600000,
    sessionId: 1, lastSessionUpdate: now,
    parameters: [
      { id: '1', name: 'Verdichterfrequenz', bundleId: 21 },
      { id: '2', name: 'Leistungsaufnahme (WP + EHZ)', bundleId: 21 },
      { id: '3', name: 'Heizleistung', bundleId: 42, tab: '422_Einstellungen und Anzeigen' },
      { id: '4', name: 'Verdichterstarts', bundleId: 42 },
      { id: '5', name: 'WP010 Soll-Spreizung', bundleId: 63 },
      { id: '6', name: 'WP011 Hysterese Heizbetrieb', bundleId: 63 },
      { id: '7', name: 'A15 Korrektur Außentemperatur', bundleId: 84 },
      { id: '8', name: 'ISM Softwareversion', bundleId: 105, tab: '493_ISM' },
      { id: '9', name: 'Mo', bundleId: 126, tab: 'Mo' }
    ]
  });
  const first = await client.collect();
  assert.equal(first.values.length, 9);
  assert.deepEqual(calls.map(({ BundleId }) => BundleId), [63, 84, 105, 126, 21, 42]);
  const settingsValue = first.values.find(({ id }) => id === '5').value;
  for (let minute = 1; minute <= 15; minute++) {
    now += 60000;
    calls.length = 0;
    const result = await client.collect();
    assert.deepEqual(calls.map(({ BundleId }) => BundleId),
      minute < 15 ? [21, 42] : [63, 84, 105, 126, 21, 42]);
    assert.equal(result.values.find(({ id }) => id === '1').value, now);
    assert.equal(result.values.find(({ id }) => id === '3').value, now);
    assert.equal(result.values.find(({ id }) => id === '5').value, minute < 15 ? settingsValue : now);
  }
  // A new portal session must fetch settings again, even before the next 15-minute boundary.
  await client.createPortalSession();
  calls.length = 0;
  await client.collect();
  assert.equal(calls.length, 6);
});

test('keeps unknown and mixed bundles live, and falls back to all bundles if none classify as live', async () => {
  for (const parameters of [
    [{ id: '1', name: 'Unknown sensor', bundleId: 12 }, { id: '2', name: 'Firmware', bundleId: 12 }],
    [{ id: '1', name: 'Außentemperatur', bundleId: 12, tab: '422_Einstellungen und Anzeigen' },
      { id: '2', name: 'Firmware', bundleId: 12, tab: '422_Einstellungen und Anzeigen' }],
    [{ id: '1', name: 'WP010 Soll-Spreizung', bundleId: 12 }, { id: '2', name: 'Firmware', bundleId: 34 }]
  ]) {
    const calls = [];
    const client = new WolfSmartsetClient({});
    client.system = { Id: 1, GatewayId: 2 };
    client.parameters = parameters;
    client.portal = async (_, { body }) => {
      calls.push(body.BundleId);
      return { Values: body.ValueIdList.map((ValueId) => ({ ValueId, Value: 1 })) };
    };
    await client.collectSession();
    calls.length = 0;
    await client.collectSession();
    assert.deepEqual(calls, [...new Set(parameters.map(({ bundleId }) => bundleId))]);
  }
});

test('does not hide live bundle failures behind skipped static bundles', async () => {
  const client = new WolfSmartsetClient({});
  client.system = { Id: 1, GatewayId: 2 };
  client.parameters = [
    { id: '1', name: 'Heizleistung', bundleId: 12 },
    { id: '2', name: 'Firmware', bundleId: 34 }
  ];
  client.portal = async (_, { body }) => ({ Values: [{ ValueId: body.ValueIdList[0], Value: 1 }] });
  await client.collectSession();
  client.portal = async () => { throw new WolfHttpError('Unavailable', 503); };
  await assert.rejects(client.collectSession(), /Unavailable/);
});

test('retries metadata or all rejected bundles once, never rate limits or partial failures', async () => {
  for (const [endpoint, status, retries] of [
    ['GetSystemList', 401, 1], ['GetGuiDescriptionForGateway', 403, 1],
    ['GetParameterValues', 400, 1], ['GetParameterValues', 429, 0], ['UpdateSession', 429, 0]
  ]) {
    let attempts = 0;
    const client = new WolfSmartsetClient({ fetchFn: async (input) => {
      const name = new URL(input).pathname.split('/').at(-1);
      if (name === endpoint) {
        attempts++;
        return reply(status, {});
      }
      if (name === 'GetSystemList') return reply(200, [{ Id: 1, GatewayId: 2 }]);
      if (name === 'GetGuiDescriptionForGateway') return reply(200, { ParameterDescriptors: [
        { ValueId: 1, Name: 'A', BundleId: 1 }, { ValueId: 2, Name: 'B', BundleId: 2 }
      ] });
      throw new Error(`Unexpected endpoint: ${name}`);
    } });
    Object.assign(client, { accessToken: 'valid', tokenExpiresAt: Date.now() + 3600000,
      sessionId: 1, lastSessionUpdate: endpoint === 'UpdateSession' ? 0 : Date.now(), localization: {} });
    let logins = 0;
    client.authenticate = async () => {
      assert.equal(client.sessionId, null);
      logins++;
      client.sessionId = 2;
    };
    await assert.rejects(client.collect(), { message: `Wolf Smartset antwortet mit HTTP ${status} (${endpoint}).` });
    assert.equal(logins, retries);
    assert.equal(attempts, status === 400 ? 4 : retries + 1);
  }
});

test('surfaces Wolf rate limiting for collector backoff', async () => {
  const client = new WolfSmartsetClient({
    username: 'user', password: 'secret', fetchFn: async () => reply(429, 'slow down')
  });
  client.accessToken = 'token';
  client.tokenExpiresAt = Date.now() + 3600000;
  client.sessionId = 1;
  await assert.rejects(client.portal('api/portal/GetSystemList'), (error) =>
    error instanceof WolfHttpError && error.status === 429);
});

test('keeps standard readings when ExpertLogin and an individual bundle fail', async () => {
  let oauthState;
  const fetchFn = async (input, options = {}) => {
    const url = String(input);
    const method = options.method ?? 'GET';
    if (url.includes('/idsrv/connect/authorize?') && method === 'GET') {
      const authorizeUrl = new URL(url);
      oauthState = authorizeUrl.searchParams.get('state');
      const returnUrl = `/idsrv/connect/authorize/callback?${authorizeUrl.searchParams.toString()}`;
      const login = new URL('/idsrv/Account/Login', 'https://www.wolf-smartset.com');
      login.searchParams.set('ReturnUrl', returnUrl);
      return reply(302, '', { location: login.href }, url);
    }
    if (url.includes('/Account/Login') && method === 'GET') {
      return reply(200, '<input name="__RequestVerificationToken" value="token">', {}, url);
    }
    if (url.includes('/Account/Login') && method === 'POST') {
      return reply(302, '', { location: `https://www.wolf-smartset.com/idsrv/connect/authorize/callback?state=${oauthState}` }, url);
    }
    if (url.includes('/idsrv/connect/authorize/callback?')) {
      return reply(302, '', { location: `https://www.wolf-smartset.com/signin-callback.html?code=ok&state=${oauthState}` }, url);
    }
    if (url.endsWith('/connect/token')) return reply(200, { access_token: 'token', expires_in: 3600 }, {}, url);
    if (url.endsWith('/api/portal/CreateSession2')) return reply(200, { BrowserSessionId: 3 }, {}, url);
    if (url.includes('/api/portal/ExpertLogin')) return reply(403, { error: 'expert denied' }, {}, url);
    if (url.endsWith('/api/portal/GetSystemList')) return reply(200, [{ Id: 12345, GatewayId: 12, Name: 'System' }], {}, url);
    if (url.endsWith('/js/localized-text/text.culture.de.js')) {
      return reply(200, 'wb.addTranslation("de", { messages: {} });', {}, url);
    }
    if (url.includes('/api/portal/GetGuiDescriptionForGateway')) {
      return reply(200, { ParameterDescriptors: [
        { ValueId: 1, Name: 'Normal', BundleId: 1000 },
        { ValueId: 2, Name: 'Other', BundleId: 2000 }
      ] }, {}, url);
    }
    if (url.endsWith('/api/portal/GetParameterValues')) {
      const { BundleId } = JSON.parse(options.body);
      return BundleId === 1000
        ? reply(200, { Values: [{ ValueId: 1, Value: 20 }] }, {}, url)
        : reply(403, { error: 'bundle unavailable' }, {}, url);
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };
  const client = new WolfSmartsetClient({ username: 'user', password: 'secret', systemId: 12345, fetchFn });
  const result = await client.collect();
  assert.equal(result.values.length, 1);
  assert.equal(result.values[0].value, 20);
  assert.equal(result.diagnostics.expertLogin, 'failed');
  assert.match(result.diagnostics.expertLoginMessage, /HTTP 403/);
  assert.doesNotMatch(result.diagnostics.expertLoginMessage, /Password|1111/);
  assert.deepEqual(result.diagnostics.bundleErrors.length, 1);
  assert.match(result.diagnostics.bundleErrors[0], /Bundle 2000/);
});

test('rejects passwords longer than the Smartset login field before sending requests', async () => {
  let requests = 0;
  const client = new WolfSmartsetClient({
    username: 'user', password: 'x'.repeat(31),
    fetchFn: async () => { requests += 1; return reply(200, ''); }
  });
  await assert.rejects(client.authenticate(), /höchstens 30 Zeichen/);
  assert.equal(requests, 0);
});
