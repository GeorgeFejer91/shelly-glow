import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSetParams,
  clamp,
  colorName,
  DEFAULT_STATE,
  extractDeviceInfo,
  extractDiagnostics,
  extractStatus,
  hexToRgb,
  hsvToRgb,
  kelvinToRgb,
  lightRgb,
  normalizeHost,
  normalizeLight,
  rgbToHex,
  rgbToHsv,
  round,
  rssiLabel,
  SCENES,
  temperatureName,
} from '../site/assets/lib.js';

test('clamp and round keep values in range', () => {
  assert.equal(clamp(120, 0, 100), 100);
  assert.equal(clamp(-4, 0, 100), 0);
  assert.equal(clamp('42', 0, 100), 42);
  assert.equal(round('3.6'), 4);
  assert.equal(round(null), 0);
});

test('normalizeHost accepts the ways people type a bulb address', () => {
  const bare = normalizeHost('192.168.1.82');
  assert.equal(bare.host, '192.168.1.82');
  assert.equal(bare.wsUrl, 'ws://192.168.1.82/rpc');
  assert.equal(bare.httpBase, 'http://192.168.1.82');
  assert.equal(bare.deviceUrl, 'http://192.168.1.82/');
  assert.equal(bare.secure, false);

  const withPort = normalizeHost('http://shelly-bulb.local:8080');
  assert.equal(withPort.host, 'shelly-bulb.local:8080');
  assert.equal(withPort.wsUrl, 'ws://shelly-bulb.local:8080/rpc');

  const secure = normalizeHost('https://192.168.1.82:443');
  assert.equal(secure.host, '192.168.1.82');
  assert.equal(secure.wsUrl, 'wss://192.168.1.82/rpc');
  assert.equal(secure.secure, true);

  assert.throws(() => normalizeHost(''), /address/i);
  assert.throws(() => normalizeHost('ftp://192.168.1.82'), /IP address|hostname/i);
  assert.throws(() => normalizeHost('http://'), /valid address|invalid|hostname/i);
});

test('hex and rgb conversions round-trip', () => {
  assert.equal(rgbToHex([255, 107, 107]), '#FF6B6B');
  assert.equal(rgbToHex([0, 0, 0]), '#000000');
  assert.deepEqual(hexToRgb('#ff6b6b'), [255, 107, 107]);
  assert.deepEqual(hexToRgb('FF6B6B'), [255, 107, 107]);
  assert.equal(hexToRgb('nope'), null);
  assert.equal(rgbToHex([300, -20, 12.6]), '#FF000D');
});

test('HSV conversion covers primaries and round-trips', () => {
  assert.deepEqual(hsvToRgb(0, 1, 1), [255, 0, 0]);
  assert.deepEqual(hsvToRgb(120, 1, 1), [0, 255, 0]);
  assert.deepEqual(hsvToRgb(240, 1, 1), [0, 0, 255]);
  assert.deepEqual(hsvToRgb(360, 0, 1), [255, 255, 255]);

  for (const rgb of [[255, 107, 107], [12, 200, 99], [0, 0, 0], [255, 255, 255], [30, 40, 60]]) {
    const [h, s, v] = rgbToHsv(rgb);
    assert.deepEqual(hsvToRgb(h, s, v), rgb);
  }
});

test('color and temperature names are sensible', () => {
  assert.equal(colorName([255, 0, 0]), 'Red');
  assert.equal(colorName([255, 150, 110]), 'Coral');
  assert.equal(colorName([255, 220, 0]), 'Yellow');
  assert.equal(colorName([0, 180, 40]), 'Green');
  assert.equal(colorName([0, 160, 255]), 'Sky');
  assert.equal(colorName([60, 60, 60]), 'Soft white');

  assert.equal(temperatureName(2700), 'Candlelight');
  assert.equal(temperatureName(3500), 'Warm white');
  assert.equal(temperatureName(4000), 'Soft white');
  assert.equal(temperatureName(4800), 'Neutral white');
  assert.equal(temperatureName(5600), 'Daylight');
  assert.equal(temperatureName(6500), 'Cool daylight');
});

test('normalizeLight clamps and falls back', () => {
  const parsed = normalizeLight({
    output: 1,
    brightness: 240,
    mode: 'cct',
    ct: 7000,
    rgb: [300, -2, 12.5],
  });
  assert.deepEqual(parsed, {
    on: true,
    brightness: 100,
    mode: 'cct',
    rgb: [255, 0, 13],
    ct: 6500,
  });

  assert.equal(normalizeLight(null), null);
  assert.equal(normalizeLight({ output: 0, brightness: 0 }).brightness, 1);
  assert.equal(normalizeLight({ mode: 'weird' }).mode, 'rgb');
});

test('status, device and diagnostics extractors understand Shelly shapes', () => {
  const full = {
    'rgbcct:0': { output: true, brightness: 62, mode: 'rgb', rgb: [255, 150, 84], ct: 3400 },
    wifi: { rssi: -61, ssid: 'Home', sta_ip: '192.168.1.82' },
    sys: { uptime: 100 },
    cloud: { connected: false },
  };
  const light = extractStatus(full);
  assert.equal(light.on, true);
  assert.equal(light.brightness, 62);
  assert.deepEqual(light.rgb, [255, 150, 84]);
  assert.equal(extractStatus({}), null);

  const info = extractDeviceInfo({
    id: 'x',
    name: 'Bulb',
    model: 'S3RGBW-0A0EUB8',
    gen: 3,
    ver: '1.0',
    mac: 'AA',
    auth_en: true,
  });
  assert.equal(info.name, 'Bulb');
  assert.equal(info.generation, 3);
  assert.equal(info.authEnabled, true);

  assert.deepEqual(extractDiagnostics(full), {
    rssi: -61,
    ssid: 'Home',
    ip: '192.168.1.82',
    uptime: 100,
    cloud: false,
  });
  assert.equal(rssiLabel(-50), '-50 dBm · strong');
  assert.equal(rssiLabel(null), '—');
});

test('buildSetParams sends the right RGBCCT payload', () => {
  const rgb = buildSetParams({
    on: true,
    brightness: 58.4,
    mode: 'rgb',
    rgb: [0, 148, 255],
    ct: 4000,
  }, 0.4);
  assert.deepEqual(rgb, {
    id: 0,
    on: true,
    brightness: 58,
    transition_duration: 0.4,
    mode: 'rgb',
    rgb: [0, 148, 255],
  });

  const cct = buildSetParams({
    on: false,
    brightness: 100,
    mode: 'cct',
    ct: 5800,
  }, 99_999);
  assert.deepEqual(cct, {
    id: 0,
    on: false,
    brightness: 100,
    transition_duration: 86_400,
    mode: 'cct',
    ct: 5800,
  });
});

test('kelvin approximation is warm at low end and cool at high end', () => {
  const warm = kelvinToRgb(2700);
  const cool = kelvinToRgb(10_000);
  const daylight = kelvinToRgb(6500);
  assert.ok(warm[0] > warm[2], 'warm light should be red-heavy');
  assert.ok(cool[2] > cool[0], 'cool light should be blue-heavy');
  assert.ok(daylight.every((channel) => channel >= 240), '6500 K should read as near-white');
  assert.deepEqual(lightRgb({ mode: 'cct', ct: 2700 }), warm);
  assert.deepEqual(lightRgb({ mode: 'rgb', rgb: [1, 2, 3] }), [1, 2, 3]);
});

test('defaults and scenes are valid', () => {
  assert.equal(DEFAULT_STATE.mode, 'rgb');
  assert.equal(SCENES.length, 8);
  for (const scene of SCENES) {
    assert.ok(scene.id && scene.name);
    assert.ok(scene.brightness >= 1 && scene.brightness <= 100);
    if (scene.mode === 'cct') assert.ok(scene.ct >= 2700 && scene.ct <= 6500);
    else assert.equal(scene.rgb.length, 3);
  }
});
