import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchOpenMeteoHourly, geocodeLocation, parseOpenMeteoResponse } from '../src/server/open-meteo.js';

const response = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  async json() { return data; }
});

test('parses Open-Meteo hourly weather and radiation values', () => {
  const rows = parseOpenMeteoResponse({
    hourly: {
      time: ['2026-03-01T10:00', '2026-03-01T11:00'],
      temperature_2m: [4.5, 5],
      shortwave_radiation: [25, 180],
      sunshine_duration: [0, null],
      wind_speed_10m: [3.2, 4]
    }
  });
  assert.deepEqual(rows[0], {
    at: '2026-03-01T10:00:00.000Z',
    temperature: 4.5,
    shortwaveRadiation: 25,
    sunshineDuration: 0,
    windSpeed: 3.2
  });
  assert.equal(rows[1].sunshineDuration, null);
});

test('geocodes a city using the German Open-Meteo query first', async () => {
  const location = await geocodeLocation('Beispielstadt', async (input) => {
    const url = new URL(input);
    assert.equal(url.origin + url.pathname, 'https://geocoding-api.open-meteo.com/v1/search');
    assert.equal(url.searchParams.get('name'), 'Beispielstadt');
    assert.equal(url.searchParams.get('count'), '1');
    assert.equal(url.searchParams.get('language'), 'de');
    assert.equal(url.searchParams.get('countryCode'), 'DE');
    return response({ results: [{ name: 'Beispielstadt', admin1: 'Beispielland', country: 'Deutschland', latitude: 51.2, longitude: 7.3 }] });
  });
  assert.deepEqual(location, {
    label: 'Beispielstadt, Beispielland, Deutschland',
    latitude: 51.2,
    longitude: 7.3
  });
});

test('tries Zippopotam first for a leading-zero German postal code', async () => {
  const calls = [];
  const postalCode = '0'.repeat(5);
  const location = await geocodeLocation(postalCode, async (input) => {
    const url = new URL(input);
    calls.push(url.href);
    assert.equal(url.href, `https://api.zippopotam.us/de/${postalCode}`);
    return response({
      places: [{
        'place name': 'Beispielort',
        state: 'Beispielland',
        latitude: '51.05',
        longitude: '13.74'
      }]
    });
  });
  assert.deepEqual(location, {
    label: 'Beispielort, Beispielland, Deutschland',
    latitude: 51.05,
    longitude: 13.74
  });
  assert.equal(calls.length, 1);
});

test('falls back from a missing postal lookup to German Open-Meteo and Nominatim', async () => {
  const calls = [];
  const postalCode = '9'.repeat(5);
  const location = await geocodeLocation(postalCode, async (input, options) => {
    const url = new URL(input);
    calls.push({ url, options });
    if (url.hostname === 'api.zippopotam.us') return response(null, 404);
    if (url.hostname === 'geocoding-api.open-meteo.com') {
      assert.equal(url.searchParams.get('countryCode'), 'DE');
      return response({ results: [] });
    }
    assert.equal(url.origin + url.pathname, 'https://nominatim.openstreetmap.org/search');
    assert.equal(url.searchParams.get('postalcode'), postalCode);
    assert.equal(url.searchParams.get('country'), 'DE');
    assert.equal(url.searchParams.get('format'), 'json');
    assert.equal(url.searchParams.get('limit'), '1');
    assert.equal(options.headers['User-Agent'], 'wolfmon/1.0');
    return response([{ display_name: 'Beispielort, Deutschland', lat: '52.53', lon: '13.38' }]);
  });
  assert.deepEqual(location, {
    label: 'Beispielort, Deutschland',
    latitude: 52.53,
    longitude: 13.38
  });
  assert.deepEqual(calls.map(({ url }) => url.hostname), [
    'api.zippopotam.us',
    'geocoding-api.open-meteo.com',
    'nominatim.openstreetmap.org'
  ]);
});

test('retries a city query without German restriction when no German result exists', async () => {
  const calls = [];
  const location = await geocodeLocation('Beispielstadt', async (input) => {
    const url = new URL(input);
    calls.push(url.searchParams.get('countryCode'));
    return calls.length === 1
      ? response({ results: [] })
      : response({ results: [{ name: 'Beispielstadt', country: 'Beispielland', latitude: 40.7, longitude: -74 }] });
  });
  assert.deepEqual(calls, ['DE', null]);
  assert.deepEqual(location, {
    label: 'Beispielstadt, Beispielland',
    latitude: 40.7,
    longitude: -74
  });
});

test('uses archive for older history, forecast for the recent week, and filters to the selected interval', async () => {
  const calls = [];
  const fetchFn = async (input) => {
    const url = new URL(input);
    calls.push(url);
    const archive = url.hostname.startsWith('archive-api.');
    return response({
      hourly: {
        time: archive
          ? ['2026-03-02T11:00', '2026-03-02T12:00']
          : ['2026-03-03T00:00', '2026-03-03T01:00'],
        temperature_2m: archive ? [3, 4] : [5, 6],
        shortwave_radiation: [0, 100],
        sunshine_duration: [0, 1800],
        wind_speed_10m: [2, 3]
      }
    });
  };
  const rows = await fetchOpenMeteoHourly({
    latitude: 1, longitude: 2,
    from: '2026-03-02T12:00:00.000Z',
    to: '2026-03-03T01:00:00.000Z',
    now: new Date('2026-03-10T12:00:00.000Z'),
    fetchFn
  });
  assert.equal(calls.length, 2);
  assert.ok(calls.some((url) => url.hostname.startsWith('archive-api.')));
  assert.ok(calls.some((url) => url.hostname === 'api.open-meteo.com'));
  assert.deepEqual(rows.map((item) => item.at), [
    '2026-03-02T12:00:00.000Z',
    '2026-03-03T00:00:00.000Z',
    '2026-03-03T01:00:00.000Z'
  ]);
});
