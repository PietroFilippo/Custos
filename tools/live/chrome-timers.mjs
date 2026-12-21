// Site timers and timed blocks of the Chrome version, tried in a real Chrome
// with a throwaway profile and local pages: node tools/live/chrome-timers.mjs
// Needs dist-chrome (npm run build). Takes about a minute.
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { start, sleep } from './chrome-labels/cdp.mjs';

const extension = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist-chrome');
const asks = `addEventListener('beforeunload', event => { fetch('/draft'); event.preventDefault(); event.returnValue = 'draft'; }); onbeforeunload = () => 'draft';`;
const requests = [];
const server = http.createServer((request, response) => {
  const host = request.headers.host.split(':')[0];
  requests.push(host + request.url);
  response.setHeader('content-type', 'text/html');
  response.end(`<!doctype html><title>${host}</title><textarea style="width:400px;height:200px"></textarea>` +
    (host.startsWith('asks') ? `<script>${asks}</script>` : '') +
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
  const chrome = await start({ extra: ['--headless=new', '--host-resolver-rules=MAP *.localhost 127.0.0.1', '--disable-features=HttpsUpgrades'] });
  const attach = async targetId => (await chrome.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  const targets = async () => (await chrome.send('Target.getTargets', { filter: [{}] })).targetInfos;
  async function run(session, expression) {
    const { result, exceptionDetails } = await chrome.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, session, 90000);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }
  const { id } = await chrome.send('Extensions.loadUnpacked', { path: extension });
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
  return { chrome, id, own, attach, targets, run, ask, send, tabs, tab, open, awake, until, rules };
}

async function shortLimits() {
  const b = await browserWithCustos();
  try {
    const manager = await b.attach((await b.chrome.send('Target.createTarget', { url: 'chrome://extensions/' })).targetId);
    await sleep(700);
    const info = JSON.parse(await b.run(manager, `new Promise(resolve => chrome.developerPrivate.getExtensionInfo('${b.id}', resolve)).then(info => JSON.stringify({ manifest: info.manifestErrors, runtime: info.runtimeErrors }))`));
    check('no errors in the manifest or at the start', !info.manifest.length && !info.runtime.length, [...info.manifest, ...info.runtime].map(error => error.message).join(' | '));

    await b.rules([['short.localhost', 5, 12], ['asks.localhost', 4, 0], ['short.preloads.localhost', 1, 60]]);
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
  } finally { await b.chrome.close(); }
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
  } finally { await b.chrome.close(); }
}

const outcomes = await Promise.allSettled([shortLimits(), sleepingWorker()]);
for (const { reason } of outcomes) if (reason) check('the run came to its end', false, reason.stack);
server.close();
server.closeAllConnections();
console.log(failed ? failed + ' failed' : 'All passed');
process.exit(failed ? 1 : 0);
