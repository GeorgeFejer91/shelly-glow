/* Pure helpers shared by the UI and the tests. No DOM here. */

export const clamp = (value, min, max) => Math.min(max, Math.max(min, Number(value)));

export const round = (value) => Math.round(Number(value) || 0);

export function normalizeHost(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new Error('Enter the bulb address first.');

  let candidate = raw;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = `http://${candidate}`;

  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error('That does not look like a valid address. Try something like 192.168.1.82.');
  }

  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) {
    throw new Error('Use a local IP address or hostname, optionally starting with http://.');
  }
  if (!url.hostname || url.hostname === '') {
    throw new Error('That address is missing a hostname.');
  }

  const secure = url.protocol === 'https:' || url.protocol === 'wss:';
  const httpProtocol = secure ? 'https:' : 'http:';
  const wsProtocol = secure ? 'wss:' : 'ws:';
  const isDefaultPort = (secure && url.port === '443') || (!secure && url.port === '80');
  const authority = `${url.hostname}${url.port && !isDefaultPort ? `:${url.port}` : ''}`;

  return {
    host: authority,
    httpBase: `${httpProtocol}//${authority}`,
    wsUrl: `${wsProtocol}//${authority}/rpc`,
    deviceUrl: `${httpProtocol}//${authority}/`,
    secure,
  };
}

export function rgbToHex(rgb) {
  const [r, g, b] = (Array.isArray(rgb) ? rgb : [0, 0, 0]).map((v) => clamp(round(v), 0, 255));
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`.toUpperCase();
}

export function hexToRgb(hex) {
  const value = String(hex ?? '').trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(value)) return null;
  return [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16));
}

export function rgbToCss(rgb, alpha = 1) {
  const [r, g, b] = (Array.isArray(rgb) ? rgb : [0, 0, 0]).map((v) => clamp(round(v), 0, 255));
  return alpha >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** h in [0,360), s and v in [0,1]. */
export function hsvToRgb(h, s, v = 1) {
  const hue = ((Number(h) % 360) + 360) % 360;
  const sat = clamp(s, 0, 1);
  const val = clamp(v, 0, 1);
  const c = val * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = val - c;
  let rp = 0, gp = 0, bp = 0;

  if (hue < 60) [rp, gp, bp] = [c, x, 0];
  else if (hue < 120) [rp, gp, bp] = [x, c, 0];
  else if (hue < 180) [rp, gp, bp] = [0, c, x];
  else if (hue < 240) [rp, gp, bp] = [0, x, c];
  else if (hue < 300) [rp, gp, bp] = [x, 0, c];
  else [rp, gp, bp] = [c, 0, x];

  return [rp + m, gp + m, bp + m].map((v2) => clamp(round(v2 * 255), 0, 255));
}

export function rgbToHsv(rgb) {
  const [r, g, b] = (Array.isArray(rgb) ? rgb : [0, 0, 0]).map((v) => clamp(Number(v), 0, 255) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let h = 0;

  if (delta !== 0) {
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
    h *= 60;
    if (h < 0) h += 360;
  }

  return [h, max === 0 ? 0 : delta / max, max];
}

export function colorName(rgb) {
  const [h, s] = rgbToHsv(rgb);
  if (s < 0.12) return 'Soft white';

  if (h < 14 || h >= 350) return 'Red';
  if (h < 30) return 'Coral';
  if (h < 45) return 'Amber';
  if (h < 62) return 'Yellow';
  if (h < 82) return 'Lime';
  if (h < 140) return 'Green';
  if (h < 162) return 'Mint';
  if (h < 182) return 'Teal';
  if (h < 202) return 'Cyan';
  if (h < 225) return 'Sky';
  if (h < 252) return 'Blue';
  if (h < 275) return 'Indigo';
  if (h < 300) return 'Violet';
  if (h < 330) return 'Magenta';
  return 'Pink';
}

export function temperatureName(kelvin) {
  const k = round(kelvin);
  if (k < 3000) return 'Candlelight';
  if (k < 3600) return 'Warm white';
  if (k < 4300) return 'Soft white';
  if (k < 5000) return 'Neutral white';
  if (k < 5800) return 'Daylight';
  return 'Cool daylight';
}

export function rssiLabel(rssi) {
  if (rssi == null || rssi === '' || !Number.isFinite(Number(rssi))) return '—';
  const value = Number(rssi);
  const quality = value >= -55 ? 'strong' : value >= -67 ? 'good' : value >= -75 ? 'fair' : 'weak';
  return `${Math.round(value)} dBm · ${quality}`;
}

export function normalizeLight(light) {
  if (!light || typeof light !== 'object') return null;
  const rgb = Array.isArray(light.rgb)
    ? [0, 1, 2].map((i) => clamp(round(light.rgb[i]), 0, 255))
    : null;
  return {
    on: Boolean(light.output),
    brightness: clamp(round(light.brightness ?? 100), 1, 100),
    mode: light.mode === 'cct' ? 'cct' : 'rgb',
    rgb: rgb ?? [255, 255, 255],
    ct: clamp(round(light.ct ?? 4000), 2700, 6500),
  };
}

export function extractStatus(fullStatus) {
  if (!fullStatus || typeof fullStatus !== 'object') return null;
  const light = fullStatus['rgbcct:0'] ?? fullStatus.rgbcct ?? null;
  return normalizeLight(light);
}

export function extractDeviceInfo(info) {
  if (!info || typeof info !== 'object') return null;
  return {
    id: info.id ?? null,
    name: info.name || 'Shelly Multicolor Bulb',
    model: info.model ?? 'S3RGBW-0A0EUB8',
    generation: info.gen ?? 3,
    firmware: info.ver ?? info.fw_id ?? '—',
    mac: info.mac ?? null,
    authEnabled: Boolean(info.auth_en),
  };
}

export function extractDiagnostics(fullStatus) {
  if (!fullStatus || typeof fullStatus !== 'object') return {};
  const wifi = fullStatus.wifi ?? {};
  const sys = fullStatus.sys ?? {};
  const cloud = fullStatus.cloud ?? {};
  return {
    rssi: Number.isFinite(Number(wifi.rssi)) ? Number(wifi.rssi) : null,
    ssid: wifi.ssid ?? null,
    ip: wifi.sta_ip ?? null,
    uptime: Number.isFinite(Number(sys.uptime)) ? Number(sys.uptime) : null,
    cloud: typeof cloud.connected === 'boolean' ? cloud.connected : null,
  };
}

export function buildSetParams(state, transition = 0) {
  const brightness = clamp(round(state.brightness), 1, 100);
  const params = {
    id: 0,
    on: Boolean(state.on),
    brightness,
    transition_duration: clamp(Number(transition) || 0, 0, 86_400),
  };

  if (state.mode === 'cct') {
    params.mode = 'cct';
    params.ct = clamp(round(state.ct), 2700, 6500);
  } else {
    params.mode = 'rgb';
    params.rgb = [0, 1, 2].map((i) => clamp(round(state.rgb?.[i] ?? 255), 0, 255));
  }
  return params;
}

export const DEFAULT_STATE = Object.freeze({
  on: false,
  brightness: 70,
  mode: 'rgb',
  rgb: [255, 166, 90],
  ct: 4000,
});

export const SCENES = Object.freeze([
  { id: 'candle', name: 'Candle', mode: 'rgb', rgb: [255, 147, 64], brightness: 32 },
  { id: 'warm', name: 'Warm', mode: 'cct', ct: 2700, brightness: 62 },
  { id: 'read', name: 'Read', mode: 'cct', ct: 4000, brightness: 100 },
  { id: 'focus', name: 'Focus', mode: 'cct', ct: 5800, brightness: 100 },
  { id: 'ocean', name: 'Ocean', mode: 'rgb', rgb: [0, 148, 255], brightness: 58 },
  { id: 'forest', name: 'Forest', mode: 'rgb', rgb: [56, 190, 105], brightness: 52 },
  { id: 'sunset', name: 'Sunset', mode: 'rgb', rgb: [255, 74, 46], brightness: 72 },
  { id: 'rose', name: 'Rose', mode: 'rgb', rgb: [255, 70, 162], brightness: 64 },
]);

/** Approximate black-body colour for a Kelvin temperature. */
export function kelvinToRgb(kelvin) {
  const temp = clamp(Number(kelvin) || 4000, 1000, 40000) / 100;
  let red;
  let green;
  let blue;

  if (temp <= 66) {
    red = 255;
    green = 99.4708025861 * Math.log(temp) - 161.1195681661;
    blue = temp <= 19 ? 0 : 138.5177312231 * Math.log(temp - 10) - 305.0447927307;
  } else {
    red = 329.698727446 * Math.pow(temp - 60, -0.1332047592);
    green = 288.1221695283 * Math.pow(temp - 60, -0.0755148492);
    blue = 255;
  }

  return [red, green, blue].map((v) => clamp(round(v), 0, 255));
}

export function lightRgb(state) {
  return state?.mode === 'cct' ? kelvinToRgb(state.ct) : (state?.rgb ?? [255, 255, 255]);
}
