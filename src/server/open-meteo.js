const GEOCODING_URL = 'https://geocoding-api.open-meteo.com/v1/search';
const ZIPPOPOTAM_URL = 'https://api.zippopotam.us/de';
const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
const ARCHIVE_URL = 'https://archive-api.open-meteo.com/v1/archive';
const HOURLY_FIELDS = ['temperature_2m', 'shortwave_radiation', 'sunshine_duration', 'wind_speed_10m'];

const dayString = (date) => new Date(date).toISOString().slice(0, 10);
const parseUtcHour = (value) => new Date(/(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? value : `${value}Z`).toISOString();

function assertCoordinates(latitude, longitude) {
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error('Bitte gültige Breiten- und Längengrade eingeben.');
  }
}

async function jsonResponse(response, description) {
  if (!response.ok) throw new Error(`${description}: HTTP ${response.status}`);
  const data = await response.json();
  if (!data || typeof data !== 'object') throw new Error(`${description}: ungültige JSON-Antwort.`);
  return data;
}

async function tryGeocodingJson(fetchFn, url, description, options) {
  try {
    const response = await fetchFn(url, options);
    if (!response.ok) {
      return {
        data: null,
        failure: response.status === 404 ? null : `${description}: HTTP ${response.status}`
      };
    }
    const data = await response.json();
    if (!data || typeof data !== 'object') return { data: null, failure: `${description}: ungültige JSON-Antwort.` };
    return { data, failure: null };
  } catch (error) {
    return { data: null, failure: `${description}: ${error.message}` };
  }
}

function coordinate(value) {
  if (value == null || String(value).trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function openMeteoGeocodingUrl(name, countryCode) {
  const url = new URL(GEOCODING_URL);
  const params = new URLSearchParams({ name, count: '1', language: 'de', format: 'json' });
  if (countryCode) params.set('countryCode', countryCode);
  url.search = params.toString();
  return url;
}

function openMeteoLocation(data) {
  const result = data?.results?.[0];
  const latitude = coordinate(result?.latitude);
  const longitude = coordinate(result?.longitude);
  if (latitude === null || longitude === null) return null;
  return {
    label: [result.name, result.admin1, result.country].filter(Boolean).join(', '),
    latitude,
    longitude
  };
}

function postalLocation(data) {
  const place = data?.places?.[0];
  const latitude = coordinate(place?.latitude);
  const longitude = coordinate(place?.longitude);
  if (latitude === null || longitude === null) return null;
  return {
    label: [place['place name'], place.state, 'Deutschland'].filter(Boolean).join(', '),
    latitude,
    longitude
  };
}

function nominatimLocation(data) {
  const result = Array.isArray(data) ? data[0] : null;
  const latitude = coordinate(result?.lat);
  const longitude = coordinate(result?.lon);
  if (latitude === null || longitude === null) return null;
  return {
    label: result.display_name || 'Deutschland',
    latitude,
    longitude
  };
}

function geocodingError(name, failures) {
  if (failures.length) return new Error(`Geocodierung für „${name}“ nicht verfügbar: ${failures.join('; ')}`);
  return new Error(`Kein passender Ort für „${name}“ gefunden.`);
}

export async function geocodeLocation(query, fetchFn = fetch) {
  const name = String(query ?? '').trim();
  if (name.length < 2) throw new Error('Bitte einen Ort oder eine Postleitzahl eingeben.');

  const failures = [];
  if (/^\d{5}$/.test(name)) {
    const postalUrl = new URL(`${ZIPPOPOTAM_URL}/${name}`);
    const postalResponse = await tryGeocodingJson(fetchFn, postalUrl, 'Zippopotam Geocoding');
    const postalResult = postalLocation(postalResponse.data);
    if (postalResult) return postalResult;
    if (postalResponse.failure) failures.push(postalResponse.failure);

    const openMeteoResponse = await tryGeocodingJson(
      fetchFn, openMeteoGeocodingUrl(name, 'DE'), 'Open-Meteo Geocoding'
    );
    const openMeteoResult = openMeteoLocation(openMeteoResponse.data);
    if (openMeteoResult) return openMeteoResult;
    if (openMeteoResponse.failure) failures.push(openMeteoResponse.failure);

    const nominatimUrl = new URL(NOMINATIM_URL);
    nominatimUrl.search = new URLSearchParams({
      postalcode: name,
      country: 'DE',
      format: 'json',
      limit: '1'
    }).toString();
    const nominatimResponse = await tryGeocodingJson(fetchFn, nominatimUrl, 'Nominatim Geocoding', {
      headers: { 'User-Agent': 'wolfmon/1.0' }
    });
    const nominatimResult = nominatimLocation(nominatimResponse.data);
    if (nominatimResult) return nominatimResult;
    if (nominatimResponse.failure) failures.push(nominatimResponse.failure);
    throw geocodingError(name, failures);
  }

  const germanResponse = await tryGeocodingJson(
    fetchFn, openMeteoGeocodingUrl(name, 'DE'), 'Open-Meteo Geocoding'
  );
  const germanResult = openMeteoLocation(germanResponse.data);
  if (germanResult) return germanResult;
  if (germanResponse.failure) failures.push(germanResponse.failure);

  const internationalResponse = await tryGeocodingJson(
    fetchFn, openMeteoGeocodingUrl(name), 'Open-Meteo Geocoding'
  );
  const internationalResult = openMeteoLocation(internationalResponse.data);
  if (internationalResult) return internationalResult;
  if (internationalResponse.failure) failures.push(internationalResponse.failure);
  throw geocodingError(name, failures);
}

export function parseOpenMeteoResponse(data) {
  const hourly = data?.hourly;
  if (!Array.isArray(hourly?.time)) throw new Error('Open-Meteo lieferte keine Stundenwerte.');
  const fields = [
    ['temperature', 'temperature_2m'],
    ['shortwaveRadiation', 'shortwave_radiation'],
    ['sunshineDuration', 'sunshine_duration'],
    ['windSpeed', 'wind_speed_10m']
  ];
  return hourly.time.map((at, index) => Object.fromEntries([
    ['at', parseUtcHour(at)],
    ...fields.map(([key, field]) => {
      const value = hourly[field]?.[index];
      return [key, value != null && Number.isFinite(Number(value)) ? Number(value) : null];
    })
  ]));
}

async function requestHourly(fetchFn, base, latitude, longitude, start, end) {
  if (start > end) return [];
  const url = new URL(base);
  url.search = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    hourly: HOURLY_FIELDS.join(','),
    start_date: dayString(start),
    end_date: dayString(end),
    timezone: 'UTC'
  }).toString();
  const data = await jsonResponse(await fetchFn(url), 'Open-Meteo Wetterabruf');
  return parseOpenMeteoResponse(data);
}

export async function fetchOpenMeteoHourly({ latitude, longitude, from, to, fetchFn = fetch, now = new Date() }) {
  assertCoordinates(latitude, longitude);
  const fromMs = new Date(from).getTime();
  const toMs = new Date(to).getTime();
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) throw new Error('Ungültiger Wetterzeitraum.');
  const today = dayString(now);
  const todayStart = new Date(`${today}T00:00:00.000Z`).getTime();
  const recentForecastStart = todayStart - 7 * 86400000;
  const archiveEnd = recentForecastStart - 1;
  const archiveFrom = Math.min(toMs, archiveEnd);
  const archiveRows = fromMs <= archiveEnd
    ? await requestHourly(fetchFn, ARCHIVE_URL, latitude, longitude, fromMs, archiveFrom) : [];
  const forecastFrom = Math.max(fromMs, recentForecastStart);
  const forecastTo = Math.min(toMs, new Date(`${today}T23:59:59.999Z`).getTime() + 15 * 86400000);
  const forecastRows = forecastFrom <= forecastTo
    ? await requestHourly(fetchFn, FORECAST_URL, latitude, longitude, forecastFrom, forecastTo) : [];
  return [...archiveRows, ...forecastRows].filter((row) => {
    const at = new Date(row.at).getTime();
    return at >= fromMs && at <= toMs;
  }).sort((a, b) => a.at.localeCompare(b.at));
}

export async function weatherForRange({
  db, location, from, to, fetchFn = fetch, now = new Date(),
  readCache, writeCache
}) {
  if (!location) return [];
  const latitude = Number(location.latitude);
  const longitude = Number(location.longitude);
  assertCoordinates(latitude, longitude);
  const cached = readCache(db, latitude, longitude, from, to);
  const expectedHours = Math.max(1, Math.floor((new Date(to) - new Date(from)) / 3600000) + 1);
  if (cached.length >= expectedHours * 0.9) return cached;
  const fetched = await fetchOpenMeteoHourly({ latitude, longitude, from, to, fetchFn, now });
  writeCache(db, latitude, longitude, fetched);
  return readCache(db, latitude, longitude, from, to);
}
