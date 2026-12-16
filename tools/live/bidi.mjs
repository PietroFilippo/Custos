// Minimal WebDriver BiDi driver for Zen or Firefox, with no dependencies.
// Firefox-based browsers speak BiDi natively (`--remote-debugging-port`), and
// `webExtension.install` loads an unpacked add-on as a temporary add-on, the
// same as about:debugging. This is what lets Custos be tested in a real Gecko
// browser without a browser-control extension.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const candidates = [
  process.env.CUSTOS_BROWSER,
  'C:/Program Files/Zen Browser/zen.exe',
  'C:/Program Files/Mozilla Firefox/firefox.exe',
  'C:/Program Files (x86)/Mozilla Firefox/firefox.exe',
  '/Applications/Zen.app/Contents/MacOS/zen',
  '/Applications/Zen Browser.app/Contents/MacOS/zen',
  '/Applications/Firefox.app/Contents/MacOS/firefox',
  '/usr/bin/zen-browser',
  '/usr/bin/zen',
  '/usr/bin/firefox',
  '/snap/bin/firefox',
];

export function findBrowser() {
  const found = candidates.find(candidate => candidate && existsSync(candidate));
  if (!found) throw new Error('No Zen or Firefox found. Set CUSTOS_BROWSER to the browser executable.');
  return found;
}

export class BiDiSession {
  constructor(ws, proc) {
    this.ws = ws;
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
    const rejectAll = reason => {
      this.closed = true;
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error(reason));
      }
      this.pending.clear();
    };
    ws.addEventListener('close', () => rejectAll('WebDriver BiDi connection closed'));
    ws.addEventListener('error', () => rejectAll('WebDriver BiDi socket error'));
    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject, method, timer } = this.pending.get(message.id);
        clearTimeout(timer);
        this.pending.delete(message.id);
        if (message.type === 'error') reject(new Error(method + ': ' + message.error + ': ' + message.message));
        else resolve(message.result);
      } else if (message.type === 'event') {
        for (const listener of this.listeners) listener(message);
      }
    });
  }

  send(method, params = {}, timeoutMs = 30000) {
    if (this.closed) return Promise.reject(new Error(method + ': WebDriver BiDi connection closed'));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(method + ': timed out after ' + timeoutMs + ' ms'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, method, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  on(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Runs in the page's own realm (not a content script). Returns the JSON
  // value of the expression; wrap results in JSON.stringify for objects.
  async evaluate(context, expression, { awaitPromise = true } = {}) {
    const result = await this.send('script.evaluate', {
      target: { context },
      expression,
      awaitPromise,
      resultOwnership: 'none',
    });
    if (result.type === 'exception') {
      throw new Error('evaluate: ' + (result.exceptionDetails?.text || JSON.stringify(result.exceptionDetails).slice(0, 400)));
    }
    return result.result?.value;
  }

  async close() {
    try {
      await Promise.race([this.send('browser.close'), new Promise(resolve => setTimeout(resolve, 5000))]);
    } catch {
      // The browser may already be gone.
    }
    try { this.ws.close(); } catch {}
    await new Promise(resolve => {
      if (this.proc.exitCode != null) return resolve();
      const timer = setTimeout(() => { this.proc.kill(); resolve(); }, 5000);
      this.proc.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
}

export async function launch({ browser = findBrowser(), profile, headless = true, width = 1280, height = 1000, port = 0 } = {}) {
  const args = [
    '--remote-debugging-port=' + (port || 9300 + Math.floor(Math.random() * 600)),
    '--no-remote',
    '--profile', path.resolve(profile),
    '--window-size=' + width + ',' + height,
  ];
  if (headless) args.push('--headless');
  // On Windows a launcher process starts the browser and exits; this keeps it
  // (and the BiDi address it prints) attached until the browser closes.
  if (process.platform === 'win32') args.push('--wait-for-browser');
  const proc = spawn(browser, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let output = '';
    const wsUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The browser did not start WebDriver BiDi in time.\n' + output.slice(-2000))), 45000);
      const onData = chunk => {
        output += chunk;
        const match = output.match(/WebDriver BiDi listening on (ws:\/\/\S+)/);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      };
      proc.stderr.on('data', onData);
      proc.stdout.on('data', onData);
      proc.once('exit', code => { clearTimeout(timer); reject(new Error('The browser exited (' + code + ') before BiDi started. Is the profile in use?\n' + output.slice(-2000))); });
    });
    const ws = new WebSocket(wsUrl + '/session');
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('Could not connect to ' + wsUrl)), { once: true });
    });
    const session = new BiDiSession(ws, proc);
    await session.send('session.new', {
      capabilities: { alwaysMatch: { acceptInsecureCerts: true, unhandledPromptBehavior: { default: 'ignore' } } },
    });
    return session;
  } catch (error) {
    try { proc.kill(); } catch {}
    throw error;
  }
}
