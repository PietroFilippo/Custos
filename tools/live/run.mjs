#!/usr/bin/env node
// Live check of Custos against the real X in Zen (or Firefox), driven over
// WebDriver BiDi. See tools/live/README.md.
//
//   npm run live -- login                 sign in to X once in a dedicated test profile
//   npm run live                          check the default pages
//   npm run live -- https://x.com/NASA    check specific pages
//   npm run live -- --anon --capture ...  logged out, and save X's responses as fixtures
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { findBrowser, launch } from './bidi.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const persistentProfile = path.join(root, '.live-profile');

const args = process.argv.slice(2);
const flags = new Map();
const positional = [];
for (const arg of args) {
  const match = arg.match(/^--([^=]+)(?:=(.*))?$/);
  if (match) flags.set(match[1], match[2] ?? true);
  else positional.push(arg);
}
const command = positional[0] === 'login' ? 'login' : 'check';
const urls = positional.filter(value => /^https?:\/\//.test(value));
const headless = !flags.has('headed') && command !== 'login';
const waitSec = Number(flags.get('wait') || 12);
const scrolls = Number(flags.get('scroll') ?? 2);
const capture = flags.has('capture');
const anonymous = flags.has('anon') || (command === 'check' && !existsSync(persistentProfile));

// Settings the check runs with. "full" is labels + classifier with profile
// protection for flagged accounts, so every page-side path is exercised.
const presets = {
  full: {
    x: { labeled: true, model: true, sensitivity: 'balanced', replaceText: false, groupMedia: false },
    profile: { images: 'flagged', avatars: true, banners: true, names: true, collapse: true, markers: true },
  },
  labels: { x: { labeled: true, model: false }, profile: { images: 'off', names: false, collapse: false } },
  off: { x: { labeled: false, model: false }, profile: { images: 'off', names: false, collapse: false } },
};
const settings = presets[flags.get('settings') || 'full'];
if (!settings) throw new Error('Unknown --settings; use ' + Object.keys(presets).join(', '));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outDir = path.resolve(String(flags.get('out') || path.join(root, 'artifacts', 'live', stamp)));

function writePrefs(profile) {
  mkdirSync(profile, { recursive: true });
  const prefs = {
    // MV3 host permissions are granted for the temporary add-on.
    'extensions.originControls.grantByDefault': true,
    'browser.shell.checkDefaultBrowser': false,
    'app.update.enabled': false,
    'app.update.auto': false,
    'datareporting.policy.dataSubmissionEnabled': false,
    'toolkit.telemetry.reportingpolicy.firstRun': false,
    'browser.aboutwelcome.enabled': false,
    'zen.welcome-screen.seen': true,
  };
  writeFileSync(path.join(profile, 'user.js'), Object.entries(prefs)
    .map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`).join('\n') + '\n');
}

// A temporary copy of the add-on with the bridge scripts added. The real
// manifest is never modified.
function buildTestCopy() {
  for (const generated of ['classifier-runtime.js', 'classifier-worker.js', 'sacred-art-list.js', 'models', 'wasm']) {
    if (!existsSync(path.join(root, generated))) throw new Error('Missing ' + generated + '; run `npm run build` first.');
  }
  const target = mkdtempSync(path.join(tmpdir(), 'custos-live-ext-'));
  const skip = new Set(['.git', 'node_modules', 'artifacts', 'design', 'dist', 'docs', 'test', 'tools', 'scripts', '.live-profile', '.model-corpus', 'coverage']);
  cpSync(root, target, {
    recursive: true,
    filter: source => {
      const relative = path.relative(root, source);
      if (!relative) return true;
      const first = relative.split(path.sep)[0];
      return !skip.has(first) && !first.startsWith('.env');
    },
  });
  const manifest = JSON.parse(readFileSync(path.join(target, 'manifest.json'), 'utf8'));
  writeFileSync(path.join(target, 'live-test-config.js'), 'globalThis.CUSTOS_LIVE_TEST = ' + JSON.stringify({ settings }) + ';\n');
  cpSync(path.join(here, 'bridge-background.js'), path.join(target, 'live-bridge-background.js'));
  cpSync(path.join(here, 'bridge-content.js'), path.join(target, 'live-bridge-content.js'));
  manifest.background.scripts.push('live-test-config.js', 'live-bridge-background.js');
  manifest.content_scripts.push({ matches: manifest.content_scripts[0].matches, js: ['live-bridge-content.js'], run_at: 'document_start' });
  writeFileSync(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return target;
}

// Runs in X's page realm and asks the background bridge for its report.
const bridgeCall = message => `new Promise((resolve) => {
  const id = 'r' + Math.random().toString(36).slice(2);
  const timer = setTimeout(() => { removeEventListener('message', onReply); resolve(JSON.stringify({ ok: false, error: 'bridge timeout' })); }, 8000);
  function onReply(event) {
    if (event.source !== window || event.data?.custosLiveReply !== id) return;
    removeEventListener('message', onReply);
    clearTimeout(timer);
    resolve(event.data.payload);
  }
  addEventListener('message', onReply);
  postMessage({ custosLiveRequest: id, payload: ${JSON.stringify(JSON.stringify(message))} }, '*');
})`;

// Page summary: what X rendered versus what Custos recognized. Media is
// found by its image host and path, independent of X's markup, so a markup
// change shows up as media that Custos never picked up.
const pageSummary = `(() => {
  const mediaPath = /^\\/(media|tweet_video_thumb|ext_tw_video_thumb|amplify_video_thumb|card_img)\\//;
  const custosUi = '.tabcloser-media-overlay, .tabcloser-lightbox, .tabcloser-controls';
  const visible = element => { const rect = element.getBoundingClientRect(); return rect.width >= 40 && rect.height >= 40; };
  const media = [];
  for (const element of document.querySelectorAll('img[src], video')) {
    if (element.closest(custosUi)) continue;
    let url;
    try { url = new URL(element.currentSrc || element.src || element.poster || ''); } catch { continue; }
    const isVideo = element.tagName === 'VIDEO';
    if (!isVideo && !(url.hostname === 'pbs.twimg.com' && mediaPath.test(url.pathname))) continue;
    if (!visible(element)) continue;
    const root = element.closest('[data-tabcloser-media-state]');
    media.push({
      kind: isVideo ? 'video' : url.pathname.split('/')[1],
      path: isVideo ? (element.poster ? new URL(element.poster).pathname : 'video') : url.pathname,
      inArticle: !!element.closest('article'),
      state: root ? root.dataset.tabcloserMediaState : null,
      rootTag: root ? root.tagName.toLowerCase() : null,
    });
  }
  const testIds = {};
  for (const element of document.querySelectorAll('[data-testid]')) testIds[element.dataset.testid] = (testIds[element.dataset.testid] || 0) + 1;
  return JSON.stringify({
    href: location.href,
    title: document.title,
    loggedIn: !!document.querySelector('a[href="/compose/post"], a[href="/home"][aria-label], [aria-label="Account menu"]'),
    bridge: document.documentElement.getAttribute('data-custos-live-bridge'),
    articles: document.querySelectorAll('article').length,
    statusLinks: document.querySelectorAll('a[href*="/status/"]').length,
    testIdCount: Object.keys(testIds).length,
    testIds: Object.entries(testIds).sort((a, b) => b[1] - a[1]).slice(0, 40),
    media,
    custos: {
      roots: document.querySelectorAll('[data-tabcloser-media-state]').length,
      states: [...document.querySelectorAll('[data-tabcloser-media-state]')].reduce((counts, element) => {
        counts[element.dataset.tabcloserMediaState] = (counts[element.dataset.tabcloserMediaState] || 0) + 1; return counts;
      }, {}),
      overlays: document.querySelectorAll('.tabcloser-media-overlay').length,
      hiddenNames: document.querySelectorAll('[data-tabcloser-hide]').length,
      aliases: document.querySelectorAll('.tabcloser-alias').length,
    },
  });
})()`;

// Status IDs of the posts on screen, for the cover check.
const statusIds = `JSON.stringify([...new Set([...document.querySelectorAll('[data-href*="/status/"], a[href*="/status/"]')]
  .map(element => (element.getAttribute('data-href') || element.getAttribute('href') || '').match(/\\/status\\/(\\d+)/)?.[1])
  .filter(Boolean))])`;

// After the posts are labeled sensitive: is every post image in view hidden?
// What is painted at the middle of each image must be a Custos cover, or the
// image itself must be invisible. Media under X's own overlays is skipped.
const coverSummary = `(() => {
  const mediaPath = /^\\/(media|tweet_video_thumb|ext_tw_video_thumb|amplify_video_thumb|card_img)\\//;
  const custosUi = '.tabcloser-media-overlay, .tabcloser-lightbox, .tabcloser-controls';
  const results = [];
  for (const element of document.querySelectorAll('img[src], video')) {
    if (element.closest(custosUi)) continue;
    let url;
    try { url = new URL(element.currentSrc || element.src || element.poster || ''); } catch { continue; }
    const isVideo = element.tagName === 'VIDEO';
    if (!isVideo && !(url.hostname === 'pbs.twimg.com' && mediaPath.test(url.pathname))) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) continue;
    if (rect.right < 1 || rect.left > innerWidth - 1 || rect.bottom < 1 || rect.top > innerHeight - 1) continue;
    const where = isVideo ? (element.poster ? new URL(element.poster).pathname : 'video') : url.pathname;
    const root = element.closest('[data-tabcloser-media-state]');
    // Custos blurs the media cell's children, so look up from the image too.
    let invisible = false;
    for (let node = element; node && node !== document.body && !invisible; node = node.parentElement) {
      const style = getComputedStyle(node);
      invisible = style.visibility === 'hidden' || style.opacity === '0' || /blur\\((?!0)/.test(style.filter);
    }
    // Several points down the middle, since X's sign-in prompts can cover part of a post.
    let covered = false, own = false;
    for (const fraction of [0.5, 0.3, 0.15, 0.7]) {
      const x = Math.min(Math.max(rect.left + rect.width / 2, 1), innerWidth - 1);
      const y = rect.top + rect.height * fraction;
      if (y < 1 || y > innerHeight - 1) continue;
      const top = document.elementFromPoint(x, y);
      if (!top) continue;
      covered = !!top.closest('.tabcloser-media-overlay');
      own = covered || top === element || element.contains(top) || !!root?.contains(top) || !!top.closest('a, [data-href]')?.contains(element);
      if (own) break;
    }
    if (!own && !invisible) { results.push({ path: where, skipped: 'under the page\u2019s own overlay' }); continue; }
    results.push({ path: where, state: root ? root.dataset.tabcloserMediaState : null, covered, invisible, hidden: covered || invisible });
  }
  return JSON.stringify(results);
})()`;

function judge(page, bridge, browserApi) {
  const checks = [];
  const add = (status, name, detail) => checks.push({ status, name, detail });
  add(page.bridge === 'ready' ? 'pass' : 'fail', 'Content scripts injected', page.bridge === 'ready' ? 'bridge ready' : 'the X content scripts did not run');
  if (!bridge?.ok) {
    add('fail', 'Background reachable', bridge?.error || 'no reply');
    return checks;
  }
  const visibleTabs = (bridge.tabs || []).filter(tab => /^https:\/\/(?:[^/]*\.)?x\.com\//.test(tab.url));
  add(visibleTabs.length ? 'pass' : 'fail', 'Tab visible to Custos', visibleTabs.length
    ? 'tab ' + visibleTabs.map(tab => tab.id).join(', ')
    : 'browser.tabs sees no X tab, so nothing Custos sends to a tab can arrive');
  const xOn = bridge.xProtection.labeled.enabled || bridge.xProtection.model.enabled;
  // X's data reaches Custos two ways: GraphQL responses, and data embedded in
  // server-rendered pages. Posts on screen with no recognized posts in that
  // data means X changed its format (or where it sends it).
  const health = Object.values(bridge.xData || {}).reduce((sum, item) => ({
    graphql: sum.graphql + item.graphql, embedded: sum.embedded + item.embedded,
    payloads: sum.payloads + item.payloads, tweets: sum.tweets + item.tweets,
  }), { graphql: 0, embedded: 0, payloads: 0, tweets: 0 });
  const graphqlSeen = browserApi.filter(item => /\/graphql\/[^/]+\/[A-Za-z]+$/.test(item.url.split('?')[0])).length;
  if (xOn) {
    const detail = `${health.tweets} posts recognized in ${health.payloads} payloads (${health.graphql} GraphQL responses, ${health.embedded} server-rendered batches; the browser saw ${graphqlSeen} GraphQL requests)`;
    if (health.tweets > 0) add('pass', 'X data read', detail);
    else if (page.articles > 0) add('fail', 'X data read', 'posts are on screen but none were recognized in X\'s data: ' + detail);
    else add('warn', 'X data read', detail);
    const media = page.media.filter(item => item.inArticle || item.kind === 'video');
    const missed = media.filter(item => !item.state);
    if (!media.length) add('warn', 'Media discovered', 'no post media visible on this page');
    else if (missed.length) add('fail', 'Media discovered', `${missed.length} of ${media.length} visible media items have no Custos state (e.g. ${missed.slice(0, 3).map(item => item.path).join(', ')})`);
    else add('pass', 'Media discovered', `${media.length} visible media items, all tracked (${JSON.stringify(page.custos.states)})`);
    const stuck = media.filter(item => item.state === 'pending');
    if (stuck.length) add('warn', 'Media decided', `${stuck.length} still pending after the wait`);
  }
  const errors = bridge.logs.filter(item => item.level === 'error');
  add(errors.length ? 'warn' : 'pass', 'Background errors', errors.length ? errors.slice(0, 3).map(item => item.text.slice(0, 200)).join(' | ') : 'none');
  return checks;
}

// Zen opens its first window on a placeholder "empty tab" that it hides from
// add-ons (tab ID -1), so nothing addressed to a tab would reach it. Work in a
// tab of our own instead.
async function openTab(session) {
  const { context } = await session.send('browsingContext.create', { type: 'tab' });
  await session.send('browsingContext.activate', { context }).catch(() => {});
  return context;
}

// Sign-in happens in a plain browser window, not one under remote control:
// X's sign-in refuses browsers that report navigator.webdriver, which every
// WebDriver session sets ("Something went wrong. Please try again."). It
// starts from a clean profile, because cookies from an automated session
// (Cloudflare's bot cookie among them) make the sign-in page silently stop.
function resetProfile(dir) {
  if (!existsSync(dir)) return;
  const inUse = Object.assign(new Error('The test profile is open in a Zen window. Close that window, then run this again.'), { userFacing: true });
  // Firefox's lock symlink (macOS, Linux); on Windows the rename below fails instead.
  if (process.platform !== 'win32' && existsSync(path.join(dir, 'lock'))) throw inUse;
  const old = dir + '.old-' + Date.now();
  try { renameSync(dir, old); } catch { throw inUse; }
  rmSync(old, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}

async function runLogin() {
  resetProfile(persistentProfile);
  writePrefs(persistentProfile);
  console.log('Opening Zen with the test profile (' + persistentProfile + ').');
  console.log('Sign in to X in that window, then close the browser. The profile stays on this computer (git-ignored).');
  const args = ['--no-remote', '--profile', persistentProfile];
  if (process.platform === 'win32') args.push('--wait-for-browser');
  args.push('https://x.com/i/jf/onboarding/web?mode=login&redirect_after_login=%2Fhome');
  const browser = spawn(findBrowser(), args, { stdio: 'ignore' });
  const code = await new Promise((resolve, reject) => { browser.once('exit', resolve); browser.once('error', reject); });
  if (code) console.log('The browser exited with code ' + code + '. If it says the profile is in use, close the other window first.');
  console.log('Browser closed. Run `npm run live` to check Custos while signed in.');
}

async function runCheck() {
  mkdirSync(outDir, { recursive: true });
  const profile = anonymous ? mkdtempSync(path.join(tmpdir(), 'custos-live-profile-')) : persistentProfile;
  writePrefs(profile);
  const extension = buildTestCopy();
  const targets = urls.length ? urls : anonymous
    ? ['https://x.com/NASA']
    : ['https://x.com/home', 'https://x.com/NASA/media'];
  console.log(`Custos live check: ${anonymous ? 'logged-out temporary profile' : 'signed-in test profile'}, settings "${flags.get('settings') || 'full'}", report in ${outDir}`);
  const session = await launch({ profile, headless, width: 1280, height: 1400 });
  const results = [];
  try {
    await session.send('webExtension.install', { extensionData: { type: 'path', path: extension } });
    const context = await openTab(session);
    const responses = [];
    session.on(event => {
      if (event.method === 'network.responseCompleted') responses.push(event.params);
    });
    if (capture) await session.send('network.addDataCollector', { dataTypes: ['response'], maxEncodedDataSize: 20 * 1024 * 1024 });
    await session.send('session.subscribe', { events: ['network.responseCompleted'] });
    await sleep(2000); // the bridge applies settings right after Custos boots
    for (const [index, url] of targets.entries()) {
      responses.length = 0;
      if (index > 0) await session.evaluate(context, bridgeCall({ action: 'reset' })).catch(() => {});
      const since = Date.now();
      await session.send('browsingContext.navigate', { context, url, wait: 'complete' });
      await sleep(waitSec * 1000);
      for (let i = 0; i < scrolls; i++) {
        await session.evaluate(context, 'scrollBy(0, innerHeight * 0.9)', { awaitPromise: false });
        await sleep(4000);
      }
      await session.evaluate(context, 'scrollTo(0, 0)', { awaitPromise: false });
      await sleep(2500);
      const page = JSON.parse(await session.evaluate(context, pageSummary, { awaitPromise: false }));
      const bridge = JSON.parse(await session.evaluate(context, bridgeCall({ action: 'report', since })));
      const content = JSON.parse(await session.evaluate(context, bridgeCall({ action: 'content' })));
      const probe = JSON.parse(await session.evaluate(context, bridgeCall({ action: 'probe' })));
      const browserApi = responses.map(item => ({ url: item.request.url, status: item.response.status }))
        .filter(item => /api\.x\.com|\/i\/api\//.test(item.url));
      const checks = judge(page, bridge, browserApi);
      const name = String(index + 1).padStart(2, '0');
      const shot = await session.send('browsingContext.captureScreenshot', { context });
      writeFileSync(path.join(outDir, name + '.png'), Buffer.from(shot.data, 'base64'));
      const record = { url, page, checks, content, probe, background: bridge, browserApi: browserApi.map(item => ({ ...item, url: item.url.split('?')[0] })) };
      if (capture) {
        record.capturedResponses = [];
        for (const item of responses) {
          if (!/api\.x\.com|\/i\/api\//.test(item.request.url)) continue;
          try {
            const data = await session.send('network.getData', { dataType: 'response', request: item.request.request });
            const body = data.bytes.type === 'string' ? data.bytes.value : Buffer.from(data.bytes.value, 'base64').toString('utf8');
            record.capturedResponses.push({ url: item.request.url, status: item.response.status, mimeType: item.response.mimeType, body });
          } catch (error) {
            record.capturedResponses.push({ url: item.request.url, error: error.message });
          }
        }
        record.html = await session.evaluate(context, '(document.querySelector("main") || document.body).outerHTML', { awaitPromise: false });
      }
      if (!flags.has('no-covers') && settings.x?.labeled !== false) {
        // Last, since it changes the page: label every post and look at the covers.
        const ids = JSON.parse(await session.evaluate(context, statusIds, { awaitPromise: false }));
        const labeled = JSON.parse(await session.evaluate(context, bridgeCall({ action: 'label', tweetIds: ids })));
        await sleep(2500);
        const covers = JSON.parse(await session.evaluate(context, coverSummary, { awaitPromise: false }));
        const coverShot = await session.send('browsingContext.captureScreenshot', { context });
        writeFileSync(path.join(outDir, name + '-covered.png'), Buffer.from(coverShot.data, 'base64'));
        const checked = covers.filter(item => !item.skipped);
        const open = checked.filter(item => !item.hidden);
        if (!labeled.ok) checks.push({ status: 'fail', name: 'Covers', detail: 'could not label posts: ' + (labeled.error || 'no reply') });
        else if (!checked.length) checks.push({ status: 'warn', name: 'Covers', detail: `labeled ${labeled.tweetIds} posts; no post media in view to check` });
        else if (open.length) checks.push({ status: 'fail', name: 'Covers', detail: `${open.length} of ${checked.length} labeled media in view still visible (e.g. ${open.slice(0, 3).map(item => item.path + ' ' + item.state).join(', ')})` });
        else checks.push({ status: 'pass', name: 'Covers', detail: `all ${checked.length} labeled media in view hidden (${checked.filter(item => item.covered).length} under a cover)` });
        record.covers = covers;
      }
      writeFileSync(path.join(outDir, name + '.json'), JSON.stringify(record, null, 1));
      results.push({ url, checks, loggedIn: page.loggedIn });
      console.log(`\n${url}${page.loggedIn ? '' : ' (logged out)'}`);
      for (const check of checks) console.log(`  ${check.status.toUpperCase().padEnd(4)} ${check.name}: ${check.detail}`);
    }
  } finally {
    await session.close();
    rmSync(extension, { recursive: true, force: true });
    if (anonymous) rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(results, null, 1));
  const failed = results.some(result => result.checks.some(check => check.status === 'fail'));
  console.log(`\n${failed ? 'FAILED' : 'OK'}: report and screenshots in ${outDir}`);
  process.exitCode = failed ? 1 : 0;
}

(command === 'login' ? runLogin() : runCheck()).catch(error => {
  // Expected problems (a profile in use, no browser) need no stack trace.
  console.error(error?.userFacing ? error.message : error);
  process.exitCode = 2;
});
