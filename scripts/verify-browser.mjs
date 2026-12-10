#!/usr/bin/env node
/* Drives the real UI in headless Chrome against a mock Shelly bulb.
   No npm dependencies: Chrome DevTools Protocol over Node's built-in WebSocket. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { startMockServer } from './mock-shelly.mjs';

const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const PROFILE_ROOT = '/tmp/opencode';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(label, fn, timeout = 10_000, interval = 80) {
  const start = Date.now();
  let lastError = null;
  while (Date.now() - start < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  const suffix = lastError ? ` (last error: ${lastError.message})` : '';
  throw new Error(`Timed out waiting for ${label}${suffix}`);
}

class Cdp {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
  }

  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket timed out')), 5000);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      this.ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket failed'));
      }, { once: true });
    });

    this.ws.addEventListener('message', async (event) => {
      let text = event.data;
      if (typeof text !== 'string') {
        if (typeof text?.text === 'function') text = await text.text();
        else text = Buffer.from(await text.arrayBuffer()).toString('utf8');
      }
      this.handleMessage(text);
    });
  }

  handleMessage(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.id != null) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message || 'CDP error'));
      else pending.resolve(message.result);
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') {
      this.exceptions.push(message.params?.exceptionDetails?.text || 'Uncaught exception');
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params?.type === 'error') {
      const text = (message.params.args || []).map((arg) => arg.value ?? arg.description ?? '').join(' ');
      this.consoleErrors.push(text);
    }
    const handlers = this.listeners.get(message.method);
    if (handlers) for (const handler of handlers) handler(message.params);
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
    return () => this.listeners.get(method)?.delete(handler);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(payload);
    });
  }

  async evaluate(expression, { awaitPromise = true } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description
        || result.exceptionDetails.text
        || 'Evaluation failed';
      throw new Error(detail);
    }
    return result.result?.value;
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}

async function waitForChrome(userDataDir, timeout = 15_000) {
  const portFile = join(userDataDir, 'DevToolsActivePort');
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const text = await readFile(portFile, 'utf8');
      const [portLine] = text.split('\n');
      const port = Number(portLine);
      if (port > 0) return port;
    } catch {
      /* Chrome is still starting. */
    }
    await sleep(60);
  }
  throw new Error('Chrome did not open a DevTools port');
}

async function pageWebSocket(port, timeout = 10_000) {
  return waitUntil('a page target', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    if (!response.ok) return null;
    const targets = await response.json();
    const page = targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
    return page?.webSocketDebuggerUrl || null;
  }, timeout);
}

async function screenshot(cdp, path) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  await writeFile(path, Buffer.from(shot.data, 'base64'));
}

async function run() {
  const outDir = join(process.cwd(), 'tests', 'screenshots');
  await mkdir(outDir, { recursive: true });

  const mock = await startMockServer();
  const httpOnly = await startMockServer({ websocket: false });
  const authMock = await startMockServer({ auth: 'hunter2' });

  const userDataDir = await mkdtemp(join(PROFILE_ROOT, 'glow-chrome-'));
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-features=Translate,MediaRouter,OptimizationHints',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1440,1500',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let chromeLog = '';
  chrome.stderr.on('data', (chunk) => {
    chromeLog += chunk.toString();
    if (chromeLog.length > 20_000) chromeLog = chromeLog.slice(-20_000);
  });

  let cdp = null;
  const checks = [];
  const check = (label) => {
    checks.push(label);
    console.log(`  ✓ ${label}`);
  };

  try {
    const debugPort = await waitForChrome(userDataDir);
    const wsUrl = await pageWebSocket(debugPort);
    cdp = new Cdp(wsUrl);
    await cdp.connect();

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1480,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const mockHost = `127.0.0.1:${mock.port}`;
    const siteUrl = `${mock.httpUrl}/?host=${encodeURIComponent(mockHost)}&connect=1`;

    console.log('\nReal WebSocket connection');
    await cdp.send('Page.navigate', { url: siteUrl });
    await waitUntil('page load', () => cdp.evaluate("document.readyState === 'complete'"));
    await waitUntil('WebSocket connection', () => cdp.evaluate("document.getElementById('statusText').textContent === 'Connected'"));
    await waitUntil('initial status', () => mock.bulb.light.output === false);
    check('the app connects over WebSocket');
    check('the connection detail names the bulb');

    const statusDetail = await cdp.evaluate("document.getElementById('connectionDetail').textContent");
    assert.match(statusDetail, /127\.0\.0\.1/);
    assert.match(statusDetail, /WebSocket/);

    await cdp.evaluate("document.getElementById('powerButton').click()");
    await waitUntil('power on command', () => mock.bulb.light.output === true);
    await waitUntil('bulb visual on', () => cdp.evaluate("document.getElementById('bulbStage').dataset.on === 'true'"));
    check('the power button turns the bulb on');

    await cdp.evaluate("document.querySelector('[data-scene-id=\"sunset\"]').click()");
    await waitUntil('sunset scene', () => mock.bulb.light.rgb.join(',') === '255,74,46');
    check('a scene sends an RGB command');

    await cdp.evaluate("document.getElementById('whiteTab').click()");
    await waitUntil('white tab', () => cdp.evaluate("document.getElementById('whitePanel').hidden === false"));
    await cdp.evaluate(`(() => {
      const range = document.getElementById('tempRange');
      range.value = '5800';
      range.dispatchEvent(new Event('input', { bubbles: true }));
      range.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitUntil('temperature command', () => mock.bulb.light.mode === 'cct' && mock.bulb.light.ct === 5800);
    check('the white tab sends a colour-temperature command');

    await cdp.evaluate(`(() => {
      const range = document.getElementById('brightnessRange');
      range.value = '35';
      range.dispatchEvent(new Event('input', { bubbles: true }));
      range.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitUntil('brightness command', () => mock.bulb.light.brightness === 35);
    check('brightness changes reach the bulb');

    await cdp.evaluate("document.getElementById('saveScene').click()");
    await waitUntil('saved scene', () => cdp.evaluate("JSON.parse(localStorage.getItem('glow.scenes') || '[]').length === 1"));
    assert.equal(await cdp.evaluate("document.getElementById('savedScenes').hidden"), false);
    check('the current state can be saved as a scene');

    assert.ok(mock.commands.length >= 4);
    assert.equal(mock.commands.at(-1).method, 'RGBCCT.Set');
    check('the mock received the expected JSON-RPC commands');

    await screenshot(cdp, join(outDir, 'desktop.png'));
    check('desktop screenshot captured');

    console.log('\nReload and auto-reconnect');
    await cdp.send('Page.navigate', { url: `${mock.httpUrl}/` });
    await waitUntil('auto reconnect', () => cdp.evaluate("document.getElementById('statusText').textContent === 'Connected'"));
    await waitUntil('status restored', () => cdp.evaluate("document.getElementById('whitePanel').hidden === false"));
    check('the saved bulb reconnects automatically after reload');
    check('the saved white-mode state is restored');

    console.log('\nHTTP fallback');
    await cdp.send('Page.navigate', {
      url: `${httpOnly.httpUrl}/?host=${encodeURIComponent(`127.0.0.1:${httpOnly.port}`)}&connect=1`,
    });
    await waitUntil('HTTP fallback', () => cdp.evaluate("document.getElementById('statusText').textContent === 'Connected · HTTP'"));
    await cdp.evaluate("document.getElementById('powerButton').click()");
    await waitUntil('HTTP command', () => httpOnly.bulb.light.output === true);
    check('the controller falls back to HTTP when WebSocket is unavailable');

    console.log('\nDigest authentication');
    await cdp.send('Page.navigate', {
      url: `${authMock.httpUrl}/?host=${encodeURIComponent(`127.0.0.1:${authMock.port}`)}&connect=1`,
    });
    await waitUntil('auth challenge', () => cdp.evaluate("document.getElementById('connectDialog').open && /authentication/i.test(document.getElementById('connectError').textContent)"));
    assert.equal(await cdp.evaluate("document.getElementById('advancedDetails').open"), true);
    check('an auth-enabled bulb asks for the password');
    await cdp.evaluate(`(() => {
      document.getElementById('passwordInput').value = 'hunter2';
      document.getElementById('connectForm').requestSubmit();
    })()`);
    await waitUntil('authenticated connection', () => cdp.evaluate("document.getElementById('statusText').textContent === 'Connected'"));
    await cdp.evaluate("document.getElementById('powerButton').click()");
    await waitUntil('authenticated command', () => authMock.bulb.light.output === true);
    check('digest authentication connects and controls the bulb');

    console.log('\nDemo mode');
    await cdp.send('Page.navigate', { url: `${mock.httpUrl}/?demo=1` });
    await waitUntil('demo status', () => cdp.evaluate("document.getElementById('statusText').textContent === 'Demo mode'"));
    const demoOn = await cdp.evaluate("document.getElementById('bulbStage').dataset.on");
    await cdp.evaluate("document.getElementById('powerButton').click()");
    await waitUntil('demo power toggle', () => cdp.evaluate(`document.getElementById('bulbStage').dataset.on !== '${demoOn}'`));
    await cdp.evaluate("document.querySelector('[data-scene-id=\"rose\"]').click()");
    await waitUntil('demo scene', () => cdp.evaluate("document.getElementById('bulbStage').dataset.on === 'true'"));
    check('demo mode works without a bulb');

    await cdp.evaluate("document.getElementById('statusPill').click()");
    await waitUntil('connect dialog', () => cdp.evaluate("document.getElementById('connectDialog').open === true"));
    check('the connect dialog opens from the status pill');
    await cdp.evaluate("document.getElementById('connectDialog').close()");

    const overflow = await cdp.evaluate('document.documentElement.scrollWidth - window.innerWidth');
    assert.ok(overflow <= 1, `desktop layout overflows by ${overflow}px`);
    check('desktop layout has no horizontal overflow');

    const wheelPixels = await cdp.evaluate(`(() => {
      const canvas = document.getElementById('colorWheel');
      const ctx = canvas.getContext('2d');
      const centre = [...ctx.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data];
      const edge = [...ctx.getImageData(canvas.width - 12, canvas.height / 2, 1, 1).data];
      return { centre, edge, token: document.getElementById('colorValue').textContent };
    })()`);
    assert.ok(wheelPixels.centre.slice(0, 3).every((v) => v > 235), 'wheel centre should be white');
    assert.ok(wheelPixels.edge[0] > 200 && wheelPixels.edge[1] < 120, 'wheel edge should be saturated');
    assert.equal(wheelPixels.token, '#FF46A2');
    check('the colour wheel is painted and the rose scene updates the readout');

    const columns = await cdp.evaluate("getComputedStyle(document.getElementById('scenes')).gridTemplateColumns.split(' ').length");
    assert.equal(columns, 4);
    check('scene cards use a balanced four-column grid');

    const pageHeight = await cdp.evaluate('document.documentElement.scrollHeight');
    assert.ok(pageHeight > 800, 'page should have real content height');
    await screenshot(cdp, join(outDir, 'demo-desktop.png'));

    console.log('\nMobile layout');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await cdp.send('Page.navigate', { url: `${mock.httpUrl}/?demo=1` });
    await waitUntil('mobile demo', () => cdp.evaluate("document.getElementById('statusText').textContent === 'Demo mode'"));
    const mobileOverflow = await cdp.evaluate('document.documentElement.scrollWidth - window.innerWidth');
    assert.ok(mobileOverflow <= 1, `mobile layout overflows by ${mobileOverflow}px`);
    await screenshot(cdp, join(outDir, 'demo-mobile.png'));
    check('mobile layout has no horizontal overflow');

    console.log('\nNarrow HTTP fallback layout');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 360,
      height: 780,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await cdp.send('Page.navigate', {
      url: `${httpOnly.httpUrl}/?host=${encodeURIComponent(`127.0.0.1:${httpOnly.port}`)}&connect=1`,
    });
    await waitUntil('narrow HTTP connection', () => cdp.evaluate("document.getElementById('statusText').textContent === 'Connected · HTTP'"));
    const narrowOverflow = await cdp.evaluate('document.documentElement.scrollWidth - window.innerWidth');
    assert.ok(narrowOverflow <= 1, `narrow layout overflows by ${narrowOverflow}px`);
    await screenshot(cdp, join(outDir, 'http-mobile.png'));
    check('the longest status label fits a 360px screen');

    if (cdp.exceptions.length) {
      throw new Error(`Uncaught page exceptions:\n${cdp.exceptions.join('\n')}`);
    }
    if (cdp.consoleErrors.length) {
      throw new Error(`console.error output:\n${cdp.consoleErrors.join('\n')}`);
    }
    check('no uncaught exceptions or console errors');

    console.log(`\nAll ${checks.length} browser checks passed.`);
    console.log(`Screenshots: ${outDir}`);
  } finally {
    cdp?.close();
    chrome.kill('SIGTERM');
    await Promise.race([
      new Promise((resolve) => chrome.once('exit', resolve)),
      sleep(2000),
    ]);
    if (chrome.exitCode == null) chrome.kill('SIGKILL');
    await mock.close();
    await httpOnly.close();
    await authMock.close();
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    if (process.env.SHOW_CHROME_LOG && chromeLog) console.log(chromeLog);
  }
}

run().catch((error) => {
  console.error('\nBrowser verification failed:', error.message);
  if (error.stack) console.error(error.stack);
  process.exitCode = 1;
});
