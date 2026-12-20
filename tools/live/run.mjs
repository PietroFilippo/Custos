#!/usr/bin/env node
// Live check of Custos against the real X. See tools/live/README.md.
//
//   npm run live                          logged out, in a throwaway Zen profile under remote control
//   npm run live -- https://x.com/NASA    the same, on specific pages
//   npm run live -- --mobile              the same, on X's website for phones
//   npm run live -- attach                signed in: in your everyday Zen, while you browse X
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch } from './bidi.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');

const args = process.argv.slice(2);
const flags = new Map();
const positional = [];
for (const arg of args) {
  const match = arg.match(/^--([^=]+)(?:=(.*))?$/);
  if (match) flags.set(match[1], match[2] ?? true);
  else positional.push(arg);
}
const command = ['attach', 'login'].includes(positional[0]) ? positional[0] : 'check';
const urls = positional.filter(value => /^https?:\/\//.test(value));
const headless = !flags.has('headed');
const waitSec = Number(flags.get('wait') || 12);
const scrolls = Number(flags.get('scroll') ?? 2);
const capture = flags.has('capture');
// X's website as a phone gets it: Firefox for Android's user agent, a phone's
// screen, and a finger instead of a mouse. It shows the layout and the data,
// not the speed or the media support of a real phone.
const mobile = flags.has('mobile');
const phone = { width: 412, height: 780, devicePixelRatio: 2.625 };

// Settings for the test copy. "full" is labels + classifier with profile
// protection for flagged accounts, so every page-side path is exercised. The
// test copy keeps them in its own storage, never in your installed Custos.
// Attach mode adds what you would use while browsing: paintings over hidden
// media and a small daily allowance of temporary reveals.
const presets = {
  full: {
    x: { labeled: true, model: true, sensitivity: 'balanced', replaceText: false, groupMedia: false },
    profile: { images: 'flagged', avatars: true, banners: true, names: true, collapse: true, markers: true },
  },
  labels: { x: { labeled: true, model: false }, profile: { images: 'off', names: false, collapse: false } },
  off: { x: { labeled: false, model: false }, profile: { images: 'off', names: false, collapse: false } },
};
const presetName = flags.get('settings') || (command === 'attach' && presets[positional[1]] ? positional[1] : 'full');
const preset = presets[presetName];
if (!preset) throw new Error('Unknown --settings; use ' + Object.keys(presets).join(', '));
const settings = command === 'attach' && preset.x.labeled
  ? { ...preset, x: { ...preset.x, sacredArt: !flags.has('blur'), revealDailySec: 30, revealPerPostSec: 3 } }
  : preset;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outDir = path.resolve(String(flags.get('out') || path.join(root, 'artifacts', 'live', stamp)));
const userFacing = message => Object.assign(new Error(message), { userFacing: true });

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
    ...(mobile ? {
      'general.useragent.override': 'Mozilla/5.0 (Android 16; Mobile; rv:162.0) Gecko/162.0 Firefox/162.0',
      'dom.w3c_touch_events.enabled': 1,
      'ui.primaryPointerCapabilities': 1, // coarse, no hover
      'ui.allPointerCapabilities': 1,
    } : {}),
  };
  writeFileSync(path.join(profile, 'user.js'), Object.entries(prefs)
    .map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`).join('\n') + '\n');
}

function hashTree(dir, hash = createHash('sha256'), sub = '') {
  const entries = readdirSync(path.join(dir, sub), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    const relative = sub ? sub + '/' + entry.name : entry.name;
    if (entry.isDirectory()) hashTree(dir, hash, relative);
    else hash.update(relative + '\0').update(readFileSync(path.join(dir, relative)));
  }
  return hash;
}

// A copy of the add-on with the bridge scripts added, in a temporary folder.
// The real manifest is never modified. The build ID changes only when the
// add-on, the bridges or the configuration change.
//
// The attach copy runs next to your installed Custos, so it has an ID (and
// storage) of its own: Firefox deletes an add-on's data when a temporary
// add-on with the same ID is removed. It may read whether the installed
// Custos is on (the management permission), since both on one page would
// spoil the check.
const installedId = 'custos@pietrofilippo';
const attachId = 'custos-live-test@pietrofilippo';
function buildTestCopy(liveConfig) {
  const distDir = path.join(root, 'dist');
  for (const required of ['manifest.json', 'classifier-runtime.js', 'classifier-worker.js', 'sacred-art-list.js', 'model', 'wasm']) {
    if (!existsSync(path.join(distDir, required))) throw userFacing('Missing dist/' + required + '; run `npm run build` first.');
  }
  const target = mkdtempSync(path.join(tmpdir(), 'custos-live-ext-'));
  cpSync(distDir, target, { recursive: true });
  const manifest = JSON.parse(readFileSync(path.join(target, 'manifest.json'), 'utf8'));
  cpSync(path.join(here, 'bridge-background.js'), path.join(target, 'live-bridge-background.js'));
  cpSync(path.join(here, 'bridge-content.js'), path.join(target, 'live-bridge-content.js'));
  manifest.background.scripts.push('live-test-config.js', 'live-bridge-background.js');
  manifest.content_scripts.push({ matches: manifest.content_scripts[0].matches, js: ['live-bridge-content.js'], run_at: 'document_start' });
  if (liveConfig.attach) {
    manifest.name = 'Custos (live test)';
    manifest.browser_specific_settings.gecko.id = attachId;
    manifest.permissions.push('management');
  }
  writeFileSync(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2));
  // The build ID covers every file as written, the configuration included.
  const writeConfig = config => writeFileSync(path.join(target, 'live-test-config.js'), 'globalThis.CUSTOS_LIVE_TEST = ' + JSON.stringify(config) + ';\n');
  writeConfig(liveConfig);
  const build = hashTree(target).digest('hex').slice(0, 12);
  if (liveConfig.attach) writeConfig({ ...liveConfig, attach: { ...liveConfig.attach, build } });
  return { target, build };
}

// Runs in X's page realm and asks the bridge, which relays to the background
// unless the content side can answer itself.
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

const sumData = data => Object.values(data || {}).reduce((sum, item) => ({
  graphql: sum.graphql + (item.graphql || 0), embedded: sum.embedded + (item.embedded || 0),
  payloads: sum.payloads + (item.payloads || 0), tweets: sum.tweets + (item.tweets || 0),
}), { graphql: 0, embedded: 0, payloads: 0, tweets: 0 });

function judge(page, bridge, browserApi) {
  const checks = [];
  const add = (status, name, detail) => checks.push({ status, name, detail });
  const injected = page?.bridge === 'ready';
  add(injected ? 'pass' : 'fail', 'Content scripts injected', injected ? 'bridge ready' : page?.problem || 'the X content scripts did not run');
  if (!injected) return checks;
  if (!bridge?.ok) {
    add('fail', 'Background reachable', bridge?.error || 'no reply');
    return checks;
  }
  const visibleTabs = (bridge.tabs || []).filter(tab => /^https:\/\/(?:[^/]*\.)?x\.com\//.test(tab.url));
  add(visibleTabs.length ? 'pass' : 'fail', 'Tab visible to Custos', visibleTabs.length
    ? 'tab ' + visibleTabs.map(tab => tab.id).join(', ')
    : 'browser.tabs sees no X tab, so nothing Custos sends to a tab can arrive');
  const xOn = bridge.xProtection.labeled.enabled || bridge.xProtection.model.enabled;
  if (!xOn) add('warn', 'X protection', 'off in the settings, so the data and media checks were skipped');
  // Only the classifier hides media before it was checked. Otherwise, media
  // without a Custos state is X's alone and has to be visible.
  const untouched = bridge.xProtection.model.enabled ? [] : page.media.filter(item => !item.state);
  const gone = untouched.filter(item => item.invisible);
  if (untouched.length) add(gone.length ? 'fail' : 'pass', 'Other media visible', gone.length
    ? `${gone.length} of ${untouched.length} media items that Custos has no reason to hide are invisible`
    : `${untouched.length} media items without a Custos state, all visible`);
  // X's data reaches Custos two ways: GraphQL responses, and data embedded in
  // server-rendered pages. Posts on screen with no recognized posts in that
  // data means X changed its format (or where it sends it).
  const health = sumData(bridge.xData);
  const graphqlSeen = browserApi.filter(item => /\/graphql\/[^/]+\/[A-Za-z]+$/.test(item.url.split('?')[0])).length;
  if (xOn) {
    const detail = `${health.tweets} posts recognized in ${health.payloads} payloads (${health.graphql} GraphQL responses, ${health.embedded} server-rendered batches; the browser saw ${graphqlSeen} GraphQL requests)`;
    const sinceLoad = bridge.xDataSinceLoad ? sumData(bridge.xDataSinceLoad) : null;
    if (health.tweets > 0) add('pass', 'X data read', detail);
    else if (sinceLoad?.tweets > 0) add('warn', 'X data read', `X sent no new posts for this page (it can show posts it loaded earlier); ${sinceLoad.tweets} posts recognized in this tab since it loaded`);
    else if (page.articles > 0) add('fail', 'X data read', 'posts are on screen but none were recognized in X\'s data: ' + detail);
    else add('warn', 'X data read', detail);
    const media = page.media.filter(item => item.inArticle || item.kind === 'video');
    const missed = media.filter(item => !item.state);
    if (!media.length) add('warn', 'Media discovered', 'no post media visible on this page');
    else if (missed.length && !bridge.xProtection.model.enabled) add('pass', 'Media discovered', `${media.length} visible media items; with X labels only, ${missed.length} that X did not label have no Custos state`);
    else if (missed.length) add('fail', 'Media discovered', `${missed.length} of ${media.length} visible media items have no Custos state (e.g. ${missed.slice(0, 3).map(item => item.path).join(', ')})`);
    else add('pass', 'Media discovered', `${media.length} visible media items, all tracked (${JSON.stringify(page.custos.states)})`);
    // Custos classifies media as it scrolls into view; until then it stays hidden.
    const pending = media.filter(item => item.state === 'pending');
    const stuck = pending.filter(item => item.inView !== false);
    if (stuck.length) add('warn', 'Media decided', `${stuck.length} in view still pending after the wait${pending.length > stuck.length ? ` (and ${pending.length - stuck.length} further down the page)` : ''}`);
    if (bridge.xProtection.model.enabled && bridge.classifier) {
      const c = bridge.classifier;
      const detail = `backend=${c.backend || 'unknown'}, requests=${c.requests}, cacheHits=${c.cacheHits}, safe=${c.safe}, protected=${c.protected}, errors=${c.errors}, timeouts=${c.timeouts}`;
      if (c.errors > 0 || c.timeouts > 0) add('fail', 'Classifier health', detail);
      else add('pass', 'Classifier health', detail);
    }
  }
  // Per post with media in view: did X's data for it arrive, did X call it
  // sensitive, and is it hidden? (Signed in; labels arrive with that data.)
  if (xOn && bridge.posts) {
    const shown = page.media.filter(item => item.inView !== false && item.postId);
    const byPost = new Map();
    for (const item of shown) (byPost.get(item.postId) || byPost.set(item.postId, []).get(item.postId)).push(item);
    const said = id => (bridge.posts[id] || []);
    // The search response can say false even when an account or source
    // warning received later caused Custos to cover the player.
    const labeledByX = id => said(id).some(item => item.custosLabeled || item.possiblySensitive === true ||
      item.authorFlag || item.warnings.some(text => /sensitive_media_warning|possibly_sensitive=true|AgeVerificationPrompt/.test(text))) ||
      byPost.get(id).some(item => item.labeledPost);
    const hidden = item => item.state === 'protected' || item.state === 'pending';
    const missing = [...byPost.keys()].filter(id => !said(id).length);
    const labeled = [], open = [];
    for (const [id, items] of byPost) {
      const warned = labeledByX(id) ? items : items.filter(item => item.labeledUrl);
      if (warned.length) labeled.push(id);
      if (!warned.every(hidden)) open.push(id);
    }
    const inherited = labeled.filter(id => byPost.get(id).some(item => ['account', 'source'].includes(item.labelOrigin)));
    const detail = `${byPost.size} ${byPost.size === 1 ? 'post' : 'posts'} with media in view: ${byPost.size - missing.length} found in X's data, ${labeled.length} with X warnings` +
      (inherited.length ? ` (${inherited.length} matched by account or original post)` : '') +
      (missing.length ? `; not in any X data Custos read: ${missing.join(', ')}` : '') + (open.length ? `; labeled but shown: ${open.join(', ')}` : '');
    add(open.length ? 'fail' : missing.length || !byPost.size ? 'warn' : 'pass', 'Labels per post', detail);
  }
  // A cover the size of the screen hides the whole page and the buttons on it.
  const fullScreen = page.layers?.fullScreenCovers || [];
  if (page.layers) add(fullScreen.length ? 'fail' : 'pass', 'No full-screen cover', fullScreen.length
    ? `${fullScreen.length} Custos cover(s) fill the screen (${fullScreen.map(item => item.tag + (item.classes ? '.' + item.classes.split(' ')[0] : '')).join(', ')}); see layers in the report`
    : (page.layers.dialogs.length ? `${page.layers.dialogs.length} X dialog(s) open, covers stay inside the media` : 'none'));
  const errors = (bridge.logs || []).filter(item => item.level === 'error');
  add(errors.length ? 'warn' : 'pass', 'Background errors', errors.length ? errors.slice(0, 3).map(item => item.text.slice(0, 200)).join(' | ') : 'none');
  return checks;
}

// After every post on the page was labeled sensitive: is each post image in view hidden?
function judgeCovers(labeled, covers) {
  const checked = (covers || []).filter(item => !item.skipped);
  const open = checked.filter(item => !item.hidden);
  if (!labeled?.ok) return { status: 'fail', name: 'Covers', detail: 'could not label posts: ' + (labeled?.error || 'no reply') };
  if (!checked.length) return { status: 'warn', name: 'Covers', detail: `labeled ${labeled.tweetIds} posts; no post media in view to check` };
  if (open.length) return { status: 'fail', name: 'Covers', detail: `${open.length} of ${checked.length} labeled media in view still visible (e.g. ${open.slice(0, 3).map(item => item.path + ' ' + item.state).join(', ')})` };
  return { status: 'pass', name: 'Covers', detail: `all ${checked.length} labeled media in view hidden (${checked.filter(item => item.covered).length} under a cover)` };
}

function printResult(heading, checks) {
  console.log('\n' + heading);
  for (const check of checks) console.log(`  ${check.status.toUpperCase().padEnd(4)} ${check.name}: ${check.detail}`);
}

function finish(results) {
  writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(results, null, 1));
  const failed = results.some(result => result.checks.some(check => check.status === 'fail'));
  console.log(`\n${failed ? 'FAILED' : results.length ? 'OK' : 'NO PAGES CHECKED'}: report${results.length ? ' and screenshots' : ''} in ${outDir}`);
  process.exitCode = failed || !results.length ? 1 : 0;
}

// Zen opens its first window on a placeholder "empty tab" that it hides from
// add-ons (tab ID -1), so nothing addressed to a tab would reach it. Work in a
// tab of our own instead.
async function openTab(session) {
  const { context } = await session.send('browsingContext.create', { type: 'tab' });
  await session.send('browsingContext.activate', { context }).catch(() => {});
  return context;
}

// Automated, logged out: X refuses to sign in browsers under remote control,
// so signed-in checks use attach mode instead.
async function runCheck() {
  mkdirSync(outDir, { recursive: true });
  const profile = mkdtempSync(path.join(tmpdir(), 'custos-live-profile-'));
  writePrefs(profile);
  const { target: extension } = buildTestCopy({ settings });
  const targets = urls.length ? urls : ['https://x.com/NASA'];
  console.log(`Custos live check: logged out, throwaway profile, settings "${flags.get('settings') || 'full'}", report in ${outDir}`);
  const session = await launch({ profile, headless, width: 1280, height: 1400 });
  const results = [];
  try {
    await session.send('webExtension.install', { extensionData: { type: 'path', path: extension } });
    const context = await openTab(session);
    if (mobile) {
      const { devicePixelRatio, ...viewport } = phone;
      await session.send('browsingContext.setViewport', { context, viewport, devicePixelRatio });
    }
    const ask = async message => JSON.parse(await session.evaluate(context, bridgeCall(message)));
    const responses = [];
    session.on(event => {
      if (event.method === 'network.responseCompleted') responses.push(event.params);
    });
    if (capture) await session.send('network.addDataCollector', { dataTypes: ['response'], maxEncodedDataSize: 20 * 1024 * 1024 });
    await session.send('session.subscribe', { events: ['network.responseCompleted'] });
    await sleep(2000); // the bridge applies settings right after Custos boots
    for (const [index, url] of targets.entries()) {
      responses.length = 0;
      if (index > 0) await ask({ action: 'reset' }).catch(() => {});
      const since = Date.now();
      await session.send('browsingContext.navigate', { context, url, wait: 'complete' });
      await sleep(waitSec * 1000);
      for (let i = 0; i < scrolls; i++) {
        await session.evaluate(context, 'scrollBy(0, innerHeight * 0.9)', { awaitPromise: false });
        await sleep(4000);
      }
      await session.evaluate(context, 'scrollTo(0, 0)', { awaitPromise: false });
      await sleep(2500);
      // Only the content scripts can answer. A mark of theirs in the page is no
      // proof: X's client clears what others put on <html>.
      const summary = await ask({ action: 'summary' });
      const injected = summary.ok;
      const page = injected ? summary.page : { bridge: null, problem: summary.error === 'bridge timeout' ? null : summary.error, href: url, media: [] };
      const bridge = injected ? await ask({ action: 'report', since, postIds: [...new Set(page.media.map(item => item.postId).filter(Boolean))] }) : null;
      const content = injected ? await ask({ action: 'content' }) : null;
      const probe = injected ? await ask({ action: 'probe' }) : null;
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
      if (injected && !flags.has('no-covers') && settings.x?.labeled !== false) {
        // Last, since it changes the page: label every post and look at the covers.
        const { ids = [] } = await ask({ action: 'statusIds' });
        const labeled = await ask({ action: 'label', tweetIds: ids });
        await sleep(2500);
        const { covers = [] } = await ask({ action: 'covers' });
        const coverShot = await session.send('browsingContext.captureScreenshot', { context });
        writeFileSync(path.join(outDir, name + '-covered.png'), Buffer.from(coverShot.data, 'base64'));
        checks.push(judgeCovers(labeled, covers));
        record.covers = covers;
      }
      writeFileSync(path.join(outDir, name + '.json'), JSON.stringify(record, null, 1));
      results.push({ url, checks, loggedIn: page.loggedIn });
      printResult(`${url}${page.loggedIn ? '' : ' (logged out)'}`, checks);
    }
  } finally {
    await session.close();
    rmSync(extension, { recursive: true, force: true });
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  finish(results);
}

// Signed in, without remote control and without signing in again: a test
// copy of Custos runs in your everyday Zen, in place of the installed one,
// and posts a report of each X page you open to this process. Reports stay
// on this computer; the server answers only on 127.0.0.1 and only to
// requests that carry the test copy's token.
async function runAttach() {
  const port = Number(flags.get('port') || 47321);
  const covers = flags.has('covers');
  const stopAfter = Number(flags.get('reports') || 0);
  const liveDir = path.join(root, 'artifacts', 'live');
  const addonDir = path.join(liveDir, 'attach-addon');
  const tokenFile = path.join(liveDir, 'attach-token.txt');
  mkdirSync(liveDir, { recursive: true });
  let token = existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : '';
  if (!/^[0-9a-f]{32}$/.test(token)) {
    token = randomBytes(16).toString('hex');
    writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
  }

  // Replace the test copy only when it changed, so a copy that is already
  // loaded keeps working across runs.
  const { target, build } = buildTestCopy({ settings, attach: { url: `http://127.0.0.1:${port}`, token, wait: waitSec, covers, installedId } });
  const buildFile = path.join(addonDir, 'live-build.txt');
  const previous = existsSync(buildFile) ? readFileSync(buildFile, 'utf8').trim() : null;
  if (previous !== build) {
    rmSync(addonDir, { recursive: true, force: true });
    cpSync(target, addonDir, { recursive: true });
    writeFileSync(buildFile, build + '\n');
  }
  rmSync(target, { recursive: true, force: true });

  const tokenBytes = Buffer.from(token);
  const authorized = request => {
    const given = Buffer.from(String(request.headers['x-custos-token'] || ''));
    return given.length === tokenBytes.length && timingSafeEqual(given, tokenBytes);
  };
  const results = [];
  let reports = 0, warnedBuild = false, stop;
  const stopped = new Promise(resolve => { stop = resolve; });
  const installedCheck = () => ({ status: 'fail', name: 'Installed Custos off', detail: 'your installed Custos is running on this page too, so the results are mixed; turn it off in about:addons and reload the tab' });
  const staleCopy = seen => {
    if (seen === build || warnedBuild) return;
    warnedBuild = true;
    console.log('\nThe loaded test copy is older than this one. In about:debugging, click Reload under Custos, then reload your X tabs.');
  };

  function onReport(body) {
    staleCopy(body.build);
    reports += 1;
    const name = String(reports).padStart(2, '0');
    const background = body.background || null;
    const browserApi = (background?.apiRequests || []).map(item => ({ url: String(item.url || '') }));
    const checks = judge(body.page, background, browserApi);
    if (body.installed?.enabled) checks.unshift(installedCheck());
    if (body.covers) checks.push(judgeCovers(body.covers.labeled, body.covers.items));
    const jpeg = typeof body.screenshot === 'string' && body.screenshot.match(/^data:image\/jpeg;base64,(.+)$/s);
    if (jpeg) writeFileSync(path.join(outDir, name + '.jpg'), Buffer.from(jpeg[1], 'base64'));
    writeFileSync(path.join(outDir, name + '.json'), JSON.stringify({
      url: body.url, reason: body.reason, build: body.build, version: body.version, checks,
      page: body.page, content: body.content, background, covers: body.covers?.items || null,
      screenshot: jpeg ? name + '.jpg' : null, screenshotError: body.screenshotError || null,
    }, null, 1));
    results.push({ url: body.url, reason: body.reason, checks, loggedIn: !!body.page?.loggedIn });
    const time = new Date().toTimeString().slice(0, 8);
    printResult(`[${time}] ${body.url} (${body.page?.loggedIn ? 'signed in' : 'not signed in'}; ${body.reason})`, checks);
    if (stopAfter && reports >= stopAfter) stop();
  }

  const server = createServer((request, response) => {
    // The test copy's background page is a moz-extension:// origin.
    const origin = String(request.headers.origin || '');
    const cors = origin.startsWith('moz-extension://') ? {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'POST',
      'access-control-allow-headers': 'content-type, x-custos-token',
    } : {};
    if (request.method === 'OPTIONS') { response.writeHead(204, cors).end(); return; }
    if (request.method !== 'POST' || !['/hello', '/report'].includes(request.url)) { response.writeHead(404, cors).end(); return; }
    if (!authorized(request)) { response.writeHead(403, cors).end(); request.resume(); return; }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    request.on('data', chunk => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > 64 * 1024 * 1024) { tooLarge = true; response.writeHead(413, cors).end(); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (tooLarge) return;
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { response.writeHead(400, cors).end(); return; }
      response.writeHead(204, cors).end();
      try {
        if (request.url === '/hello') {
          console.log(`\n[${new Date().toTimeString().slice(0, 8)}] Test copy connected (Custos ${body.version}${body.browser ? ', ' + body.browser : ''}). Open or reload an X tab.`);
          if (body.installed?.enabled) console.log('Your installed Custos is still on. Turn it off in about:addons (Add-ons and themes), then reload your X tabs.');
          staleCopy(body.build);
        } else {
          onReport(body);
        }
      } catch (error) {
        console.error('Could not process a report:', error);
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', error => reject(error.code === 'EADDRINUSE'
      ? userFacing(`Port ${port} is in use. Is another \`npm run live -- attach\` running? Use --port=<n> for another port.`)
      : error));
    server.listen(port, '127.0.0.1', resolve);
  });
  mkdirSync(outDir, { recursive: true });

  const manifest = path.join(addonDir, 'manifest.json');
  console.log(`Custos attach check: your everyday Zen, signed in, no remote control. Listening on 127.0.0.1:${port}.

${previous === build
    ? 'The test copy has not changed. If it is still loaded in Zen, just browse X.\nOtherwise, load it:'
    : previous
      ? 'The test copy changed. If an older one is loaded, click Reload under "Custos (live test)" in about:debugging and reload your X tabs.\nOtherwise, load it:'
      : 'Load the test copy:'}
  1. In Zen, open about:addons and turn off Custos. Your rules and settings stay as they are;
     while it is off they do not apply. The test copy protects X meanwhile, with settings "${presetName}"${settings.x.sacredArt ? ',\n     paintings over hidden media, and 30 s of temporary reveals a day (--blur for no paintings)' : ''}.
  2. Open  about:debugging#/runtime/this-firefox , click "Load Temporary Add-on..." and choose
     ${manifest}
     It stays until you remove it there or restart Zen, and has storage of its own.
  3. Reload your X tabs, then browse X as usual. Each page is checked ${waitSec} s after it opens, and again after you scroll.${covers ? '\n     --covers: each page\'s posts are then treated as sensitive and covered, until you reload the tab.' : ''}

Reports go to ${outDir}. Press Ctrl+C when you are done, then turn Custos back on in about:addons.`);

  const hint = setTimeout(() => {
    if (!reports) console.log('\nNo report yet. Check that the test copy is loaded (step 2) and that an X tab is in front.');
  }, 90 * 1000);
  process.once('SIGINT', () => stop());
  process.once('SIGTERM', () => stop());
  await stopped;
  clearTimeout(hint);
  server.close();
  server.closeAllConnections?.();
  finish(results);
  console.log('Turn your installed Custos back on in about:addons. The test copy goes away when you remove it in about:debugging or restart Zen.');
}

function runLogin() {
  throw userFacing('Signing in is no longer needed. Run `npm run live -- attach` to check Custos in your everyday Zen, where you are already signed in to X.');
}

const runners = { check: runCheck, attach: runAttach, login: runLogin };
Promise.resolve().then(runners[command]).catch(error => {
  // Expected problems (port in use, missing build) need no stack trace.
  console.error(error?.userFacing ? error.message : error);
  process.exitCode = 2;
});
