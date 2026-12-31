// Starts Chrome with a throwaway profile and talks to it over the DevTools
// pipe. Never the everyday profile, and never signed in to anything.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms); });

// X refuses headless Chrome (status 403), so the window is real but stands
// outside the screen. "shown" puts it on the screen.
export async function start({ shown = false, extra = [], size = '1280,1400' } = {}) {
  const profile = mkdtempSync(path.join(tmpdir(), 'custos-chrome-'));
  const browser = spawn(process.env.CUSTOS_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--disable-sync', '--mute-audio',
    '--disable-background-networking', '--disable-component-update', '--disable-default-apps',
    '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--window-size=' + size,
    ...(shown ? [] : ['--window-position=-3000,-3000', '--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding']),
    ...extra, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const [toBrowser, fromBrowser] = browser.stdio.slice(3);
  const waiting = new Map(), listeners = new Set();
  let next = 0, buffer = Buffer.alloc(0);
  const ended = new Promise(resolve => { browser.once('exit', code => {
    for (const { reject } of waiting.values()) reject(new Error('Chrome ended: ' + code));
    waiting.clear();
    resolve();
  }); });
  toBrowser.on('error', () => {});
  fromBrowser.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    for (let end; (end = buffer.indexOf(0)) >= 0;) {
      const message = JSON.parse(buffer.subarray(0, end).toString('utf8'));
      buffer = buffer.subarray(end + 1);
      if (!message.id) { for (const listener of listeners) listener(message); continue; }
      const call = waiting.get(message.id);
      if (!call) continue;
      waiting.delete(message.id);
      clearTimeout(call.timer);
      if (message.error) call.reject(new Error(call.method + ': ' + message.error.message)); else call.resolve(message.result);
    }
  });
  const send = (method, params = {}, sessionId, timeout = 30000) => new Promise((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(method + ': no answer')); }, timeout);
    waiting.set(id, { resolve, reject, method, timer });
    toBrowser.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
  });
  async function close() {
    await send('Browser.close', {}, undefined, 5000).catch(() => {});
    await Promise.race([ended, sleep(6000)]);
    if (browser.exitCode === null && browser.signalCode === null) browser.kill();
    await sleep(500);
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 400 }); } catch { /* Windows still holds a file */ }
  }
  return { send, on: listener => listeners.add(listener), close };
}

// Follows every page, frame and worker, with all their requests: the third,
// fully separate count in the self-test.
export async function watch(chrome) {
  const targets = new Map(), contexts = new Map(), requests = new Map();
  const filter = [{ type: 'browser', exclude: true }, { type: 'tab', exclude: true }, {}];
  const quiet = promise => promise.catch(() => {});
  chrome.on(({ method, params, sessionId }) => {
    const request = params?.requestId && requests.get(sessionId + '|' + params.requestId);
    if (method === 'Target.attachedToTarget') {
      const session = params.sessionId;
      targets.set(session, { ...params.targetInfo });
      contexts.set(session, new Map());
      quiet(chrome.send('Network.enable', { maxTotalBufferSize: 100e6, maxResourceBufferSize: 50e6 }, session));
      quiet(chrome.send('Runtime.enable', {}, session));
      if (/page|iframe/.test(params.targetInfo.type)) quiet(chrome.send('Page.enable', {}, session));
      quiet(chrome.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter }, session));
      quiet(chrome.send('Runtime.runIfWaitingForDebugger', {}, session));
    } else if (method === 'Target.targetInfoChanged') {
      for (const target of targets.values()) if (target.targetId === params.targetInfo.targetId) target.url = params.targetInfo.url;
    } else if (method === 'Runtime.executionContextCreated') contexts.get(sessionId)?.set(params.context.id, params.context);
    else if (method === 'Runtime.executionContextDestroyed') contexts.get(sessionId)?.delete(params.executionContextId);
    else if (method === 'Runtime.executionContextsCleared') contexts.get(sessionId)?.clear();
    else if (method === 'Network.requestWillBeSent') requests.set(sessionId + '|' + params.requestId, { url: params.request.url, method: params.request.method, type: params.type, target: targets.get(sessionId)?.type, at: params.wallTime });
    else if (method === 'Network.responseReceived' && request) request.status = params.response.status;
    else if (method === 'Network.loadingFinished' && request) request.finished = true;
    else if (method === 'Network.loadingFailed' && request) request.failed = params.errorText;
  });
  await chrome.send('Target.setDiscoverTargets', { discover: true, filter }); // a new page can get its address later
  await chrome.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter });
  async function wanted(is, what) {
    for (let i = 0; i < 80; i += 1) {
      const session = [...targets].find(([key, target]) => contexts.get(key).size && is(target, key))?.[0];
      if (session) return session;
      await sleep(100);
    }
    throw new Error(what + ' did not open');
  }
  async function open(url = 'about:blank') {
    const { targetId } = await chrome.send('Target.createTarget', { url });
    return wanted(target => target.targetId === targetId, 'the new page');
  }
  // A page that opened by itself, such as a side panel.
  const find = (url, { except } = {}) => wanted((target, key) => target.url === url && key !== except, url);
  async function run(session, expression, { world = null } = {}) {
    const context = [...contexts.get(session).values()].find(item => world ? item.origin === world : item.auxData?.isDefault);
    const { result, exceptionDetails } = await chrome.send('Runtime.evaluate', { expression, contextId: context?.id, returnByValue: true, awaitPromise: true, userGesture: true }, session);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }
  async function press(session, x, y) {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await chrome.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 }, session);
    }
  }
  return { targets, contexts, requests, open, find, run, press };
}
