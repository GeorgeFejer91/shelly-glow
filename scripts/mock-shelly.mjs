#!/usr/bin/env node
/* A tiny Shelly Gen3-shaped mock: serves the site, speaks JSON-RPC over a
   WebSocket at /rpc, and exposes the same RPC over HTTP for fallback tests. */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../site', import.meta.url)));
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

export function createMockBulb({ on = false, name = 'Glow test bulb', auth = null } = {}) {
  const bulb = {
    auth_password: auth,
    nonce: randomBytes(16).toString('hex'),
    id: 'mock-s3rgbw-0a0eub8',
    name,
    model: 'S3RGBW-0A0EUB8',
    gen: 3,
    ver: '1.4.99-mock',
    mac: 'A8:03:2A:12:34:56',
    auth_en: Boolean(auth),
    light: {
      id: 0,
      output: Boolean(on),
      brightness: 70,
      mode: 'rgb',
      rgb: [255, 166, 90],
      ct: 4000,
      source: 'init',
      apower: on ? 7.8 : 0,
    },
    wifi: { rssi: -54, ssid: 'Glow Lab', sta_ip: '127.0.0.1' },
    sys: { uptime: 9840, time: new Date().toISOString() },
    cloud: { connected: false },
    updatedAt: nowSeconds(),
    commands: [],
  };
  return bulb;
}

function fullStatus(bulb) {
  return {
    'rgbcct:0': { ...bulb.light },
    wifi: { ...bulb.wifi },
    sys: { ...bulb.sys },
    cloud: { ...bulb.cloud },
  };
}

function deviceInfo(bulb) {
  return {
    id: bulb.id,
    name: bulb.name,
    model: bulb.model,
    gen: bulb.gen,
    ver: bulb.ver,
    mac: bulb.mac,
    auth_en: bulb.auth_en,
  };
}

function coerce(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function normalizeParams(params = {}) {
  const out = {};
  for (const [key, value] of Object.entries(params)) out[key] = coerce(value);
  return out;
}

function applySet(bulb, params, source) {
  const next = normalizeParams(params);
  const light = bulb.light;
  if (next.on != null) light.output = Boolean(next.on);
  if (next.brightness != null) light.brightness = Math.min(100, Math.max(1, Number(next.brightness)));
  if (next.mode === 'cct' || next.mode === 'rgb') light.mode = next.mode;
  if (Array.isArray(next.rgb) && next.rgb.length >= 3) {
    light.rgb = next.rgb.slice(0, 3).map((value) => Math.min(255, Math.max(0, Math.round(Number(value)))));
  }
  if (next.ct != null) light.ct = Math.min(6500, Math.max(2700, Math.round(Number(next.ct))));
  light.source = source;
  light.apower = light.output ? Math.round((light.brightness / 100) * 12 * 10) / 10 : 0;
  bulb.updatedAt = nowSeconds();
  bulb.commands.push({ method: 'RGBCCT.Set', params: next, source, at: Date.now() });
  return {};
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function authChallenge(bulb) {
  return { realm: 'shelly', nonce: bulb.nonce, algorithm: 'SHA-256' };
}

function authError(bulb) {
  const error = new Error(JSON.stringify(authChallenge(bulb)));
  error.code = 401;
  return error;
}

function verifyDigest(bulb, auth) {
  if (!bulb.auth_password) return;
  if (!auth || typeof auth !== 'object') throw authError(bulb);
  if (auth.username !== 'admin' || auth.realm !== 'shelly' || auth.nonce !== bulb.nonce) {
    throw authError(bulb);
  }

  const ha1 = sha256(`admin:shelly:${bulb.auth_password}`);
  const ha2 = sha256('dummy_method:dummy_uri');
  const expected = sha256(`${ha1}:${bulb.nonce}:${auth.nc}:${auth.cnonce}:auth:${ha2}`);
  const actual = String(auth.response || '');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw authError(bulb);
}

function rpc(bulb, method, params, source, auth = null) {
  verifyDigest(bulb, auth);
  switch (method) {
    case 'Shelly.GetDeviceInfo':
      return deviceInfo(bulb);
    case 'Shelly.GetStatus':
      return fullStatus(bulb);
    case 'RGBCCT.GetStatus':
      return { ...bulb.light };
    case 'RGBCCT.Set':
      return applySet(bulb, params, source);
    default:
      throw Object.assign(new Error(`Unknown method ${method}`), { code: 404 });
  }
}

function sendFrame(socket, opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  let header;
  if (data.length < 126) {
    header = Buffer.from([0x80 | opcode, data.length]);
  } else if (data.length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  socket.write(Buffer.concat([header, data]));
}

function sendJson(socket, message) {
  try {
    sendFrame(socket, 0x1, JSON.stringify(message));
  } catch {
    /* The socket went away. */
  }
}

function parseFrames(socket, state, chunk) {
  state.buffer = Buffer.concat([state.buffer, chunk]);

  while (state.buffer.length >= 2) {
    const first = state.buffer[0];
    const second = state.buffer[1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;

    if (length === 126) {
      if (state.buffer.length < 4) return;
      length = state.buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (state.buffer.length < 10) return;
      const large = state.buffer.readBigUInt64BE(2);
      if (large > 4_000_000n) {
        socket.destroy();
        return;
      }
      length = Number(large);
      offset = 10;
    }

    let mask = null;
    if (masked) {
      if (state.buffer.length < offset + 4) return;
      mask = state.buffer.subarray(offset, offset + 4);
      offset += 4;
    }

    if (state.buffer.length < offset + length) return;
    const payload = Buffer.from(state.buffer.subarray(offset, offset + length));
    if (mask) {
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    }
    state.buffer = state.buffer.subarray(offset + length);

    if (opcode === 0x8) {
      sendFrame(socket, 0x8, Buffer.alloc(0));
      socket.end();
      return;
    }
    if (opcode === 0x9) {
      sendFrame(socket, 0xa, payload);
      continue;
    }
    if (opcode !== 0x1 && opcode !== 0x0) continue;

    if (opcode === 0x0 && state.fragments.length > 0) {
      state.fragments.push(payload);
    } else {
      state.fragments = [payload];
    }
    if (!fin) continue;

    const text = Buffer.concat(state.fragments).toString('utf8');
    state.fragments = [];
    handleRpcText(socket, state, text);
  }
}

function handleRpcText(socket, state, text) {
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    sendJson(socket, { id: null, error: { code: 400, message: 'Invalid JSON' } });
    return;
  }

  const id = message.id ?? null;
  const method = message.method;
  if (!method) return;

  try {
    const result = rpc(state.bulb, method, message.params ?? {}, 'ws', message.auth ?? null);
    sendJson(socket, { id, src: state.bulb.id, result });
    if (method === 'RGBCCT.Set') {
      broadcastStatus(state.bulb, state.clients);
    }
  } catch (error) {
    sendJson(socket, {
      id,
      src: state.bulb.id,
      error: { code: Number(error.code) || 500, message: String(error.message || error) },
    });
  }
}

function broadcastStatus(bulb, clients) {
  const message = JSON.stringify({
    src: bulb.id,
    method: 'NotifyStatus',
    params: { 'rgbcct:0': { ...bulb.light } },
  });
  for (const socket of clients) {
    if (socket.destroyed) continue;
    sendFrame(socket, 0x1, message);
  }
}

function serveStatic(req, res, root) {
  const url = new URL(req.url || '/', 'http://mock.local');
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/' || pathname === '') pathname = '/index.html';

  const target = resolve(join(root, normalize(pathname)));
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  let stats;
  try {
    stats = statSync(target);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
    return;
  }
  if (stats.isDirectory()) {
    res.writeHead(302, { location: `${url.pathname.replace(/\/?$/, '/')}index.html` });
    res.end();
    return;
  }

  res.writeHead(200, {
    'content-type': MIME[extname(target)] || 'application/octet-stream',
    'cache-control': 'no-store',
  });
  createReadStream(target).pipe(res);
}

function writeCors(res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type');
}

export async function startMockServer({
  port = 0,
  host = '127.0.0.1',
  root = ROOT,
  websocket = true,
  auth = null,
  bulb = createMockBulb({ auth }),
} = {}) {
  const clients = new Set();

  const server = createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      writeCors(res);
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', 'http://mock.local');
    if (url.pathname.startsWith('/rpc/')) {
      writeCors(res);
      const method = decodeURIComponent(url.pathname.slice('/rpc/'.length));
      const params = Object.fromEntries(url.searchParams.entries());
      try {
        if (bulb.auth_password) {
          res.writeHead(401, {
            'content-type': 'application/json; charset=utf-8',
            'www-authenticate': `Digest realm="shelly", nonce="${bulb.nonce}", algorithm="SHA-256"`,
          });
          res.end(JSON.stringify({ code: 401, message: 'Authentication required' }));
          return;
        }
        const result = rpc(bulb, method, params, 'http');
        if (method === 'RGBCCT.Set') broadcastStatus(bulb, clients);
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(Number(error.code) || 500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ code: Number(error.code) || 500, message: String(error.message || error) }));
      }
      return;
    }

    serveStatic(req, res, resolve(root));
  });

  if (websocket) {
    server.on('upgrade', (req, socket) => {
      if (!req.url || !req.url.startsWith('/rpc')) {
        socket.destroy();
        return;
      }
      const key = req.headers['sec-websocket-key'];
      if (!key) {
        socket.destroy();
        return;
      }
      const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const state = { bulb, clients, buffer: Buffer.alloc(0), fragments: [] };
      clients.add(socket);
      socket.on('data', (chunk) => parseFrames(socket, state, chunk));
      socket.on('close', () => clients.delete(socket));
      socket.on('error', () => clients.delete(socket));
    });
  }

  await new Promise((resolveStart, rejectStart) => {
    server.once('error', rejectStart);
    server.listen(port, host, () => {
      server.off('error', rejectStart);
      resolveStart();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const httpUrl = `http://${host}:${actualPort}`;

  return {
    server,
    bulb,
    port: actualPort,
    host,
    httpUrl,
    commands: bulb.commands,
    close: () => new Promise((resolveClose) => {
      for (const socket of clients) {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }
      clients.clear();
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    }),
  };
}

/* CLI: node scripts/mock-shelly.mjs [port] */
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.argv[2]) || 8123;
  const mock = await startMockServer({ port });
  console.log(`Mock Shelly bulb + Glow site: ${mock.httpUrl}/`);
  console.log(`WebSocket RPC: ${mock.httpUrl.replace('http', 'ws')}/rpc`);
  console.log('Press Ctrl+C to stop.');
  process.on('SIGINT', async () => {
    await mock.close();
    process.exit(0);
  });
}
