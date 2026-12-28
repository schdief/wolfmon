import { timingSafeEqual } from 'node:crypto';

export function validWebhookToken(token, expected) {
  if (typeof token !== 'string' || !expected) return false;
  const supplied = Buffer.from(token);
  const stored = Buffer.from(expected);
  return supplied.length === stored.length && timingSafeEqual(supplied, stored);
}

function deviceId(value) {
  const id = String(value ?? '').trim();
  if (!/^[A-Za-z0-9:_-]{1,80}$/.test(id)) throw new Error('Ungültige Shelly-Geräte-ID.');
  return id;
}

export function shellyConfig(input, previous) {
  const cloudHost = String(input.cloudHost ?? '').trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/$/, '');
  if (cloudHost && !/^[a-z0-9-]+\.shelly\.cloud$/.test(cloudHost)) throw new Error('Shelly-Cloud-Host prüfen.');
  const devices = (input.devices ?? []).map((device) => ({
    id: deviceId(device.id), name: String(device.name ?? '').trim().slice(0, 80)
  }));
  if (devices.length > 20 || devices.some(({ name }) => !name) || new Set(devices.map((d) => d.id.toLowerCase())).size !== devices.length) {
    throw new Error('Bis zu 20 eindeutige Shelly-IDs mit Raumnamen angeben.');
  }
  const cloudAuthKey = cloudHost ? input.cloudAuthKey || (cloudHost === previous.cloudHost && previous.cloudAuthKey) : null;
  if (cloudHost && (!devices.length || typeof cloudAuthKey !== 'string' || !cloudAuthKey.trim())) {
    throw new Error('Shelly Cloud benötigt Schlüssel und Geräte-ID.');
  }
  return { ...previous, devices, cloudHost, cloudAuthKey };
}

function measurement(value, min, max) {
  if (value == null || value === '') return undefined;
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+(?:[.,]\d+)?$/.test(value))) {
    throw new Error('Ungültiger Shelly-Messwert.');
  }
  const number = Number(String(value).replace(',', '.'));
  if (!Number.isFinite(number) || number < min || number > max) throw new Error('Shelly-Messwert außerhalb des Bereichs.');
  return number;
}

export function shellyReading(input, devices = []) {
  const id = deviceId(input.id ?? input.device_id);
  const status = input.status ?? input;
  const normalizedId = id.toLowerCase();
  const mapped = devices.find((device) => device.id.toLowerCase() === normalizedId)
    ?? devices.find((device) => normalizedId.endsWith(`-${device.id.toLowerCase()}`));
  const blu = {};
  for (const [key, sensor] of Object.entries(status)) {
    if (/^temperature:\d+$/.test(key)) blu.temp ??= sensor?.tC ?? sensor?.value;
    if (/^humidity:\d+$/.test(key)) blu.hum ??= sensor?.rh ?? sensor?.value;
    if (/^battery:\d+$/.test(key)) blu.batt ??= sensor?.percent ?? sensor?.value;
    if (/^devicepower:\d+$/.test(key)) blu.batt ??= sensor?.battery?.percent;
    if (!key.startsWith('bthomesensor:') || !sensor) continue;
    const type = sensor.obj_id ?? sensor.object_id ?? input.settings?.[key]?.obj_id ?? sensor.type ?? sensor.name;
    if (sensor.temperature != null) blu.temp = sensor.temperature.value ?? sensor.temperature;
    if (sensor.humidity != null) blu.hum = sensor.humidity.value ?? sensor.humidity;
    if ([2, 69, 'temperature'].includes(type)) blu.temp = sensor.value;
    if ([3, 46, 'humidity'].includes(type)) blu.hum = sensor.value;
    if ([1, 'battery'].includes(type)) blu.batt = sensor.value;
  }
  const temperatureC = measurement(status.temp ?? status.tmp?.tC ?? status.tmp?.value ?? status['temperature:0']?.tC
    ?? status.temperature?.tC ?? status.temperature?.value ?? status.temperature ?? blu.temp, -60, 100);
  const humidityPct = measurement(status.hum?.value ?? status.hum?.rh ?? status.hum ?? status['humidity:0']?.rh
    ?? status.humidity?.rh ?? status.humidity?.value ?? status.humidity ?? blu.hum, 0, 100);
  const batteryPct = measurement(status.batt ?? status.bat?.value ?? status.bat?.percent ?? status['devicepower:0']?.battery?.percent
    ?? status.battery?.percent ?? status.battery?.value ?? blu.batt, 0, 100);
  if (temperatureC == null && humidityPct == null && batteryPct == null) {
    const keys = input.status && typeof input.status === 'object' && !Array.isArray(input.status)
      ? Object.keys(input.status).filter((key) => /^[a-z][a-z0-9_]{0,20}(?::\d{1,5})?$/i.test(key)
        && !/secret|password|token|key|auth|mac|serial|device.?id/i.test(key)).slice(0, 20)
      : [];
    throw new Error(`Shelly liefert keine Messwerte.${keys.length ? ` Statusfelder: ${keys.join(', ')}.` : ''}`);
  }
  return {
    source: 'shelly', roomId: (mapped?.id ?? id).toLowerCase(),
    roomName: mapped?.name || String(input.room ?? '').trim().slice(0, 80) || id,
    temperatureC, humidityPct, batteryPct
  };
}

export async function shellyCloud(config, fetchFn = fetch) {
  const { cloudHost, cloudAuthKey, devices } = shellyConfig(config, {});
  if (!cloudHost) throw new Error('Shelly Cloud nicht konfiguriert.');
  const url = new URL(`https://${cloudHost}/v2/devices/api/get`);
  url.searchParams.set('auth_key', cloudAuthKey);
  const response = await fetchFn(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: devices.map(({ id }) => id), select: ['status', 'settings'] }),
    redirect: 'error', signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error(`Shelly Cloud: HTTP ${response.status}.`);
  const body = await response.json();
  const payload = Array.isArray(body) ? body : body.data?.devices_status ?? body.data?.devices
    ?? body.data ?? body.devices_status ?? body.devices ?? body;
  const list = Array.isArray(payload) ? payload : payload && typeof payload === 'object'
    ? Object.entries(payload).filter(([id, value]) => devices.some((device) => device.id.toLowerCase() === id.toLowerCase())
      && value && typeof value === 'object' && !Array.isArray(value))
      .map(([id, value]) => ({ ...value, id })) : [];
  if (!Array.isArray(list) || !list.length) throw new Error('Keine Shelly-Geräte empfangen.');
  return list.map((item) => shellyReading(item, devices));
}
