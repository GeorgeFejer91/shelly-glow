/* Glow — UI wiring for the local Shelly bulb controller. */

import {
  clamp,
  colorName,
  DEFAULT_STATE,
  hsvToRgb,
  kelvinToRgb,
  lightRgb,
  normalizeHost,
  rgbToHex,
  rgbToHsv,
  round,
  rssiLabel,
  SCENES,
  temperatureName,
} from './lib.js';
import {
  AuthFailedError,
  AuthRequiredError,
  ConnectionError,
  DemoClient,
  ShellyClient,
  ShellyError,
} from './shelly.js';

const STORAGE = {
  host: 'glow.host',
  autoConnect: 'glow.autoconnect',
  scenes: 'glow.scenes',
  password: 'glow.password',
};

const $ = (id) => document.getElementById(id);

const els = {
  ambient: $('ambient'),
  bulbStage: $('bulbStage'),
  statusPill: $('statusPill'),
  statusDot: $('statusDot'),
  statusText: $('statusText'),
  connectionDetail: $('connectionDetail'),
  powerButton: $('powerButton'),
  powerLabel: $('powerLabel'),
  brightnessLabel: $('brightnessLabel'),
  scenes: $('scenes'),
  colorWheel: $('colorWheel'),
  wheelMarker: $('wheelMarker'),
  colorTab: $('colorTab'),
  whiteTab: $('whiteTab'),
  segmented: document.querySelector('.segmented'),
  colorPanel: $('colorPanel'),
  whitePanel: $('whitePanel'),
  colorLine: $('colorLine'),
  colorSwatch: $('colorSwatch'),
  colorName: $('colorName'),
  colorValue: $('colorValue'),
  copyHex: $('copyHex'),
  brightnessRange: $('brightnessRange'),
  brightnessOutput: $('brightnessOutput'),
  tempRange: $('tempRange'),
  tempOutput: $('tempOutput'),
  tempVisual: $('tempVisual'),
  fadeSelect: $('fadeSelect'),
  saveScene: $('saveScene'),
  savedScenes: $('savedScenes'),
  commandStatus: $('commandStatus'),
  deviceButton: $('deviceButton'),
  connectDialog: $('connectDialog'),
  connectForm: $('connectForm'),
  connectClose: $('connectClose'),
  hostInput: $('hostInput'),
  passwordInput: $('passwordInput'),
  advancedDetails: $('advancedDetails'),
  connectError: $('connectError'),
  demoButton: $('demoButton'),
  connectButton: $('connectButton'),
  deviceDialog: $('deviceDialog'),
  deviceClose: $('deviceClose'),
  deviceName: $('deviceName'),
  deviceAddress: $('deviceAddress'),
  deviceModel: $('deviceModel'),
  deviceFirmware: $('deviceFirmware'),
  deviceSignal: $('deviceSignal'),
  deviceTransport: $('deviceTransport'),
  deviceLatency: $('deviceLatency'),
  openDeviceUi: $('openDeviceUi'),
  refreshDevice: $('refreshDevice'),
  disconnectButton: $('disconnectButton'),
  toast: $('toast'),
};

let client = null;
let connected = false;
let transport = 'none';
let state = { ...DEFAULT_STATE, rgb: [...DEFAULT_STATE.rgb] };
let device = null;
let diagnostics = null;
let savedScenes = loadSavedScenes();
let pendingConnect = false;
let commandTimerId = null;
let toastTimerId = null;
let draggingWheel = false;
let activeRange = null;
let wheelPointerId = null;

const command = {
  timer: null,
  inflight: false,
  dirty: false,
  transition: 0.4,
};

/* ---------------------------------------------------------------------------
   Small utilities
   ------------------------------------------------------------------------- */

function readSetting(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSetting(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* Storage can be unavailable in private modes. */
  }
}

function readSession(key) {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSession(key, value) {
  try {
    if (value == null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

function toRgbString(rgb) {
  const [r, g, b] = (Array.isArray(rgb) ? rgb : [255, 255, 255]).map((v) => clamp(round(v), 0, 255));
  return `${r}, ${g}, ${b}`;
}

function lightCssColor() {
  return rgbToHex(lightRgb(state));
}

function sceneColor(scene) {
  return rgbToHex(scene.mode === 'cct' ? kelvinToRgb(scene.ct) : scene.rgb);
}

function sceneKey(scene) {
  const mode = scene.mode === 'cct' ? 'cct' : 'rgb';
  const color = mode === 'cct'
    ? `ct:${clamp(round(scene.ct), 2700, 6500)}`
    : `rgb:${(scene.rgb || []).map((v) => clamp(round(v), 0, 255)).join(',')}`;
  return `${mode}|${color}|${clamp(round(scene.brightness), 1, 100)}`;
}

function currentTransportLabel() {
  if (transport === 'websocket') return 'WebSocket';
  if (transport === 'http') return 'HTTP';
  if (transport === 'demo') return 'Demo';
  return 'Offline';
}

function latencyText() {
  const latency = client?.latency;
  return Number.isFinite(latency) && latency > 0 ? `${latency} ms` : '—';
}

function isBusy() {
  return Boolean(command.inflight || command.timer || draggingWheel || activeRange);
}

function describeError(err) {
  if (err instanceof AuthRequiredError) {
    return err.message || 'This bulb has authentication enabled. Enter its password in Advanced.';
  }
  if (err instanceof AuthFailedError) {
    return err.message || 'The device password was not accepted.';
  }
  if (err instanceof ConnectionError) return err.message;
  if (err instanceof ShellyError) return err.message;
  return err?.message || 'Something went wrong talking to the bulb.';
}

/* ---------------------------------------------------------------------------
   Status, toast, command line
   ------------------------------------------------------------------------- */

function setStatus(kind, text, detail) {
  els.statusPill.dataset.state = kind;
  els.statusText.textContent = text;
  if (detail) {
    els.connectionDetail.textContent = detail;
    els.statusPill.title = detail;
  }
}

function setCommand(text, tone = '', hold = 0) {
  clearTimeout(commandTimerId);
  els.commandStatus.textContent = text;
  els.commandStatus.dataset.tone = tone;
  if (hold > 0) {
    commandTimerId = setTimeout(() => {
      els.commandStatus.textContent = 'Ready when you are.';
      delete els.commandStatus.dataset.tone;
    }, hold);
  }
}

function showToast(message, hold = 2600) {
  clearTimeout(toastTimerId);
  els.toast.textContent = message;
  els.toast.classList.add('is-visible');
  toastTimerId = setTimeout(() => {
    els.toast.classList.remove('is-visible');
  }, hold);
}

function showFormError(message) {
  els.connectError.textContent = message || '';
}

function setConnectLoading(loading) {
  els.connectButton.disabled = Boolean(loading);
  els.connectButton.classList.toggle('is-loading', Boolean(loading));
  els.demoButton.disabled = Boolean(loading);
}

/* ---------------------------------------------------------------------------
   Color wheel
   ------------------------------------------------------------------------- */

function paintWheel() {
  const canvas = els.colorWheel;
  if (!canvas || canvas.dataset.painted === 'true') return;
  const ctx = canvas.getContext('2d', { willReadFrequently: false });
  if (!ctx) return;
  const width = canvas.width;
  const height = canvas.height;
  const radius = width / 2;
  const image = ctx.createImageData(width, height);
  const data = image.data;

  for (let y = 0; y < height; y += 1) {
    const dy = (y + 0.5 - radius) / radius;
    for (let x = 0; x < width; x += 1) {
      const dx = (x + 0.5 - radius) / radius;
      const distance = Math.hypot(dx, dy);
      const saturation = Math.min(1, distance);
      let hue = (Math.atan2(dy, dx) * 180) / Math.PI;
      if (hue < 0) hue += 360;

      const value = 1;
      const chroma = value * saturation;
      const segment = hue / 60;
      const secondary = chroma * (1 - Math.abs((segment % 2) - 1));
      const match = value - chroma;
      let red = 0;
      let green = 0;
      let blue = 0;

      if (segment < 1) { red = chroma; green = secondary; }
      else if (segment < 2) { red = secondary; green = chroma; }
      else if (segment < 3) { green = chroma; blue = secondary; }
      else if (segment < 4) { green = secondary; blue = chroma; }
      else if (segment < 5) { red = secondary; blue = chroma; }
      else { red = chroma; blue = secondary; }

      const index = (y * width + x) * 4;
      data[index] = clamp(round((red + match) * 255), 0, 255);
      data[index + 1] = clamp(round((green + match) * 255), 0, 255);
      data[index + 2] = clamp(round((blue + match) * 255), 0, 255);
      data[index + 3] = 255;
    }
  }

  ctx.putImageData(image, 0, 0);

  // Soften the outer edge so the canvas does not show a hard pixel ring.
  ctx.globalCompositeOperation = 'destination-in';
  const edge = ctx.createRadialGradient(radius, radius, radius * 0.985, radius, radius, radius);
  edge.addColorStop(0, 'rgba(0,0,0,1)');
  edge.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = edge;
  ctx.beginPath();
  ctx.arc(radius, radius, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalCompositeOperation = 'source-over';

  canvas.dataset.painted = 'true';
}

function positionWheelMarker() {
  const [hue, saturation] = rgbToHsv(state.rgb);
  const angle = (hue * Math.PI) / 180;
  const radius = 50 * saturation;
  els.wheelMarker.style.left = `${50 + Math.cos(angle) * radius}%`;
  els.wheelMarker.style.top = `${50 + Math.sin(angle) * radius}%`;

  if (!draggingWheel) {
    els.colorWheel.setAttribute('aria-valuenow', String(round(hue)));
    els.colorWheel.setAttribute('aria-valuetext', `${colorName(state.rgb)} ${rgbToHex(state.rgb)}`);
  }
}

function pointFromEvent(event) {
  const rect = els.colorWheel.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const dx = event.clientX - cx;
  const dy = event.clientY - cy;
  const radius = rect.width / 2;
  const saturation = clamp(Math.hypot(dx, dy) / radius, 0, 1);
  let hue = (Math.atan2(dy, dx) * 180) / Math.PI;
  if (hue < 0) hue += 360;
  return { hue, saturation };
}

function updateFromWheel(event) {
  const { hue, saturation } = pointFromEvent(event);
  state.rgb = hsvToRgb(hue, saturation, 1);
  state.mode = 'rgb';
  state.on = true;
  if (!state.brightness) state.brightness = 70;
  render();
  queueCommand({ transition: 0 });
}

function beginWheel(event) {
  if (event.button != null && event.button !== 0) return;
  if (!client?.connected) {
    requireBulb();
    return;
  }
  event.preventDefault();
  draggingWheel = true;
  wheelPointerId = event.pointerId;
  els.colorWheel.setPointerCapture?.(event.pointerId);
  els.colorWheel.parentElement.classList.add('is-dragging');
  updateFromWheel(event);
}

function moveWheel(event) {
  if (!draggingWheel || event.pointerId !== wheelPointerId) return;
  event.preventDefault();
  updateFromWheel(event);
}

function endWheel(event) {
  if (!draggingWheel) return;
  if (event && event.pointerId != null && event.pointerId !== wheelPointerId) return;
  draggingWheel = false;
  wheelPointerId = null;
  els.colorWheel.parentElement.classList.remove('is-dragging');
  if (event) queueCommand({ immediate: true });
}

function wheelFromKeyboard(event) {
  const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home'];
  if (!keys.includes(event.key)) return;
  if (!client?.connected) {
    requireBulb();
    return;
  }
  event.preventDefault();
  let [hue, saturation] = rgbToHsv(state.rgb);
  const step = event.shiftKey ? 15 : 5;

  if (event.key === 'ArrowLeft') hue = (hue - step + 360) % 360;
  else if (event.key === 'ArrowRight') hue = (hue + step) % 360;
  else if (event.key === 'ArrowUp') saturation = clamp(saturation + 0.04, 0, 1);
  else if (event.key === 'ArrowDown') saturation = clamp(saturation - 0.04, 0, 1);
  else if (event.key === 'Home') saturation = 0;

  state.rgb = hsvToRgb(hue, saturation, 1);
  state.mode = 'rgb';
  state.on = true;
  render();
  queueCommand();
}

/* ---------------------------------------------------------------------------
   Rendering
   ------------------------------------------------------------------------- */

function applyGlowColor() {
  const rgb = lightRgb(state);
  const root = document.documentElement.style;
  root.setProperty('--glow-r', String(rgb[0]));
  root.setProperty('--glow-g', String(rgb[1]));
  root.setProperty('--glow-b', String(rgb[2]));
}

function renderBulb() {
  els.bulbStage.dataset.on = state.on ? 'true' : 'false';
  els.bulbStage.dataset.demo = transport === 'demo' ? 'true' : 'false';
  els.powerButton.setAttribute('aria-pressed', state.on ? 'true' : 'false');
  els.powerButton.setAttribute('aria-label', state.on ? 'Turn bulb off' : 'Turn bulb on');
  els.powerLabel.textContent = state.on ? 'On' : 'Off';
  els.brightnessLabel.textContent = state.on ? `${state.brightness}%` : '0%';
  document.title = state.on ? 'Glow · lights on' : 'Glow · lights off';
}

function renderMode() {
  const white = state.mode === 'cct';
  els.colorTab.classList.toggle('is-active', !white);
  els.whiteTab.classList.toggle('is-active', white);
  els.colorTab.setAttribute('aria-selected', white ? 'false' : 'true');
  els.whiteTab.setAttribute('aria-selected', white ? 'true' : 'false');
  els.colorTab.tabIndex = white ? -1 : 0;
  els.whiteTab.tabIndex = white ? 0 : -1;
  els.segmented.dataset.active = white ? 'white' : 'color';
  els.colorPanel.hidden = white;
  els.whitePanel.hidden = !white;
}

function renderColorLine() {
  const white = state.mode === 'cct';
  const rgb = white ? kelvinToRgb(state.ct) : state.rgb;
  els.colorSwatch.style.background = rgbToHex(rgb);
  els.colorName.textContent = white ? temperatureName(state.ct) : colorName(state.rgb);
  els.colorValue.textContent = white ? `${state.ct} K` : rgbToHex(state.rgb);
  els.copyHex.title = white ? 'Copy colour temperature' : 'Copy colour value';
  els.copyHex.setAttribute('aria-label', white ? 'Copy colour temperature' : 'Copy colour value');
}

function renderRanges() {
  if (activeRange !== 'brightness') els.brightnessRange.value = String(state.brightness);
  els.brightnessRange.setAttribute('aria-valuetext', `${state.brightness}%`);
  els.brightnessOutput.textContent = `${state.brightness}%`;

  if (activeRange !== 'temp') els.tempRange.value = String(state.ct);
  els.tempRange.setAttribute('aria-valuetext', `${state.ct} Kelvin`);
  els.tempOutput.textContent = `${state.ct} K`;
  els.tempVisual.style.setProperty('--temp-progress', String(((state.ct - 2700) / (6500 - 2700)) * 100));
}

function sceneMatches(scene) {
  if (!scene) return false;
  if ((scene.mode === 'cct' ? 'cct' : 'rgb') !== state.mode) return false;
  if (state.mode === 'cct') return round(scene.ct) === state.ct;
  const rgb = scene.rgb || [];
  return [0, 1, 2].every((i) => round(rgb[i]) === state.rgb[i]);
}

function renderScenes() {
  if (els.scenes.dataset.ready !== 'true') {
    for (const scene of SCENES) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'scene-card';
      button.dataset.sceneId = scene.id;
      button.setAttribute('aria-label', `${scene.name} scene`);

      const dot = document.createElement('span');
      dot.className = 'scene-dot';
      dot.style.background = sceneColor(scene);

      const name = document.createElement('span');
      name.className = 'scene-name';
      name.textContent = scene.name;

      button.append(dot, name);
      button.addEventListener('click', () => applyScene(scene));
      els.scenes.append(button);
    }
    els.scenes.dataset.ready = 'true';
  }

  const active = SCENES.find((scene) => sceneMatches(scene))?.id ?? null;
  for (const button of els.scenes.children) {
    button.classList.toggle('is-active', button.dataset.sceneId === active);
  }
}

function renderSavedScenes() {
  els.savedScenes.replaceChildren();
  els.savedScenes.hidden = savedScenes.length === 0;
  if (savedScenes.length === 0) return;

  const label = document.createElement('span');
  label.className = 'saved-scenes-label';
  label.textContent = 'Saved scenes';
  els.savedScenes.append(label);

  for (const scene of savedScenes) {
    const wrap = document.createElement('div');
    wrap.className = 'saved-scene';

    const apply = document.createElement('button');
    apply.type = 'button';
    apply.className = 'saved-scene-main';
    apply.title = `Apply ${scene.name}`;
    const dot = document.createElement('span');
    dot.className = 'saved-scene-dot';
    dot.style.background = sceneColor(scene);
    const name = document.createElement('span');
    name.textContent = scene.name;
    apply.append(dot, name);
    apply.addEventListener('click', () => applyScene({ ...scene, saved: true }));

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'saved-scene-remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Remove ${scene.name}`);
    remove.title = `Remove ${scene.name}`;
    remove.addEventListener('click', () => removeSavedScene(scene.id));

    wrap.append(apply, remove);
    els.savedScenes.append(wrap);
  }
}

function renderDeviceDialog() {
  if (!els.deviceDialog.open) return;
  const d = device;
  els.deviceName.textContent = d?.name || (connected ? 'Shelly Multicolor Bulb' : 'No bulb connected');
  els.deviceAddress.textContent = client?.host || '—';
  els.deviceModel.textContent = d ? `${d.model}${d.generation ? ` · Gen ${d.generation}` : ''}` : '—';
  els.deviceFirmware.textContent = d?.firmware || '—';
  els.deviceSignal.textContent = diagnostics ? rssiLabel(diagnostics.rssi) : '—';
  els.deviceTransport.textContent = currentTransportLabel();
  els.deviceLatency.textContent = latencyText();

  if (client && transport !== 'demo') {
    els.openDeviceUi.href = client.urls.deviceUrl;
    els.openDeviceUi.removeAttribute('aria-disabled');
    els.openDeviceUi.classList.remove('is-disabled');
  } else {
    els.openDeviceUi.href = '#';
    els.openDeviceUi.setAttribute('aria-disabled', 'true');
    els.openDeviceUi.classList.add('is-disabled');
  }
}

function render() {
  applyGlowColor();
  renderBulb();
  renderMode();
  renderColorLine();
  renderRanges();
  renderScenes();
  renderDeviceDialog();
  positionWheelMarker();
}

/* ---------------------------------------------------------------------------
   Commands
   ------------------------------------------------------------------------- */

function requireBulb() {
  if (client?.connected) return true;
  showToast('Connect a bulb first — or try the demo.');
  openConnectDialog('Connect a bulb first, or try the demo.');
  return false;
}

function queueCommand({ immediate = false, transition = null } = {}) {
  if (!client?.connected) return;
  command.transition = transition == null
    ? Number(els.fadeSelect.value) || 0
    : clamp(Number(transition) || 0, 0, 86_400);

  if (immediate) {
    clearTimeout(command.timer);
    command.timer = null;
    flushCommands();
    return;
  }

  if (command.timer) return;
  command.timer = setTimeout(() => {
    command.timer = null;
    flushCommands();
  }, 70);
}

async function flushCommands() {
  const active = client;
  if (!active?.connected) return;
  if (command.inflight) {
    command.dirty = true;
    return;
  }

  const snapshot = {
    on: Boolean(state.on),
    brightness: clamp(round(state.brightness), 1, 100),
    mode: state.mode === 'cct' ? 'cct' : 'rgb',
    rgb: [0, 1, 2].map((i) => state.rgb[i]),
    ct: clamp(round(state.ct), 2700, 6500),
  };

  command.inflight = true;
  if (state.on) setCommand('Sending to the bulb…');
  else setCommand('Powering down…');

  try {
    await active.setLight(snapshot, command.transition);
    if (client !== active) return;
    setCommand(`Applied${active.latency ? ` · ${active.latency} ms` : ''}`, 'ok', 2400);
  } catch (err) {
    if (client !== active) return;
    handleActionError(err);
  } finally {
    command.inflight = false;
    if (client === active && command.dirty) {
      command.dirty = false;
      flushCommands();
    }
  }
}

function handleActionError(err) {
  const message = describeError(err);
  setCommand(message, 'error', 6000);

  if (err instanceof AuthRequiredError || err instanceof AuthFailedError) {
    openConnectDialog(message);
    els.advancedDetails.open = true;
    setTimeout(() => els.passwordInput.focus(), 60);
  } else if (err instanceof ConnectionError) {
    openConnectDialog(message);
  } else {
    showToast(message, 3400);
  }
}

async function togglePower() {
  if (!requireBulb()) return;
  state.on = !state.on;
  render();
  queueCommand({ immediate: true });
}

function applyScene(scene) {
  if (!requireBulb()) return;
  state.on = true;
  state.mode = scene.mode === 'cct' ? 'cct' : 'rgb';
  state.brightness = clamp(round(scene.brightness ?? state.brightness), 1, 100);
  if (state.mode === 'cct') state.ct = clamp(round(scene.ct ?? state.ct), 2700, 6500);
  else state.rgb = [0, 1, 2].map((i) => clamp(round(scene.rgb?.[i] ?? 255), 0, 255));
  render();
  queueCommand({ immediate: true });
  if (scene.saved) setCommand(`Scene “${scene.name}” applied`, 'ok', 2000);
  else setCommand(`${scene.name} scene`, 'ok', 2000);
}

function switchMode(mode, { focus = false } = {}) {
  const next = mode === 'cct' ? 'cct' : 'rgb';
  if (state.mode === next) {
    if (focus) (next === 'cct' ? els.whiteTab : els.colorTab).focus();
    return;
  }
  state.mode = next;
  render();
  if (state.on) queueCommand({ immediate: true });
  if (focus) (next === 'cct' ? els.whiteTab : els.colorTab).focus();
}

/* ---------------------------------------------------------------------------
   Saved scenes
   ------------------------------------------------------------------------- */

function loadSavedScenes() {
  try {
    const raw = localStorage.getItem(STORAGE.scenes);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((scene) => scene && typeof scene === 'object')
      .map((scene) => ({
        id: String(scene.id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`),
        name: String(scene.name || 'Scene').slice(0, 34),
        mode: scene.mode === 'cct' ? 'cct' : 'rgb',
        brightness: clamp(round(scene.brightness), 1, 100),
        rgb: Array.isArray(scene.rgb)
          ? [0, 1, 2].map((i) => clamp(round(scene.rgb[i]), 0, 255))
          : [...DEFAULT_STATE.rgb],
        ct: clamp(round(scene.ct ?? 4000), 2700, 6500),
      }))
      .slice(0, 12);
  } catch {
    return [];
  }
}

function persistSavedScenes() {
  try {
    localStorage.setItem(STORAGE.scenes, JSON.stringify(savedScenes));
  } catch {
    /* ignore */
  }
}

function saveCurrentScene() {
  const base = state.mode === 'cct'
    ? temperatureName(state.ct)
    : colorName(state.rgb);
  const name = `${base} ${state.brightness}%`;
  const candidate = {
    id: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name,
    mode: state.mode,
    brightness: state.brightness,
    rgb: [...state.rgb],
    ct: state.ct,
  };

  if (savedScenes.some((scene) => sceneKey(scene) === sceneKey(candidate))) {
    showToast('That exact scene is already saved.');
    setCommand('Already saved.', '', 1800);
    return;
  }

  savedScenes = [candidate, ...savedScenes].slice(0, 12);
  persistSavedScenes();
  renderSavedScenes();
  showToast(`Saved “${name}”.`);
  setCommand('Scene saved in this browser.', 'ok', 2400);
}

function removeSavedScene(id) {
  const scene = savedScenes.find((item) => item.id === id);
  savedScenes = savedScenes.filter((item) => item.id !== id);
  persistSavedScenes();
  renderSavedScenes();
  showToast(scene ? `Removed “${scene.name}”.` : 'Scene removed.');
}

/* ---------------------------------------------------------------------------
   Connection lifecycle
   ------------------------------------------------------------------------- */

function stopClient() {
  const old = client;
  client = null;
  connected = false;
  transport = 'none';
  device = null;
  diagnostics = null;
  if (old) old.disconnect();
}

function wireClient(instance) {
  instance.on('connection', (detail) => {
    if (client !== instance) return;

    if (detail.status === 'connecting') {
      connected = false;
      setStatus('connecting', 'Connecting…', `Reaching ${instance.host} over your local network…`);
      els.connectionDetail.textContent = `Reaching ${instance.host}…`;
      return;
    }

    if (detail.status === 'connected') {
      connected = true;
      transport = detail.transport || instance.transport || 'websocket';
      const label = transport === 'demo' ? 'Demo' : transport === 'http' ? 'Connected · HTTP' : 'Connected';
      const kind = transport === 'demo' ? 'demo' : 'connected';
      const detailText = transport === 'demo'
        ? 'Demo bulb · simulated locally'
        : `${instance.host} · ${currentTransportLabel()}${detail.latency ? ` · ${detail.latency} ms` : ''}`;
      setStatus(kind, label, detailText);
      if (transport !== 'demo') {
        writeSetting(STORAGE.host, instance.host);
        writeSetting(STORAGE.autoConnect, '1');
      }
      document.body.dataset.demo = transport === 'demo' ? 'true' : 'false';
      if (pendingConnect) {
        pendingConnect = false;
        setConnectLoading(false);
        showFormError('');
        if (els.connectDialog.open) els.connectDialog.close();
        showToast(transport === 'demo' ? 'The demo bulb is ready.' : `Connected to ${instance.host}.`);
        setCommand('Connected.', 'ok', 2200);
      }
      renderDeviceDialog();
      if (instance.lastState) adoptState(instance.lastState);
      return;
    }

    if (detail.status === 'disconnected') {
      connected = false;
      setStatus('connecting', 'Reconnecting…', detail.message || 'Connection lost. Trying again…');
      document.body.dataset.demo = 'false';
      return;
    }

    if (detail.status === 'error') {
      connected = false;
      transport = 'none';
      const message = detail.error ? describeError(detail.error) : (detail.message || 'Could not reach the bulb.');
      setStatus('error', 'Not connected', message);
      document.body.dataset.demo = 'false';
      if (pendingConnect) {
        pendingConnect = false;
        setConnectLoading(false);
        if (!els.connectDialog.open) openConnectDialog(message);
        else showFormError(message);
        if (detail.error instanceof AuthRequiredError || detail.error instanceof AuthFailedError) {
          els.advancedDetails.open = true;
          setTimeout(() => els.passwordInput.focus(), 60);
        }
      }
    }
  });

  instance.on('state', (next) => {
    if (client !== instance) return;
    if (isBusy()) return;
    state = {
      ...state,
      ...next,
      rgb: [...next.rgb],
    };
    render();
  });

  instance.on('device', (info) => {
    if (client !== instance) return;
    device = info;
    renderDeviceDialog();
  });

  instance.on('diagnostics', (info) => {
    if (client !== instance) return;
    diagnostics = info;
    renderDeviceDialog();
  });

  instance.on('log', (message) => {
    if (client !== instance) return;
    console.info('[glow]', message);
  });

  instance.on('event', () => {
    /* NotifyEvent is followed by a refresh inside the client. */
  });
}

function adoptState(next) {
  if (!next) return;
  state = {
    ...state,
    ...next,
    rgb: [...next.rgb],
  };
  render();
}

async function connectTo(address, password = '', { auto = false } = {}) {
  let urls;
  try {
    urls = normalizeHost(address);
  } catch (err) {
    showFormError(err.message);
    els.hostInput.focus();
    return false;
  }

  showFormError('');
  setConnectLoading(true);
  pendingConnect = true;
  writeSetting(STORAGE.host, urls.host);

  stopClient();
  const next = new ShellyClient({ urls, password });
  wireClient(next);
  client = next;
  setStatus('connecting', 'Connecting…', `Reaching ${urls.host}…`);
  setCommand('Connecting…');

  try {
    await next.connect();
    writeSession(STORAGE.password, password || null);
    setStatus(
      'connected',
      next.transport === 'http' ? 'Connected · HTTP' : 'Connected',
      `${urls.host} · ${next.transport === 'http' ? 'HTTP' : 'WebSocket'} · ${latencyText()}`,
    );
    return true;
  } catch (err) {
    const message = describeError(err);
    setStatus('error', 'Not connected', message);
    showFormError(message);
    setCommand(message, 'error', 6000);
    if (!els.connectDialog.open) openConnectDialog(message);
    if (err instanceof AuthRequiredError || err instanceof AuthFailedError) {
      els.advancedDetails.open = true;
      setTimeout(() => els.passwordInput.focus(), 60);
    }
    if (!auto) showToast(message, 3400);
    return false;
  } finally {
    pendingConnect = false;
    setConnectLoading(false);
  }
}

async function connectDemo() {
  showFormError('');
  setConnectLoading(true);
  pendingConnect = false;
  stopClient();
  const demo = new DemoClient();
  wireClient(demo);
  client = demo;

  try {
    await demo.connect();
    writeSetting(STORAGE.autoConnect, '0');
    adoptState(demo.lastState);
    setStatus('demo', 'Demo mode', 'Demo bulb · simulated locally');
    document.body.dataset.demo = 'true';
    if (els.connectDialog.open) els.connectDialog.close();
    showToast('Demo mode — try every control.');
    setCommand('Demo connected.', 'ok', 2200);
  } catch (err) {
    showFormError(describeError(err));
  } finally {
    setConnectLoading(false);
  }
}

/* ---------------------------------------------------------------------------
   Dialogs
   ------------------------------------------------------------------------- */

function openConnectDialog(message = '') {
  if (message) showFormError(message);
  const savedHost = readSetting(STORAGE.host);
  if (!els.hostInput.value && savedHost) els.hostInput.value = savedHost;
  if (!els.passwordInput.value) {
    const savedPassword = readSession(STORAGE.password);
    if (savedPassword) els.passwordInput.value = savedPassword;
  }
  if (!els.connectDialog.open) els.connectDialog.showModal();
  setTimeout(() => els.hostInput.focus(), 40);
}

function openDeviceDialog() {
  if (!client?.connected) {
    openConnectDialog('Connect a bulb first.');
    return;
  }
  renderDeviceDialog();
  if (!els.deviceDialog.open) els.deviceDialog.showModal();
}

async function refreshDevice() {
  if (!client?.connected) {
    openConnectDialog('Connect a bulb first.');
    return;
  }
  setCommand('Refreshing status…');
  try {
    await client.refresh();
    if (client.lastState) adoptState(client.lastState);
    renderDeviceDialog();
    setCommand('Status refreshed.', 'ok', 2200);
    showToast('Status refreshed.');
  } catch (err) {
    const message = describeError(err);
    setCommand(message, 'error', 5000);
    showToast(message, 3200);
  }
}

function disconnectCurrent() {
  stopClient();
  writeSetting(STORAGE.autoConnect, '0');
  document.body.dataset.demo = 'false';
  setStatus('error', 'Not connected', 'Disconnected. Click to connect another bulb.');
  setCommand('Disconnected.', '', 2000);
  if (els.deviceDialog.open) els.deviceDialog.close();
  renderDeviceDialog();
  openConnectDialog();
  showToast('Disconnected from the bulb.');
}

/* ---------------------------------------------------------------------------
   Copy helper
   ------------------------------------------------------------------------- */

async function copyColor() {
  const white = state.mode === 'cct';
  const text = white ? `${state.ct} K` : rgbToHex(state.rgb);
  try {
    await navigator.clipboard.writeText(text);
    showToast(`Copied ${text}.`);
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    try {
      document.execCommand('copy');
      showToast(`Copied ${text}.`);
    } catch {
      showToast(`Could not copy. The value is ${text}.`);
    } finally {
      area.remove();
    }
  }
}

/* ---------------------------------------------------------------------------
   Event binding
   ------------------------------------------------------------------------- */

function bindEvents() {
  els.statusPill.addEventListener('click', () => openConnectDialog());
  els.deviceButton.addEventListener('click', openDeviceDialog);
  els.connectClose.addEventListener('click', () => els.connectDialog.close());
  els.deviceClose.addEventListener('click', () => els.deviceDialog.close());

  for (const dialog of [els.connectDialog, els.deviceDialog]) {
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
  }

  els.connectForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (pendingConnect) return;
    const address = els.hostInput.value.trim();
    if (!address) {
      showFormError('Enter the bulb address first.');
      els.hostInput.focus();
      return;
    }
    await connectTo(address, els.passwordInput.value);
  });

  els.demoButton.addEventListener('click', connectDemo);

  els.powerButton.addEventListener('click', togglePower);

  els.colorTab.addEventListener('click', () => switchMode('rgb', { focus: false }));
  els.whiteTab.addEventListener('click', () => switchMode('cct', { focus: false }));

  els.colorTab.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      switchMode('cct', { focus: true });
    }
  });
  els.whiteTab.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      switchMode('rgb', { focus: true });
    }
  });

  els.colorWheel.addEventListener('pointerdown', beginWheel);
  els.colorWheel.addEventListener('pointermove', moveWheel);
  els.colorWheel.addEventListener('pointerup', endWheel);
  els.colorWheel.addEventListener('pointercancel', endWheel);
  els.colorWheel.addEventListener('keydown', wheelFromKeyboard);

  els.brightnessRange.addEventListener('pointerdown', () => { activeRange = 'brightness'; });
  els.brightnessRange.addEventListener('pointerup', () => { activeRange = null; });
  els.brightnessRange.addEventListener('pointercancel', () => { activeRange = null; });
  els.brightnessRange.addEventListener('input', () => {
    state.brightness = clamp(round(els.brightnessRange.value), 1, 100);
    renderColorLine();
    renderBulb();
    els.brightnessOutput.textContent = `${state.brightness}%`;
    if (state.on) queueCommand({ transition: 0 });
  });
  els.brightnessRange.addEventListener('change', () => {
    activeRange = null;
    if (state.on) queueCommand({ immediate: true });
  });

  els.tempRange.addEventListener('pointerdown', () => { activeRange = 'temp'; });
  els.tempRange.addEventListener('pointerup', () => { activeRange = null; });
  els.tempRange.addEventListener('pointercancel', () => { activeRange = null; });
  els.tempRange.addEventListener('input', () => {
    state.ct = clamp(round(els.tempRange.value), 2700, 6500);
    state.mode = 'cct';
    render();
    if (state.on) queueCommand({ transition: 0 });
  });
  els.tempRange.addEventListener('change', () => {
    activeRange = null;
    if (state.on) queueCommand({ immediate: true });
  });

  els.copyHex.addEventListener('click', copyColor);
  els.saveScene.addEventListener('click', saveCurrentScene);
  els.refreshDevice.addEventListener('click', refreshDevice);
  els.disconnectButton.addEventListener('click', disconnectCurrent);

  els.openDeviceUi.addEventListener('click', (event) => {
    if (!client || transport === 'demo') {
      event.preventDefault();
      showToast(transport === 'demo' ? 'The demo bulb has no web UI.' : 'Connect a bulb first.');
    }
  });

  window.addEventListener('online', () => {
    if (client && transport !== 'demo' && !client.connected && !pendingConnect) {
      setStatus('connecting', 'Back online', 'Trying the bulb again…');
      client.connect().catch(() => {});
    }
  });
  window.addEventListener('offline', () => {
    setStatus('error', 'Offline', 'This device lost its network connection.');
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && client?.connected && transport !== 'demo' && !isBusy()) {
      client.refresh().catch(() => {});
    }
  });

  window.addEventListener('beforeunload', () => {
    if (client) client.disconnect();
  });

  window.addEventListener('error', (event) => {
    if (event?.error) console.error('[glow]', event.error);
  });
}

/* ---------------------------------------------------------------------------
   Boot
   ------------------------------------------------------------------------- */

function prefillFromUrl() {
  let params;
  try {
    params = new URLSearchParams(location.search);
  } catch {
    return {};
  }
  const host = params.get('host') || '';
  const shouldConnect = ['1', 'true', 'yes'].includes(String(params.get('connect') || '').toLowerCase());
  const demo = ['1', 'true', 'yes', 'demo'].includes(String(params.get('demo') || '').toLowerCase());
  if (host) els.hostInput.value = host;
  return { host, shouldConnect, demo };
}

function registerServiceWorker() {
}

async function boot() {
  registerServiceWorker();
  els.colorWheel.tabIndex = 0;
  els.colorWheel.setAttribute('role', 'slider');
  els.colorWheel.setAttribute('aria-valuemin', '0');
  els.colorWheel.setAttribute('aria-valuemax', '359');
  paintWheel();
  render();
  renderSavedScenes();
  bindEvents();
  setStatus('idle', 'Not connected', 'Waiting for a bulb');
  setCommand('Ready when you are.');

  const params = prefillFromUrl();
  const savedHost = readSetting(STORAGE.host);
  if (!els.hostInput.value && savedHost) els.hostInput.value = savedHost;

  if (params.demo) {
    await connectDemo();
    return;
  }

  if (params.host && params.shouldConnect) {
    await connectTo(params.host, readSession(STORAGE.password) || '', { auto: true });
    return;
  }

  const shouldAuto = readSetting(STORAGE.autoConnect) === '1';
  if (savedHost && shouldAuto) {
    await connectTo(savedHost, readSession(STORAGE.password) || '', { auto: true });
    return;
  }

  if (!savedHost) {
    setTimeout(() => openConnectDialog(), 550);
  }

}

boot().catch((err) => {
  console.error('[glow] failed to start', err);
  setStatus('error', 'Not connected', 'Glow could not start. Reload the page.');
  showToast('Glow could not start. Reload the page.', 5000);
});
