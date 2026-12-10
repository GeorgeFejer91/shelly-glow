/* A small, dependency-free client for the Shelly Gen2+ JSON-RPC API.
   It prefers the local WebSocket channel (no CORS) and falls back to HTTP. */

import {
  buildSetParams,
  clamp,
  DEFAULT_STATE,
  extractDeviceInfo,
  extractDiagnostics,
  extractStatus,
  round,
} from './lib.js';

export class Emitter {
  constructor() {
    this.listeners = new Map();
  }

  on(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
    return () => this.listeners.get(type)?.delete(fn);
  }

  off(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  emit(type, detail) {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(detail);
      } catch (err) {
        console.error(`[glow] listener for ${type} failed`, err);
      }
    }
  }
}

export class ShellyError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'ShellyError';
  }
}

export class AuthRequiredError extends ShellyError {
  constructor(message, challenge = null) {
    super(message);
    this.name = 'AuthRequiredError';
    this.challenge = challenge;
  }
}

export class AuthFailedError extends ShellyError {
  constructor(message = 'The device password was not accepted.') {
    super(message);
    this.name = 'AuthFailedError';
  }
}

export class ConnectionError extends ShellyError {
  constructor(message, { wsError = null, httpError = null } = {}) {
    super(message);
    this.name = 'ConnectionError';
    this.wsError = wsError;
    this.httpError = httpError;
  }
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function parseErrorPayload(message) {
  if (!message) return null;
  if (typeof message === 'object') return message;
  try {
    return JSON.parse(message);
  } catch {
    return null;
  }
}

function authErrorFromFrame(error, hasAuth) {
  if (!error || Number(error.code) !== 401) return null;
  if (hasAuth) return new AuthFailedError();
  const challenge = parseErrorPayload(error.message);
  return new AuthRequiredError(
    'This bulb has authentication enabled. Enter its device password in Advanced settings.',
    challenge,
  );
}

export class ShellyClient extends Emitter {
  constructor({ urls, password = '' }) {
    super();
    this.urls = urls;
    this.password = password;
    this.ws = null;
    this.transport = null;
    this.connected = false;
    this.manualClose = false;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.pollTimer = null;
    this.pending = new Map();
    this.nextId = 1;
    this.auth = null;
    this.source = `glow_${Math.random().toString(36).slice(2, 9)}`;
    this.device = null;
    this.diagnostics = null;
    this.lastState = null;
    this.latency = null;
    this.pollFailures = 0;
    this.refreshTimer = null;
  }

  get host() {
    return this.urls.host;
  }

  async connect() {
    this.manualClose = false;
    this.reconnectAttempts = 0;
    this.emit('connection', { status: 'connecting', message: 'Looking for the bulb…' });
    try {
      await this.open();
    } catch (err) {
      this.emit('connection', {
        status: 'error',
        message: err.message,
        error: err,
      });
      throw err;
    }
  }

  async open() {
    // A reconnect gets a fresh digest challenge rather than reusing the old nonce.
    this.auth = null;
    let wsError = null;
    try {
      await this.openWebSocket();
      return;
    } catch (err) {
      wsError = err;
      if (err instanceof AuthRequiredError || err instanceof AuthFailedError) throw err;
      this.emit('log', `WebSocket unavailable: ${err.message}`);
    }

    try {
      await this.openHttp();
      return;
    } catch (err) {
      const httpError = err;
      if (err instanceof AuthRequiredError) throw err;
      throw new ConnectionError(this.explainFailure(wsError, httpError), { wsError, httpError });
    }
  }

  explainFailure(wsError, httpError) {
    const detail = httpError?.message || wsError?.message || 'unknown error';
    return [
      `Could not reach the bulb at ${this.urls.host}.`,
      'Check that the address is right, the bulb is powered, and this computer is on the same Wi-Fi or LAN.',
      'In Chrome, open Site settings for this page and set Local network to Allow.',
      'A VPN can also block local traffic.',
      `(${detail})`,
    ].join(' ');
  }

  openWebSocket() {
    return new Promise((resolve, reject) => {
      if (typeof WebSocket === 'undefined') {
        reject(new ShellyError('This browser does not support WebSockets.'));
        return;
      }

      let settled = false;
      const socket = new WebSocket(this.urls.wsUrl);
      this.ws = socket;

      const timer = setTimeout(() => {
        fail(new ShellyError('The bulb did not answer the WebSocket in time.'));
      }, 7000);

      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.ws === socket) this.ws = null;
        try {
          socket.close();
        } catch {
          /* ignore */
        }
        reject(err);
      };

      socket.addEventListener('message', (event) => this.handleMessage(event.data));

      socket.addEventListener('open', async () => {
        try {
          await this.handshake();
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.transport = 'websocket';
          this.connected = true;
          this.reconnectAttempts = 0;
          this.pollFailures = 0;
          this.startHeartbeat();
          this.emit('connection', {
            status: 'connected',
            transport: 'websocket',
            latency: this.latency,
          });
          resolve();
        } catch (err) {
          fail(err);
        }
      }, { once: true });

      socket.addEventListener('error', () => {
        fail(new ShellyError('WebSocket connection failed.'));
      }, { once: true });

      socket.addEventListener('close', (event) => {
        if (!settled) {
          fail(new ShellyError(`WebSocket closed (${event.code || 'no code'}).`));
          return;
        }
        this.handleSocketClose(event);
      });
    });
  }

  async handshake() {
    const started = performance.now();
    const info = await this.request('Shelly.GetDeviceInfo', {}, { timeout: 6000 });
    this.latency = Math.max(1, Math.round(performance.now() - started));
    this.device = extractDeviceInfo(info);
    this.emit('device', this.device);

    if (this.device?.authEnabled && !this.password) {
      throw new AuthRequiredError('This bulb has authentication enabled. Enter its device password in Advanced settings.');
    }

    const status = await this.request('Shelly.GetStatus', {}, { timeout: 6000 });
    this.applyFullStatus(status);
  }

  async openHttp() {
    this.emit('log', 'Trying HTTP fallback…');
    const started = performance.now();
    const info = await this.httpRpc('Shelly.GetDeviceInfo');
    this.latency = Math.max(1, Math.round(performance.now() - started));
    this.device = extractDeviceInfo(info);
    this.emit('device', this.device);

    if (this.device?.authEnabled && !this.password) {
      throw new AuthRequiredError('This bulb has authentication enabled. Enter its device password in Advanced settings.');
    }

    const status = await this.httpRpc('Shelly.GetStatus');
    this.applyFullStatus(status);
    this.transport = 'http';
    this.connected = true;
    this.pollFailures = 0;
    this.startPolling();
    this.emit('connection', { status: 'connected', transport: 'http', latency: this.latency });
  }

  handleMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }

    if (message.method === 'NotifyStatus') {
      this.applyFullStatus(message.params ?? {});
      return;
    }

    if (message.method === 'NotifyEvent') {
      this.emit('event', message.params ?? {});
      this.scheduleRefresh();
      return;
    }

    if (message.id == null) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;

    this.pending.delete(message.id);
    clearTimeout(pending.timer);

    if (message.error) {
      pending.reject(this.errorFromFrame(message.error));
    } else {
      pending.resolve(message.result ?? null);
    }
  }

  errorFromFrame(error) {
    const authError = authErrorFromFrame(error, Boolean(this.auth));
    if (authError) return authError;
    const payload = parseErrorPayload(error.message);
    const text = payload?.message || error.message || 'The bulb returned an error.';
    return new ShellyError(String(text));
  }

  async request(method, params = {}, { timeout = 7000, retryAuth = true } = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new ShellyError('The bulb is not connected.');
    }

    const id = this.nextId++;
    const frame = { id, src: this.source, method };
    if (params && Object.keys(params).length > 0) frame.params = params;
    if (this.auth) frame.auth = await this.buildAuth();

    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ShellyError(`The bulb did not answer “${method}” in time.`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
    });

    try {
      this.ws.send(JSON.stringify(frame));
    } catch (err) {
      const pending = this.pending.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
      }
      throw new ShellyError(`Could not send the command: ${err.message}`);
    }

    try {
      return await promise;
    } catch (err) {
      if (err instanceof AuthRequiredError && this.password && retryAuth) {
        await this.setupAuth(err.challenge);
        return this.request(method, params, { timeout, retryAuth: false });
      }
      throw err;
    }
  }

  async setupAuth(challenge) {
    if (!challenge || !challenge.realm || challenge.nonce == null) {
      throw new AuthRequiredError(
        'The bulb asked for a password, but did not send a usable challenge. Try reconnecting.',
      );
    }
    const realm = challenge.realm;
    const nonce = challenge.nonce;
    const algorithm = challenge.algorithm || 'SHA-256';
    const ha1 = await sha256Hex(`admin:${realm}:${this.password}`);
    const ha2 = await sha256Hex('dummy_method:dummy_uri');
    const random = crypto.getRandomValues(new Uint8Array(8));
    this.auth = {
      realm,
      nonce,
      algorithm,
      ha1,
      ha2,
      cnonce: [...random].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
      nc: 1,
    };
  }

  async buildAuth() {
    const nc = (this.auth.nc++).toString(16).padStart(8, '0');
    const response = await sha256Hex(
      `${this.auth.ha1}:${this.auth.nonce}:${nc}:${this.auth.cnonce}:auth:${this.auth.ha2}`,
    );
    return {
      realm: this.auth.realm,
      username: 'admin',
      nonce: this.auth.nonce,
      cnonce: this.auth.cnonce,
      nc,
      response,
      algorithm: this.auth.algorithm,
    };
  }

  async httpRpc(method, params = {}) {
    const url = new URL(`${this.urls.httpBase}/rpc/${encodeURIComponent(method)}`);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, Array.isArray(value) || typeof value === 'object' ? JSON.stringify(value) : String(value));
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);

    try {
      const response = await fetch(url, {
        method: 'GET',
        mode: 'cors',
        cache: 'no-store',
        signal: controller.signal,
        // This tells Chrome the request is intentionally going to the LAN.
        // It also permits http:// from the HTTPS GitHub Pages origin after the
        // local-network permission is granted.
        targetAddressSpace: 'local',
      });

      if (response.status === 401) {
        throw new AuthRequiredError(
          'This bulb has authentication enabled. HTTP fallback cannot answer the digest challenge; reconnect with its password.',
        );
      }
      if (!response.ok) {
        throw new ShellyError(`The bulb answered with HTTP ${response.status}.`);
      }

      const text = await response.text();
      return text ? JSON.parse(text) : null;
    } catch (err) {
      if (err.name === 'AbortError') throw new ShellyError('The bulb did not answer in time.');
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  applyFullStatus(fullStatus) {
    const state = extractStatus(fullStatus);
    if (state) {
      this.lastState = state;
      this.emit('state', state);
    }
    const partial = extractDiagnostics(fullStatus);
    const useful = Object.fromEntries(
      Object.entries(partial).filter(([, value]) => value !== null && value !== undefined),
    );
    if (Object.keys(useful).length > 0) {
      this.diagnostics = { ...(this.diagnostics || {}), ...useful };
      this.emit('diagnostics', this.diagnostics);
    }
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(async () => {
      if (document.hidden) return;
      try {
        const status = await this.request('Shelly.GetStatus', {}, { timeout: 6000 });
        this.applyFullStatus(status);
      } catch {
        // The close handler will deal with a dead socket.
      }
    }, 30_000);
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  startPolling() {
    this.stopPolling();
    this.pollTimer = setInterval(() => this.pollHttp(), 2500);
  }

  stopPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  async pollHttp() {
    if (!this.connected || this.transport !== 'http' || document.hidden) return;
    try {
      const status = await this.httpRpc('Shelly.GetStatus');
      this.pollFailures = 0;
      this.applyFullStatus(status);
    } catch {
      this.pollFailures += 1;
      if (this.pollFailures >= 3) {
        this.connected = false;
        this.stopPolling();
        this.emit('connection', {
          status: 'error',
          message: 'Lost the HTTP connection to the bulb. Tap the status to reconnect.',
        });
      }
    }
  }

  scheduleRefresh() {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(async () => {
      this.refreshTimer = null;
      try {
        await this.refresh();
      } catch {
        /* ignore refresh failures */
      }
    }, 180);
  }

  async refresh() {
    if (!this.connected) throw new ShellyError('The bulb is not connected.');
    const started = performance.now();
    const status = this.transport === 'websocket'
      ? await this.request('Shelly.GetStatus', {}, { timeout: 6000 })
      : await this.httpRpc('Shelly.GetStatus');
    this.latency = Math.max(1, Math.round(performance.now() - started));
    this.applyFullStatus(status);
    this.emit('connection', {
      status: 'connected',
      transport: this.transport,
      latency: this.latency,
    });
    return this.lastState;
  }

  async setLight(nextState, transition = 0) {
    if (!this.connected) throw new ShellyError('The bulb is not connected.');
    const params = buildSetParams(nextState, transition);

    if (this.transport === 'websocket') {
      await this.request('RGBCCT.Set', params);
    } else {
      await this.httpRpc('RGBCCT.Set', params);
    }

    this.lastState = {
      on: Boolean(params.on),
      brightness: clamp(round(params.brightness), 1, 100),
      mode: params.mode,
      rgb: params.rgb ?? this.lastState?.rgb ?? DEFAULT_STATE.rgb,
      ct: params.ct ?? this.lastState?.ct ?? DEFAULT_STATE.ct,
    };
    this.emit('state', this.lastState);
    return this.lastState;
  }

  handleSocketClose(event) {
    if (this.manualClose) return;
    this.connected = false;
    this.transport = null;
    this.ws = null;
    this.stopHeartbeat();
    this.rejectPending('The WebSocket connection closed.');
    this.emit('connection', {
      status: 'disconnected',
      message: 'Connection lost. Trying to reconnect…',
    });
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (this.manualClose || this.reconnectTimer) return;
    if (this.reconnectAttempts >= 4) {
      this.emit('connection', {
        status: 'error',
        message: 'Could not reconnect. Tap the status to try again.',
      });
      return;
    }
    const delay = Math.min(1000 * 2 ** this.reconnectAttempts, 12_000);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.manualClose) return;
      try {
        await this.open();
        this.reconnectAttempts = 0;
      } catch {
        this.scheduleReconnect();
      }
    }, delay);
  }

  rejectPending(message) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new ShellyError(message));
    }
    this.pending.clear();
  }

  disconnect() {
    this.manualClose = true;
    this.connected = false;
    this.transport = null;
    this.reconnectAttempts = 0;
    this.stopHeartbeat();
    this.stopPolling();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    this.rejectPending('Disconnected.');
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
    }
    this.ws = null;
    this.emit('connection', { status: 'disconnected', message: 'Disconnected.' });
  }
}

/* A fully local mock so the interface can be explored without hardware. */
export class DemoClient extends Emitter {
  constructor() {
    super();
    this.transport = 'demo';
    this.connected = false;
    this.manualClose = false;
    this.latency = 18;
    this.device = {
      id: 'demo',
      name: 'Glow demo bulb',
      model: 'Shelly Multicolor Bulb E27 Gen 3',
      generation: 3,
      firmware: 'demo',
      mac: null,
      authEnabled: false,
    };
    this.diagnostics = { rssi: -52, ssid: 'Glow Lab', ip: '192.168.1.82', uptime: 9840, cloud: false };
    this.lastState = {
      ...DEFAULT_STATE,
      on: true,
      brightness: 62,
      rgb: [255, 150, 84],
      ct: 3400,
    };
    this.urls = { host: 'demo bulb', httpBase: '', wsUrl: '', deviceUrl: '' };
  }

  get host() {
    return 'demo bulb';
  }

  async connect() {
    this.manualClose = false;
    this.emit('connection', { status: 'connecting', message: 'Waking the demo bulb…' });
    await new Promise((resolve) => setTimeout(resolve, 260));
    this.connected = true;
    this.emit('device', this.device);
    this.emit('state', this.lastState);
    this.emit('diagnostics', this.diagnostics);
    this.emit('connection', { status: 'connected', transport: 'demo', latency: this.latency });
  }

  async setLight(nextState, transition = 0) {
    if (!this.connected) throw new ShellyError('The demo bulb is not connected.');
    await new Promise((resolve) => setTimeout(resolve, 32 + Math.random() * 45));
    this.lastState = {
      on: Boolean(nextState.on),
      brightness: clamp(round(nextState.brightness), 1, 100),
      mode: nextState.mode === 'cct' ? 'cct' : 'rgb',
      rgb: [0, 1, 2].map((i) => clamp(round(nextState.rgb?.[i] ?? 255), 0, 255)),
      ct: clamp(round(nextState.ct ?? 4000), 2700, 6500),
    };
    this.latency = Math.round(14 + Math.random() * 24);
    this.emit('state', this.lastState);
    this.emit('connection', { status: 'connected', transport: 'demo', latency: this.latency });
    return this.lastState;
  }

  async refresh() {
    await new Promise((resolve) => setTimeout(resolve, 80));
    this.emit('state', this.lastState);
    this.emit('diagnostics', this.diagnostics);
    this.emit('connection', { status: 'connected', transport: 'demo', latency: this.latency });
    return this.lastState;
  }

  disconnect() {
    this.manualClose = true;
    this.connected = false;
    this.emit('connection', { status: 'disconnected', message: 'Demo closed.' });
  }
}
