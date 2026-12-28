const $ = (id) => document.getElementById(id);
const fmt = (value, unit) => Number.isFinite(value)
  ? `${value.toLocaleString('de-DE', { maximumFractionDigits: 1 })} ${unit}` : '–';

function text(tag, value) {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}

export function renderRooms(rooms) {
  for (const source of ['tado', 'shelly']) {
    const pill = $(`${source}-pill`);
    pill.dataset.rooms = String(rooms.filter((room) => room.source === source).length);
    updateSensorPill(source);
  }
  if (!rooms.length) {
    const hint = text('p', 'Tado oder Shelly in den Einstellungen verbinden, um hier Raumwerte zu sehen.');
    hint.className = 'setting-help';
    $('rooms').replaceChildren(hint);
    return;
  }
  $('rooms').replaceChildren(...rooms.map((room) => {
    const card = document.createElement('article');
    card.className = 'room';
    card.append(text('b', room.roomName), text('strong', fmt(room.temperatureC, '°C')));
    const detail = [`Feuchte ${fmt(room.humidityPct, '%')}`];
    if (room.source === 'tado') detail.unshift(`Soll ${fmt(room.targetTemperatureC, '°C')}`);
    else detail.push(`Batterie ${fmt(room.batteryPct, '%')}`);
    card.append(text('small', detail.join(' · ')));
    if (room.source === 'tado') {
      card.append(text('span', `Heizbedarf ${fmt(room.heatingDemandPct, '%')}`));
      if (room.heatingDemandPct !== null) {
        const demand = document.createElement('progress');
        demand.max = 100;
        demand.value = room.heatingDemandPct;
        demand.setAttribute('aria-label', `Heizbedarf ${room.roomName}`);
        card.append(demand);
      }
    }
    const avg = room.averages;
    const period = [fmt(avg.temperatureC, '°C')];
    if (avg.heatingDemandPct != null) period.push(`${fmt(avg.heatingDemandPct, '%')} Bedarf`);
    const stamp = new Date(room.sampledAt).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
    card.append(text('small', `Ø Zeitraum: ${period.join(' · ')}`),
      text('small', `${room.source === 'tado' ? 'Tado' : 'Shelly'} · ${stamp}`));
    return card;
  }));
}

function updateSensorPill(source) {
  const pill = $(`${source}-pill`);
  const status = pill.dataset.status ?? 'Aus';
  const count = Number(pill.dataset.rooms ?? 0);
  pill.textContent = status === 'Aus' || status === 'Webhook'
    ? status : `${status} · ${count} ${count === 1 ? 'Raum' : 'Räume'}`;
}

function webhookLinks(token) {
  const base = `${location.origin}/api/sensors/shelly/push?token=${token}`;
  const plus = base + '&id=${info.id}&temp=${status["temperature:0"].tC}&hum=${status["humidity:0"].rh}&batt=${status["devicepower:0"].battery.percent}';
  $('shelly-urls').replaceChildren(...[['Gen1 · report_url', base], ['Plus / Gen3 · Webhook', plus]].map(([name, url]) => {
    const label = text('label', name);
    label.className = 'setting-field';
    const input = document.createElement('input');
    input.readOnly = true;
    input.value = url;
    input.onclick = () => input.select();
    const copy = text('button', 'Kopieren');
    copy.type = 'button';
    copy.className = 'quiet-button';
    copy.onclick = async () => {
      input.focus();
      input.select();
      try {
        if (navigator.clipboard) await navigator.clipboard.writeText(url);
        else if (!document.execCommand('copy')) throw new Error();
        copy.textContent = 'Kopiert';
      } catch {
        copy.textContent = 'Markierte URL manuell kopieren';
      }
    };
    label.append(input, copy);
    return label;
  }));
}

export function sensorSettings(api, refresh) {
  let config;
  const interval = $('tado-interval');
  for (let n = 10; n <= 60; n++) interval.add(new Option(String(n), String(n)));
  async function load(fill = true) {
    try {
      config = await api('/api/sensors/config');
      const { tado, shelly, enabled } = config;
      $('tado-pill').dataset.status = tado.connected ? 'Verbunden' : 'Aus';
      $('shelly-pill').dataset.status = shelly.cloudConfigured ? 'Cloud' : shelly.webhookConfigured ? 'Webhook' : 'Aus';
      updateSensorPill('tado');
      updateSensorPill('shelly');
      $('sensor-note').textContent = enabled ? '' : 'Im Demo-Modus sind die Räume simuliert. Verbinden ist im Live-Modus möglich.';
      $('tado-settings').disabled = $('shelly-settings').disabled = !enabled;
      const quota = tado.quota;
      const status = [tado.connected ? 'Verbunden' : 'Nicht verbunden'];
      if (quota?.remaining != null) status.push(`${quota.remaining} Abrufe übrig`);
      if (quota?.resetAt) status.push(`Reset ${new Date(quota.resetAt).toLocaleString('de-DE')}`);
      if (quota?.pauseUntil > Date.now()) status.push('Pausiert');
      $('tado-info').textContent = [...status, tado.error].filter(Boolean).join(' · ');
      $('tado-start').hidden = tado.connected;
      if (tado.connected) $('tado-auth').hidden = true;
      $('tado-disconnect').hidden = $('tado-sync').hidden = !tado.connected;
      interval.value = String(tado.interval);
      $('shelly-info').textContent = [shelly.webhookConfigured ? 'Webhook aktiv' : 'Webhook nicht eingerichtet',
        shelly.cloudConfigured ? 'Cloud aktiv · alle 15 Minuten' : 'Cloud aus', shelly.error].filter(Boolean).join(' · ');
      if (fill) {
        $('shelly-host').value = shelly.cloudHost;
        $('shelly-devices').value = shelly.devices.map((device) => `${device.id} = ${device.name}`).join('\n');
        $('shelly-key').value = '';
      }
      $('shelly-key').placeholder = shelly.cloudConfigured ? 'Leer = gespeicherten Schlüssel behalten' : '';
    } catch (error) {
      $('sensor-note').textContent = error.message;
      $('tado-settings').disabled = $('shelly-settings').disabled = true;
    }
  }

  async function action(path, body = {}) {
    const source = path.split('/')[0];
    const message = $(`${source}-message`);
    const section = $(`${source}-settings`);
    section.disabled = true;
    message.textContent = 'Bitte warten …';
    try {
      const data = await api(`/api/sensors/${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      if (data.verificationUrl) {
        $('tado-link').href = data.verificationUrl;
        $('tado-code').textContent = `Code: ${data.userCode} · ${Math.ceil(data.expiresIn / 60)} Min. gültig`;
        $('tado-auth').hidden = false;
      }
      if (data.connected != null) $('tado-auth').hidden = true;
      if (path === 'shelly/webhook') webhookLinks(body.token);
      if (path === 'shelly/config') $('shelly-key').value = '';
      message.textContent = data.pending ? 'Freigabe steht aus. Nach einigen Sekunden erneut bestätigen.'
        : data.verificationUrl ? 'Link öffnen und bei Tado freigeben.' : 'Gespeichert.';
      if (!data.pending && !data.verificationUrl) await refresh();
    } catch (error) {
      message.textContent = error.message;
    } finally {
      await load(false);
    }
  }
  $('tado-start').onclick = () => action('tado/start');
  $('tado-poll').onclick = () => action('tado/poll');
  $('tado-disconnect').onclick = () => action('tado/disconnect');
  interval.onchange = () => action('tado/config', { interval: Number(interval.value) });
  $('tado-sync').onclick = () => action('tado/config', { interval: Number(interval.value), sync: true });
  $('shelly-webhook').onclick = () => {
    if (config.shelly.webhookConfigured && !confirm('Alle bisherigen Webhook-URLs ungültig machen?')) return;
    const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (n) => n.toString(16).padStart(2, '0')).join('');
    action('shelly/webhook', { token });
  };
  $('shelly-save').onclick = () => {
    const devices = $('shelly-devices').value.split('\n').filter((line) => line.trim()).map((line) => {
      const [id, ...name] = line.split('=');
      return { id, name: name.join('=') };
    });
    action('shelly/config', { devices, cloudHost: $('shelly-host').value, cloudAuthKey: $('shelly-key').value });
  };
  $('settings-dialog').addEventListener('close', () => {
    $('shelly-urls').replaceChildren();
    $('shelly-key').value = '';
  });
  return load;
}
