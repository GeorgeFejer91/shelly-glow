#!/usr/bin/env node
/* Production smoke test: opens the deployed GitHub Pages URL in headless
   Chrome, exercises demo mode, then controls a mock bulb running on loopback
   with the Local Network Access permission granted. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { startMockServer } from './mock-shelly.mjs';

const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const PROFILE_ROOT = '/tmp/opencode';
const SITE = process.env.DEPLOYED_URL || 'https://georgefejer91.github.io/shelly-glow/';
const ORIGIN = new URL(SITE).origin;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(label, fn, timeout = 20_000, interval = 100) {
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
  throw new Error(`Timed out waiting for ${label}${lastError ? ` (${lastError.message})` : ''}`);
}

class Cdp {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
    this.failedRequests = [];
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
      this.consoleErrors.push(
        (message.params.args || []).map((arg) => arg.value ?? arg.description ?? '').join(' '),
      );
    }
    if (message.method === 'Network.loadingFailed') {
      this.failedRequests.push(
        `${message.params?.errorText || 'failed'} ${message.params?.blockedReason || ''}`.trim(),
      );
    }
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description
        || result.exceptionDetails.text
        || 'Evaluation failed',
      );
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

async function waitForChrome(userDataDir, timeout = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const text = await readFile(join(userDataDir, 'DevToolsActivePort'), 'utf8');
      const port = Number(text.split('\n')[0]);
      if (port > 0) return port;
    } catch {
      /* Chrome is still starting. */
    }
    await sleep(60);
  }
  throw new Error('Chrome did not open a DevTools port');
}

async function pageWebSocket(port, timeout = 15_000) {
  return waitUntil('a page target', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    if (!response.ok) return null;
    const targets = await response.json();
    return targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl)
      ?.webSocketDebuggerUrl || null;
  }, timeout);
}

async function grantLocalNetwork(cdp) {
  try {
    // The permission descriptors are not accepted by Browser.setPermission,
    // but the lower-level grantPermissions command understands them.
    await cdp.send('Browser.grantPermissions', {
      origin: ORIGIN,
      permissions: ['localNetwork', 'loopbackNetwork'],
    });
    return true;
  } catch (error) {
    console.log(`  – could not grant local network access: ${error.message}`);
    return false;
  }
}

async function run() {
  const outDir = join(process.cwd(), 'tests', 'screenshots');
  await mkdir(outDir, { recursive: true });

  const mock = await startMockServer();
  const userDataDir = await mkdtemp(join(PROFILE_ROOT, 'glow-deployed-'));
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

  let cdp = null;
  let checks = 0;
  const check = (label) => {
    checks += 1;
    console.log(`  ✓ ${label}`);
  };

  try {
    const debugPort = await waitForChrome(userDataDir);
    cdp = new Cdp(await pageWebSocket(debugPort));
    await cdp.connect();

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1480,
      deviceScaleFactor: 1,
      mobile: false,
    });

    console.log(`\nDeployed shell — ${SITE}`);
    await cdp.send('Page.navigate', { url: `${SITE}?demo=1` });
    await waitUntil('demo boot', () => cdp.evaluate("document.getElementById('statusText')?.textContent === 'Demo mode'"));

    assert.match(await cdp.evaluate('document.title'), /Glow/);
    assert.equal(await cdp.evaluate("document.querySelectorAll('.scene-card').length"), 8);
    const demoOn = await cdp.evaluate("document.getElementById('bulbStage').dataset.on");
    await cdp.evaluate("document.getElementById('powerButton').click()");
    await waitUntil('demo power', () => cdp.evaluate(`document.getElementById('bulbStage').dataset.on !== '${demoOn}'`));
    await cdp.evaluate("document.querySelector('[data-scene-id=\\\"ocean\\\"]').click()");
    await waitUntil('demo scene', () => cdp.evaluate("document.getElementById('colorValue').textContent === '#0094FF'"));
    check('the deployed page loads and demo mode works');
    check('all eight scenes and the colour readout are wired up');

    await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true })
      .then((shot) => writeFile(join(outDir, 'deployed-demo.png'), Buffer.from(shot.data, 'base64')));
    check('deployed screenshot captured');

    console.log('\nDeployed page → local bulb');
    assert.ok(await grantLocalNetwork(cdp), 'local-network permission should be grantable for the deployed origin');

    const host = `127.0.0.1:${mock.port}`;
    await cdp.send('Page.navigate', {
      url: `${SITE}?host=${encodeURIComponent(host)}&connect=1`,
    });
    await waitUntil(
      'production connection to the mock bulb',
      () => cdp.evaluate("/^(Connected|Connected · HTTP)$/.test(document.getElementById('statusText').textContent)"),
      25_000,
    );
    const transport = await cdp.evaluate("document.getElementById('connectionDetail').textContent");
    console.log(`  transport: ${transport}`);
    check('the HTTPS page reaches a private-network bulb');

    await cdp.evaluate("document.getElementById('powerButton').click()");
    await waitUntil('command reaches the bulb', () => mock.bulb.light.output === true);
    await cdp.evaluate("document.querySelector('[data-scene-id=\\\"forest\\\"]').click()");
    await waitUntil('scene reaches the bulb', () => mock.bulb.light.rgb.join(',') === '56,190,105');
    check('power and scene changes reach the local bulb');

    await sleep(600);
    if (cdp.exceptions.length) throw new Error(`Page exceptions:\n${cdp.exceptions.join('\n')}`);
    if (cdp.consoleErrors.length) throw new Error(`console.error output:\n${cdp.consoleErrors.join('\n')}`);
    check('no page exceptions or console errors');

    console.log(`\nAll ${checks} production checks passed.`);
  } finally {
    cdp?.close();
    chrome.kill('SIGTERM');
    await Promise.race([new Promise((resolve) => chrome.once('exit', resolve)), sleep(2000)]);
    if (chrome.exitCode == null) chrome.kill('SIGKILL');
    await mock.close();
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((error) => {
  console.error('\nDeployed verification failed:', error.message);
  process.exitCode = 1;
});
