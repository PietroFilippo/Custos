// Site timers, timed blocks, the adult list and SafeSearch of the Chrome
// version, tried in a real Chrome with a throwaway profile. Every address leads
// to this computer: node tools/live/chrome-check.mjs
// Needs dist-chrome (npm run build). Takes about a minute.
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { start, sleep } from './chrome-labels/cdp.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const listed = gunzipSync(readFileSync(path.join(root, 'data/adult-domains.txt.gz'))).toString('latin1').split('\n').filter(domain => /^[a-z]{8,12}\.com$/.test(domain));
const asks = `addEventListener('beforeunload', event => { fetch('/draft'); event.preventDefault(); event.returnValue = 'draft'; }); onbeforeunload = () => 'draft';`;
const requests = [];
const server = http.createServer((request, response) => {
  const host = request.headers.host.split(':')[0];
  requests.push(host + request.url);
  if (request.url === '/own-worker.js') {
    response.setHeader('content-type', 'text/javascript');
    return response.end(`oninstall = () => skipWaiting(); onactivate = event => event.waitUntil(clients.claim());
      onfetch = event => { if (event.request.mode === 'navigate') event.respondWith(new Response('<!doctype html><title>stored</title>', { headers: { 'content-type': 'text/html' } })); };`);
  }
  response.setHeader('content-type', 'text/html');
  response.end(`<!doctype html><title>${host}</title><textarea style="width:400px;height:200px"></textarea>` +
    (host.startsWith('asks') ? `<script>${asks}</script>` : '') +
    (host.startsWith('stores') ? `<script>navigator.serviceWorker.register('/own-worker.js'); navigator.serviceWorker.ready.then(() => { document.title = 'ready'; });</script>` : '') +
    (request.url.startsWith('/frame-of-listed') ? `<iframe src="http://${listed[1]}:${port}/framed"></iframe>` : '') +
    (host.startsWith('frames') ? `<iframe src="http://short.localhost:${port}/framed"></iframe>` : '') +
    (host.startsWith('preloads') ? `<script type="speculationrules">{"prerender":[{"source":"list","urls":["http://short.preloads.localhost:${port}/ahead"],"eagerness":"immediate"}]}</script>` : ''));
});
await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });
const { port } = server.address();
const at = (host, rest = '/') => `http://${host}.localhost:${port}${rest}`;

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed += 1;
  console.log((ok ? 'ok      ' : 'FAILED  ') + name + (detail === '' ? '' : ': ' + detail));
}

// Attached only to pages of Custos: a debugger keeps a worker awake, and stops
// Chrome from loading pages ahead of time.
async function browserWithCustos() {
  // Chrome writes its index of the rules into the folder it loads, so each has its own.
  const copy = mkdtempSync(path.join(tmpdir(), 'custos-copy-'));
  cpSync(path.join(root, 'dist-chrome'), copy, { recursive: true, filter: file => !file.includes('_metadata') });
  const chrome = await start({ extra: ['--headless=new', '--host-resolver-rules=MAP * 127.0.0.1', '--disable-features=HttpsUpgrades'] });
  const attach = async targetId => (await chrome.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  const targets = async () => (await chrome.send('Target.getTargets', { filter: [{}] })).targetInfos;
  async function run(session, expression) {
    const { result, exceptionDetails } = await chrome.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, session, 90000);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }
  const { id } = await chrome.send('Extensions.loadUnpacked', { path: copy });
  const own = `chrome-extension://${id}/`;
  await sleep(1500);
  const { targetId } = await chrome.send('Target.createTarget', { url: own + 'options.html' });
  const settings = await attach(targetId);
  await sleep(700);
  const ask = expression => run(settings, expression);
  const send = message => ask(`browser.runtime.sendMessage(${JSON.stringify(message)})`);
  const tabs = () => ask(`browser.tabs.query({}).then(tabs => tabs.map(({ id, url, title, active }) => ({ id, url, title, active })))`);
  const tab = async id => (await tabs()).find(item => item.id === id);
  const open = url => ask(`browser.tabs.create({ url: ${JSON.stringify(url)} }).then(tab => tab.id)`);
  const awake = async () => (await targets()).some(target => target.type === 'service_worker' && target.url.startsWith(own));
  async function until(is, seconds) {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(50)) if (await is()) return true;
    return false;
  }
  const rules = list => send({ type: 'saveRules', rules: list.map(([domain, closeAfterSec, blockDurationSec]) => (
    { id: domain, domain, closeAfterSec, blockAfterClose: blockDurationSec > 0, blockDurationSec: blockDurationSec || 60, enabled: true })) });
  async function errors() {
    const manager = await attach((await chrome.send('Target.createTarget', { url: 'chrome://extensions/' })).targetId);
    await sleep(700);
    return JSON.parse(await run(manager, `new Promise(resolve => chrome.developerPrivate.getExtensionInfo('${id}', resolve)).then(info => JSON.stringify([...info.manifestErrors, ...info.runtimeErrors].map(error => error.message)))`));
  }
  async function close() {
    await chrome.close();
    rmSync(copy, { recursive: true, force: true, maxRetries: 8, retryDelay: 400 });
  }
  return { chrome, close, own, attach, targets, ask, send, tab, open, awake, until, rules, errors };
}

async function shortLimits() {
  const b = await browserWithCustos();
  try {
    await b.rules([['short.localhost', 5, 12], ['asks.localhost', 4, 0], ['short.preloads.localhost', 1, 60], ['stores.localhost', 3, 60]]);
    let opened = Date.now();
    const tab = await b.open(at('short'));
    const closed = await b.until(async () => !await b.tab(tab), 12);
    check('a limit of 5 s closes the tab', closed && Math.abs(Date.now() - opened - 5000) < 1000, ((Date.now() - opened) / 1000).toFixed(1) + ' s');

    const { blocks } = await b.send({ type: 'getState' });
    const ends = blocks['short.localhost']?.until;
    const before = requests.length;
    for (const [name, url] of [['the site', at('short')], ['a part of it', at('www.short', '/deep?a=1#b')], ['its name with a dot at the end', at('short').replace('localhost:', 'localhost.:')]]) {
      const id = await b.open(url);
      const shown = await b.until(async () => (await b.tab(id))?.url.startsWith(b.own + 'blocked.html'), 4);
      const { url: where } = await b.tab(id);
      check('blocked: ' + name, shown && where.includes('domain=short.localhost') && where.includes('until=' + ends), shown ? '' : where);
      if (shown) await b.ask(`browser.tabs.remove(${id})`);
    }
    await b.open(at('frames'));
    await sleep(700);
    check('nothing of a blocked site was asked for, not even in a frame', !requests.slice(before).some(url => /^(www\.)?short/.test(url)), requests.slice(before).join(' '));

    const waiting = await b.open(at('short'));
    const over = await b.until(async () => (await b.ask('browser.declarativeNetRequest.getDynamicRules()')).length === 0, 15);
    const late = Date.now() - ends;
    check('the rule goes when the block ends', over && late > -50 && late < 1500, late + ' ms late');
    await b.ask(`browser.tabs.update(${waiting}, { url: ${JSON.stringify(at('short'))} })`);
    check('the site opens again', await b.until(async () => (await b.tab(waiting))?.title === 'short.localhost', 4));
    await b.ask(`browser.tabs.remove(${waiting})`);

    // A page with something half written, which wants to ask "Leave site?".
    const asking = await b.open(at('asks'));
    opened = Date.now();
    await sleep(400);
    const page = await b.attach((await b.targets()).find(target => target.url === at('asks')).targetId);
    for (const type of ['mousePressed', 'mouseReleased']) await b.chrome.send('Input.dispatchMouseEvent', { type, x: 100, y: 60, button: 'left', clickCount: 1 }, page);
    await b.chrome.send('Input.insertText', { text: 'half a post' }, page);
    const gone = await b.until(async () => !await b.tab(asking), 12);
    check('a page that asks "Leave site?" closes all the same', gone && Date.now() - opened < 5500, ((Date.now() - opened) / 1000).toFixed(1) + ' s');
    check('it was told that it is left, and could save its draft', requests.includes('asks.localhost/draft'));

    // A page that has Chrome load a blocked one ahead of time stays where it is.
    const hidden = await b.open(at('short.preloads'));
    await b.until(async () => !await b.tab(hidden), 6);
    const preloads = await b.open(at('preloads'));
    await sleep(1200);
    check('a blocked page loaded ahead of time leaves the page in front alone', (await b.tab(preloads)).title === 'preloads.localhost' && !requests.includes('short.preloads.localhost/ahead'));

    // A site that answers from a worker of its own gets past the rules.
    const stores = await b.open(at('stores'));
    const ready = await b.until(async () => (await b.tab(stores))?.title === 'ready', 2.5);
    await b.until(async () => !await b.tab(stores), 6);
    const stored = await b.open(at('stores'));
    check('a blocked site that opens from what it stored is sent away', ready && await b.until(async () => (await b.tab(stored))?.url.startsWith(b.own + 'blocked.html?domain=stores.localhost'), 3), (await b.tab(stored))?.url.split('?')[0]);
  } finally { await b.close(); }
}

// Every new installation starts with the adult list on.
async function lists() {
  const b = await browserWithCustos();
  try {
    const rulesets = () => b.ask('browser.declarativeNetRequest.getEnabledRulesets().then(ids => ids.sort().join())');
    check('a new installation blocks adult sites', await b.until(async () => await rulesets() === 'adult', 6), await rulesets());
    const site = (domain, rest = '/') => `http://${domain}:${port}${rest}`;
    const before = requests.length;
    const stopper = await b.attach((await b.targets()).find(target => target.url.startsWith(b.own + 'options.html')).targetId);
    await b.chrome.send('ServiceWorker.enable', {}, stopper);
    for (const [name, address, asleep] of [['a listed site', site(listed[0])], ['a part of it', site('www.' + listed[0], '/a?b=1#c')], ['a listed site, with the worker stopped', site(listed[2]), true]]) {
      if (asleep) await b.chrome.send('ServiceWorker.stopAllWorkers', {}, stopper);
      const id = await b.open(address);
      const named = await b.until(async () => { const { url, title } = await b.tab(id); return url.startsWith(b.own + 'blocked.html?reason=adult&domain=' + (asleep ? listed[2] : listed[0])) && title.startsWith(asleep ? listed[2] : listed[0]); }, 4);
      check('blocked, and named on the block page: ' + name, named, named ? '' : (await b.tab(id)).url.split('?')[1]);
      await b.ask(`browser.tabs.remove(${id})`);
    }
    await b.open(site('free.test', '/frame-of-listed'));
    const similar = await b.open(site('not' + listed[0]));
    await sleep(700);
    const asked = requests.slice(before).filter(url => !url.endsWith('/favicon.ico'));
    check('nothing of a listed site was asked for, not even in a frame', asked.length === 2 && asked[0] === 'free.test/frame-of-listed' && asked[1] === 'not' + listed[0] + '/', asked.length + ' requests');
    check('a name that only ends in the same way opens', (await b.tab(similar)).title === 'not' + listed[0]);

    const searches = [['www.google.com', '/search?q=a', 'safe=active'], ['www.google.com.br', '/search?safe=active&q=a&safe=off', 'safe=active'], ['www.bing.com', '/images/search?q=a&adlt=off', 'adlt=strict'],
      ['duckduckgo.com', '/?q=a&kp=-2', 'kp=1'], ['search.brave.com', '/search?q=a', 'safesearch=strict']];
    // What Chrome asks for in the end; these sites themselves are not there.
    await b.ask(`browser.webRequest.onBeforeRequest.addListener(({ url }) => { globalThis.asked = url; }, { urls: ['<all_urls>'], types: ['main_frame'] })`);
    const search = async (host, rest) => {
      const id = await b.open(site(host, rest));
      await sleep(500);
      await b.ask(`browser.tabs.remove(${id})`);
      return b.ask('new URL(asked).search');
    };
    check('without SafeSearch a search stays as it is', await search(...searches[0]) === '?q=a');
    await b.send({ type: 'saveAdultSites', enabled: true, safeSearch: true });
    for (const [host, rest, wanted] of searches) {
      const query = await search(host, rest);
      const key = wanted.split('=')[0];
      check('SafeSearch on ' + host, query.includes('q=a') && query.split('&').filter(part => part.replace('?', '').startsWith(key + '=')).join() === wanted, query);
    }
    await b.send({ type: 'saveAdultSites', enabled: false });
    const off = await b.open(site(listed[0]));
    check('with the protection off, a listed site opens', await rulesets() === '' && await b.until(async () => (await b.tab(off)).title === listed[0], 4));
    const info = await b.errors();
    check('no errors in the manifest or along the way', !info.length, info.join(' | '));
  } finally { await b.close(); }
}

// The worker sleeps while the time runs: everything has to come back by itself.
async function sleepingWorker() {
  const b = await browserWithCustos();
  try {
    await b.rules([['long.localhost', 40, 8]]);
    const stopper = await b.attach((await b.targets()).find(target => target.url.startsWith(b.own + 'options.html')).targetId);
    await b.chrome.send('ServiceWorker.enable', {}, stopper);
    // Settings, in front, would wake it again at once.
    const stop = async () => { await sleep(300); await b.chrome.send('ServiceWorker.stopAllWorkers', {}, stopper); await sleep(300); return !await b.awake(); };
    const opened = Date.now();
    const tab = await b.open(at('long'));
    await sleep(3000);
    const slept = await stop();
    await sleep(Math.max(0, opened + 33000 - Date.now()));
    const again = await stop();
    const closed = await b.until(async () => !await b.tab(tab), 20);
    const took = (Date.now() - opened) / 1000;
    check('a limit of 40 s holds with the worker stopped at 3 s and 33 s', slept && again && closed && Math.abs(took - 40) < 2, took.toFixed(1) + ' s' + (slept && again ? '' : ', but the worker did not stop'));
    const { blocks } = await b.send({ type: 'getState' });
    await b.open(at('free'));
    const asleep = await stop();
    const blocked = await b.open(at('long'));
    check('the block holds with the worker stopped', asleep && await b.until(async () => (await b.tab(blocked))?.url.startsWith(b.own + 'blocked.html'), 3));
    await b.ask(`browser.tabs.remove(${blocked})`);
    const asleepAgain = await stop();
    const over = await b.until(async () => (await b.ask('browser.declarativeNetRequest.getDynamicRules()')).length === 0, 15);
    const late = Date.now() - blocks['long.localhost'].until;
    check('and ends with the worker stopped', asleepAgain && over && late > -50 && late < 2500, late + ' ms late');
  } finally { await b.close(); }
}

const outcomes = await Promise.allSettled([shortLimits(), sleepingWorker(), lists()]);
for (const { reason } of outcomes) if (reason) check('the run came to its end', false, reason.stack);
server.close();
server.closeAllConnections();
console.log(failed ? failed + ' failed' : 'All passed');
process.exit(failed ? 1 : 0);
