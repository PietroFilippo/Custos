const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const rule = (domain, extra = {}) => ({
  id: domain, domain, enabled: true, closeAfterSec: 180,
  blockAfterClose: true, blockDurationSec: 1800, ...extra,
});

// A video element for the background's own frame sampling: it "loads" and
// "seeks" on the next microtask, so the harness's fake timers are not needed.
function fakeVideo() {
  const listeners = {};
  const fire = name => Promise.resolve().then(() => (listeners[name] || []).slice().forEach(listener => listener()));
  let time = 0;
  let source = '';
  return {
    videoWidth: 640, videoHeight: 360, duration: 12, readyState: 4,
    addEventListener(name, listener) { (listeners[name] ||= []).push(listener); },
    removeEventListener(name, listener) { listeners[name] = (listeners[name] || []).filter(other => other !== listener); },
    get src() { return source; },
    set src(value) { source = value; if (value) fire(/video\.twimg\.com/.test(value) && !/missing/.test(value) ? 'loadeddata' : 'error'); },
    get currentTime() { return time; },
    set currentTime(value) { time = value; fire('seeked'); },
    removeAttribute() { source = ''; },
    load() {},
  };
}

class ImageData {
  constructor(data, width = 1, height = 1) { Object.assign(this, { data, width, height }); }
}

// A page in Firefox for Android: it runs what the background hands to it, and
// tells by itself when it is shown or hidden. Where a tab is `muted`, another
// add-on keeps that event from everything but the first listener of the window.
function phonePage(tab, tell) {
  const listeners = {};
  const listen = first => (name, listener, capture) => { (listeners[name] ||= []).push({ listener, first: first && capture === true }); };
  const page = vm.createContext({
    document: { get visibilityState() { return tab.shown ? 'visible' : 'hidden'; }, addEventListener: listen(false) },
    addEventListener: listen(true),
    browser: { runtime: { sendMessage: tell } },
  });
  Object.defineProperty(page, 'outerWidth', { get: () => tab.width ?? 378 });
  return {
    run: func => vm.runInContext('(' + func + ')()', page),
    changed: name => Promise.all((listeners[name] || []).filter(({ first }) => first || !tab.muted).map(({ listener }) => listener())),
  };
}

// A page with something half written, which asks "Leave page?" in both ways there are.
function askingPage() {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  window.eval(`var drafts = 0;
    addEventListener('beforeunload', event => { drafts += 1; event.preventDefault(); event.returnValue = 'Leave?'; });
    onbeforeunload = function () { if (this === window) drafts += 1; return 'Leave?'; };`);
  return {
    run: func => window.eval('(' + func + ')()'),
    drafts: () => window.eval('drafts'),
    asks() {
      const event = new window.Event('beforeunload', { cancelable: true });
      // What the attribute returns is a question too, and JSDOM drops it.
      const own = window.onbeforeunload;
      let answer;
      if (own) window.onbeforeunload = function (...args) { answer = own.apply(this, args); };
      window.dispatchEvent(event);
      window.onbeforeunload = own;
      return event.defaultPrevented || answer != null;
    },
  };
}

// Run the actual background script through its browser event/message seams.
// Time, storage and tabs are isolated; no real tabs or extension data are touched.
async function start({ rules = [rule('x.com')], blocks = {}, accumSec = {}, tabs: initialTabs,
  url = 'https://x.com/home', xProtection = {}, xUserControls = {}, adultSites = {}, serverClock, wokenBy = null, failedReads = 0, adultListFails = false, adultListLoads = null, classify = null, tabReply = null, bitmapSize = null, picture = new ImageData(new Uint8ClampedArray([0, 0, 0, 255])), startNow = 100000, sessionFocus = null, visibleXTab = null, allTabsMatch = false, openVideo = null, fetchMedia = null, phone = false, chrome = false, system = phone ? 'Android 16' : 'Windows NT 10.0', videoReads, videoLooks, keptRules = [] } = {}) {
  let now = startNow;
  let mono = 0;
  let activeId = 1;
  let focused = true;
  let timerId = 0;
  let saved;
  let sessionSaved = { focus: sessionFocus, videoReads, videoLooks };
  const tabs = initialTabs || [{ id: 1, url, windowId: 1 }];
  const pages = new Map();
  const created = [];
  const events = { installed: [] }, timers = new Map(), alarms = new Map(), removed = [], updates = [], tabMessages = [], filters = [], menuUpdates = [];
  let menuRefreshes = 0;
  let warmUps = 0;
  const siteRules = new Map(), rulesets = new Set();
  const event = name => ({ addListener(fn, filter) { events[name === 'request' && filter?.types?.includes('main_frame') ? 'adultRequest' : name] = fn; } });
  const context = vm.createContext({
    console, URL, TextDecoder, Uint8ClampedArray, ArrayBuffer, ImageData,
    Date: class extends Date { static now() { return now; } },
    performance: { now: () => mono },
    navigator: { userAgent: `Mozilla/5.0 (${system}; rv:162.0) Gecko/20100101 Firefox/162.0` },
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, due: now + ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    TabCloserXMetadata: require('../x-metadata.js'),
    TabCloserXVerdict: require('../x-verdict.js'),
    TabCloserXUserControls: require('../x-user-controls.js'),
    TabCloserXVideoFrames: { ...require('../x-video-frames.js'), ...(openVideo ? { openVideo } : {}) },
    TabCloserAdultSites: { ...require('../adult-sites.js'), async load() {
      await adultListLoads;
      if (adultListFails) throw new Error('List unavailable');
      return { domains: new Set(['adult.example']), metadata: { count: 1, retrievedAt: '2026-09-22' } };
    } },
    TabCloserClassifier: { warmUp() { warmUps += 1; }, classifyImageData: async (pixels, sensitivity) => classify(pixels, sensitivity) },
    // Image loading for classification: a fake X image that decodes to `picture`.
    AbortController, AbortSignal,
    fetch: fetchMedia || (async target => ({ ok: true, url: target, headers: new Map([['content-type', 'image/jpeg']]), blob: async () => ({ size: 10 }) })),
    createImageBitmap: async () => (bitmapSize ? { width: bitmapSize.width, height: bitmapSize.height, close() {} } : { close() {} }),
    // As on a real canvas, what was drawn before shows under a see-through picture.
    document: { createElement: tag => tag === 'video' ? fakeVideo() : { getContext: () => {
      let layers = 0;
      return {
        clearRect() { layers = 0; },
        drawImage() { layers += 1; },
        getImageData: () => (layers === 1 ? picture : new ImageData(new Uint8ClampedArray([1, 2, 3, 255]))),
      };
    } } },
    browser: {
      storage: {
        local: {
          get: async () => {
            if (failedReads-- > 0) throw new Error('storage is not ready');
            return structuredClone({ rules, blocks, accumSec, xProtection, xUserControls, adultSites, serverClock });
          },
          set: async data => { saved = { ...saved, ...structuredClone(data) }; }, remove: async () => {},
        },
        session: {
          get: async () => structuredClone(sessionSaved),
          set: async data => { sessionSaved = { ...sessionSaved, ...structuredClone(data) }; },
        },
      },
      runtime: { getURL: value => 'moz-extension://test/' + value, onMessage: event('message'),
        onInstalled: { addListener: listener => events.installed.push(listener) } },
      scripting: { async executeScript({ target, func, world }) {
        const asking = tabs.find(item => item.id === target.tabId)?.page;
        if (asking === 'hangs') return new Promise(() => {});
        if (asking && world === 'MAIN' && target.allFrames) return [{ result: asking.run(func) }];
        const tab = phone && tabs.find(item => item.id === target.tabId);
        if (!tab || !/^https?:/.test(tab.url)) throw new Error('Missing host permission for the tab');
        if (!pages.has(tab.id)) pages.set(tab.id, phonePage(tab, message => events.message(message, { tab })));
        return [{ result: pages.get(tab.id).run(func) }];
      } },
      windows: { getLastFocused: async () => ({ id: 1, focused }), onFocusChanged: event('windowFocus') },
      tabs: {
        query: async query => query.url ? (query.active ? (visibleXTab ? [visibleXTab] : []) : allTabsMatch ? tabs.slice() : []) : query.active
          ? tabs.filter(tab => (phone ? tab.active : tab.id === activeId)) : tabs.slice(),
        sendMessage: async (tabId, message) => { tabMessages.push({ tabId, message }); return tabReply ? tabReply(message) : {}; },
        update: async (id, change) => {
          updates.push({ id, ...change });
          if (tabs.find(tab => tab.id === id)?.page?.asks?.()) return new Promise(() => {});
          Object.assign(tabs.find(tab => tab.id === id) || {}, change);
        },
        remove: async ids => {
          const waiting = tabs.find(tab => [ids].flat().includes(tab.id) && (tab.page === 'hangs' || tab.page?.asks()));
          if (waiting) return new Promise(() => {});
          removed.push(...[ids].flat());
          for (const id of [ids].flat()) {
            // A page that another app opened stays.
            const index = tabs.findIndex(tab => tab.id === id && !tab.inApp);
            if (index >= 0) tabs.splice(index, 1);
          }
          if (!tabs.some(tab => tab.id === activeId)) activeId = tabs[0]?.id;
        },
        create: async tab => { created.push(tab); },
        onActivated: event('activated'), onUpdated: event('updated'), onRemoved: event('removed'),
      },
      alarms: {
        clear: async name => alarms.delete(name),
        create: (name, options) => alarms.set(name, options), onAlarm: event('alarm'),
      },
      webRequest: {
        onBeforeRequest: event('request'),
        // Chrome tells of its cache only at the later of the two.
        onHeadersReceived: event(chrome ? 'headersTooEarly' : 'headers'),
        onResponseStarted: event(chrome ? 'headers' : 'responseStarted'),
        filterResponseData(requestId) {
          const filter = { requestId, written: [], write(data) { this.written.push(data); }, close() {} };
          filters.push(filter);
          return filter;
        },
      },
      // In Chrome the later of the two is for pages that opened in spite of the rules.
      webNavigation: { onBeforeNavigate: event(chrome ? 'beforeNavigate' : 'navigate'), onCommitted: event(chrome ? 'navigate' : 'committed') },
      menus: {
        update: async (id, change) => { menuUpdates.push({ id, ...change }); },
        refresh() { menuRefreshes += 1; },
        onShown: event('menuShown'), onHidden: event('menuHidden'), onClicked: event('menuClicked'),
      },
      ...(chrome ? { declarativeNetRequest: {
        getDynamicRules: async () => [...siteRules.values()],
        getEnabledRulesets: async () => [...rulesets],
        updateEnabledRulesets: async ({ enableRulesetIds, disableRulesetIds }) => {
          for (const id of disableRulesetIds) rulesets.delete(id);
          for (const id of enableRulesetIds) rulesets.add(id);
        },
        updateDynamicRules: async ({ removeRuleIds = [], addRules = [] }) => {
          const next = new Map([...siteRules].filter(([id]) => !removeRuleIds.includes(id)));
          for (const added of addRules) {
            if (next.has(added.id)) throw new Error('Rule with id ' + added.id + ' does not have a unique ID.');
            if (added.condition.requestDomains.some(domain => /[^\x00-\x7f]/.test(domain))) throw new Error('requestDomains must be ASCII');
            next.set(added.id, structuredClone(added));
          }
          siteRules.clear();
          for (const [id, kept] of next) siteRules.set(id, kept);
        },
      } } : {}),
    },
  });
  for (const kept of keptRules) siteRules.set(kept.id, kept);
  if (phone) for (const missing of ['windows', 'menus']) delete context.browser[missing];
  if (chrome) delete context.browser.menus;
  for (const file of ['common.js', 'x-media-utils.js', ...(chrome ? ['chrome/platform.js'] : []), 'background.js']) vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context);
  // The answer that wakes this page is handed over before anything saved has been read.
  if (wokenBy) events.headers({ url: 'https://mail.example/', fromCache: false, responseHeaders: [{ name: 'Date', value: new Date(wokenBy).toUTCString() }] });
  // The waits between tries to read the settings.
  for (let turn = failedReads * 4; turn > 0; turn -= 1) {
    await new Promise(resolve => setImmediate(resolve));
    for (const [id, timer] of [...timers]) { timers.delete(id); timer.fn(); }
  }
  await vm.runInContext('bootPromise', context);
  const send = (message, sender) => events.message(message, sender);
  const state = () => send({ type: 'getState' });
  const advance = seconds => { now += seconds * 1000; mono += seconds * 1000; };
  const tick = async () => {
    for (const [id, timer] of [...timers]) {
      if (timer.due <= now) { timers.delete(id); await timer.fn(); }
    }
    await state();
  };
  return {
    events, timers, alarms, siteRules, rulesets, removed, updates, created, send, state, tabMessages, filters, menuUpdates,
    install: async reason => { await Promise.all(events.installed.slice(0, 1).map(listener => listener({ reason }))); await state(); },
    // A page of a phone comes onto the screen or leaves it.
    async show(id, shown, change = 'visibilitychange') {
      tabs.find(tab => tab.id === id).shown = shown;
      if (change) await pages.get(id)?.changed(change);
      await state();
    },
    menuRefreshes: () => menuRefreshes,
    warmUps: () => warmUps,
    saved: () => saved,
    sessionSaved: () => sessionSaved,
    // One step of time in which nothing runs: a moment, or a sleeping computer.
    advance,
    // Time going by with the computer awake: the 30-second alarm fires.
    async use(seconds) {
      for (let left = seconds; left > 0; left -= 30) {
        advance(Math.min(30, left));
        if (left >= 30 && alarms.has('commit')) await events.alarm({ name: 'commit' });
        await tick();
      }
    },
    // Moves only the device clock, as a user changing the system time would.
    jumpClock(seconds) { now += seconds * 1000; },
    async activate(id) { activeId = id; await events.activated({ tabId: id }); await state(); },
    async focus(value) { focused = value; await events.windowFocus(value ? 1 : -1); await state(); },
    tick,
  };
}

test('manual hides persist, remain removable when unlocked, and reject removal under either X lock', async () => {
  const sender = { tab: { id: 1, url: 'https://x.com/home' } };
  const h = await start();
  assert.equal((await h.send({ type: 'xControlHide', scope: 'post', key: '123' }, sender)).ok, true);
  assert.equal(h.saved().xUserControls.posts['123'], 100000);
  assert.equal((await h.send({ type: 'xControlRemove', scope: 'post', key: '123' }, sender)).ok, true);
  const locked = await start({ xProtection: { labeled: { enabled: true, lockUntil: 900000 }, revealDailySec: 6 }, xUserControls: { posts: {123: 100000} } });
  assert.equal((await locked.send({ type: 'xControlRemove', scope: 'post', key: '123' }, sender)).ok, false);
  assert.equal((await locked.send({ type: 'saveXProtection', labeled: true, model: false, revealDailySec: 9 })).ok, false);
  assert.equal((await locked.state()).xProtection.revealDailySec, 6);
  assert.equal((await locked.send({ type: 'saveXProtection', labeled: true, model: false, revealDailySec: 3 })).ok, true);
});

test('simultaneous reveal requests are serialized and reserve storage before permission is returned', async () => {
  const h = await start({ xProtection: { revealDailySec: 5 } });
  const sender = { tab: { id: 1, url: 'https://x.com/home' } };
  const results = await Promise.all(['123', '456'].map(postId => h.send({ type: 'xControlRevealStart', postId }, sender)));
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(h.saved().xUserControls.ledger.usedMs, 3000);
  assert.ok(h.saved().xUserControls.ledger.lease.token);
  h.advance(1);
  await h.send({ type: 'xControlRevealEnd', token: results[0].token, postId: '123' }, sender);
  assert.equal(h.saved().xUserControls.ledger.usedMs, 1000);
  await h.focus(false);
  assert.equal((await h.send({ type: 'xControlRevealStart', postId: '789' }, sender)).ok, false);
});

test('unrelated tabs cannot access manual hide or reveal state', async () => {
  const h = await start();
  assert.equal((await h.send({ type: 'xControlGet' }, { tab: { id: 1, url: 'https://example.com' } })).ok, false);
});

test('independent site timers pause on tab/window changes and close only matching tabs', async () => {
  const h = await start({ rules: [rule('x.com'), rule('reddit.com')], tabs: [
    { id: 1, url: 'https://x.com' }, { id: 2, url: 'https://reddit.com' },
    { id: 3, url: 'https://mobile.x.com', windowId: 2 },
  ] });
  h.advance(10); await h.activate(2);
  h.advance(20); await h.focus(false);
  h.advance(90); await h.focus(true);
  await h.activate(1);
  const state = await h.state();
  assert.equal(state.accumSec['x.com'], 10);
  assert.equal(state.accumSec['reddit.com'], 20);
  await h.use(170);
  assert.deepEqual(h.removed, [1, 3]);
  assert.equal((await h.state()).accumSec['reddit.com'], 20);
  assert.ok((await h.state()).blocks['x.com']);
});

test('concurrent activation and window-focus notifications count an interval once', async () => {
  const h = await start();
  h.advance(10);
  await Promise.all([h.events.activated({ tabId: 1 }), h.events.windowFocus(1)]);
  assert.equal((await h.state()).accumSec['x.com'], 10);
});

test('the most specific enabled domain controls its own timer regardless of rule order', async () => {
  for (const reverse of [false, true]) {
    const rules = [rule('example.com'), rule('video.example.com', { closeAfterSec: 30 })];
    const h = await start({ rules: reverse ? rules.reverse() : rules, url: 'https://video.example.com/watch' });
    assert.equal((await h.state()).focus.domain, 'video.example.com');
    h.advance(30); await h.tick();
    assert.ok((await h.state()).blocks['video.example.com']);
    assert.equal((await h.state()).blocks['example.com'], undefined);
  }
});

test('an expired parent block cannot mask an active child block on navigation', async () => {
  const h = await start({ url: 'https://untracked.test', blocks: {
    'example.com': { until: 99000 }, 'video.example.com': { until: 700000 },
  } });
  await h.events.navigate({ frameId: 0, tabId: 1, url: 'https://video.example.com/watch' });
  await h.state();
  assert.match(h.updates[0]?.url || '', /blocked.html\?domain=video.example.com/);
});

test('the longest applicable block wins, including an active parent block', async () => {
  const h = await start({ url: 'https://untracked.test', blocks: {
    'video.example.com': { until: 200000 }, 'example.com': { until: 700000 },
  } });
  await h.events.navigate({ frameId: 0, tabId: 1, url: 'https://video.example.com/watch' });
  await h.state();
  assert.match(h.updates[0]?.url || '', /domain=example.com&until=700000/);
});

test('duplicate normalized domains are rejected without changing saved rules', async () => {
  const h = await start();
  const response = await h.send({ type: 'saveRules', rules: [
    rule('x.com'), rule('https://www.X.com/home', { id: 'duplicate', enabled: false }),
  ] });
  assert.equal(response.ok, false);
  assert.match(response.error, /already|duplicate/i);
  assert.equal((await h.state()).rules.length, 1);
});

test('legacy disabled duplicates cannot supply an enabled rule\'s block duration', async () => {
  const h = await start({ rules: [
    rule('x.com', { id: 'disabled', enabled: false, blockDurationSec: 60 }), rule('x.com'),
  ] });
  await h.use(180);
  assert.equal((await h.state()).blocks['x.com'].until, 280000 + 1800000);
});

test('resetting an active timer reschedules its timeout and ignores an obsolete alarm', async () => {
  const h = await start();
  const obsoleteTimeout = [...h.timers.values()][0].fn;
  await h.use(100);
  await h.send({ type: 'resetAccum', domain: 'x.com' });
  assert.equal((await h.state()).accumSec['x.com'], 0);
  h.advance(80); await obsoleteTimeout(); await h.events.alarm({ name: 'autoclose' }); await h.tick();
  assert.deepEqual(h.removed, []);
  await h.use(100);
  assert.deepEqual(h.removed, [1]);
});

test('a page with something half written is closed without “Leave page?”, and hears that it is left', async () => {
  const page = askingPage();
  assert.equal(page.asks(), true);
  const h = await start({ tabs: [{ id: 1, url: 'https://x.com/home' }, { id: 2, url: 'https://x.com/compose', page }] });
  await h.use(180);
  assert.deepEqual(h.removed, [1, 2]);
  assert.equal(page.drafts(), 4, 'both of its handlers ran again, to save a draft');
  // Sent to the block page instead of closed.
  const blocked = askingPage();
  const back = await start({ tabs: [{ id: 1, url: 'https://example.org' }, { id: 2, url: 'https://x.com/compose', page: blocked }], blocks: { 'x.com': { until: 900000 } } });
  await back.activate(2);
  assert.match(back.updates[0].url, /blocked\.html\?domain=x\.com/);
  assert.equal(blocked.asks(), false);
});

test('a page that cannot be closed holds up neither the other timers nor the settings', async () => {
  const tabs = [{ id: 1, url: 'https://x.com/home', page: 'hangs' }, { id: 2, url: 'https://reddit.com' }];
  const h = await start({ rules: [rule('x.com', { closeAfterSec: 20 }), rule('reddit.com', { closeAfterSec: 20 })], tabs });
  h.advance(20);
  h.tick();
  let answered = false;
  h.state().then(() => { answered = true; });
  for (let second = 0; second < 6 && !answered; second += 1) {
    for (let turn = 0; turn < 5; turn += 1) await new Promise(setImmediate);
    h.advance(1);
    h.tick();
  }
  for (let turn = 0; turn < 5; turn += 1) await new Promise(setImmediate);
  assert.equal(answered, true);
  assert.ok((await h.state()).blocks['x.com'], 'the site is blocked all the same');
  assert.match(h.updates.at(-1).url, /blocked\.html\?domain=x\.com/, 'and its page is sent to the block page');
  await h.activate(2);
  await h.use(20);
  assert.deepEqual(h.removed, [2]);
});

test('time the computer slept is not time spent on the site', async () => {
  const h = await start({ rules: [rule('x.com', { closeAfterSec: 1800 })] });
  await h.use(600);
  assert.equal((await h.state()).accumSec['x.com'], 600);
  // A night asleep with the site in front: every timer is due on waking.
  h.advance(8 * 3600);
  assert.ok((await h.state()).accumSec['x.com'] <= 690, 'the popup does not show it either');
  await h.events.alarm({ name: 'autoclose' });
  await h.events.alarm({ name: 'commit' });
  await h.tick();
  assert.deepEqual(h.removed, [], 'the tab is still there');
  const awake = await h.state();
  assert.equal(awake.blocks['x.com'], undefined);
  assert.equal(awake.focus.domain, 'x.com', 'and is still counted');
  const used = awake.accumSec['x.com'];
  assert.ok(used >= 600 && used <= 690, String(used));
  await h.use(1800 - used - 1);
  assert.deepEqual(h.removed, []);
  await h.use(1);
  assert.deepEqual(h.removed, [1], 'the limit is still the limit');
});

test('a clock that jumps while the background page is unloaded does not use up a limit', async () => {
  const sessionFocus = { tabId: 1, domain: 'x.com', enteredAt: 100000 - 5 * 3600 * 1000 };
  const h = await start({ rules: [rule('x.com', { closeAfterSec: 1800 })], accumSec: { 'x.com': 60 }, sessionFocus });
  const { accumSec, blocks } = await h.state();
  assert.ok(accumSec['x.com'] >= 60 && accumSec['x.com'] <= 150, String(accumSec['x.com']));
  assert.equal(blocks['x.com'], undefined);
  assert.deepEqual(h.removed, []);
});

test('saving after deleting the active rule does not resurrect orphan elapsed time', async () => {
  const h = await start();
  h.advance(10);
  assert.equal((await h.send({ type: 'saveRules', rules: [] })).ok, true);
  assert.equal((await h.state()).accumSec['x.com'], undefined);
  assert.equal(h.timers.size, 0);
});

test('a new subdomain rule cannot override a currently locked parent timer', async () => {
  const h = await start({ rules: [rule('example.com', { disableLockedUntil: 700000 })] });
  const response = await h.send({ type: 'saveRules', rules: [rule('example.com'), rule('video.example.com')] });
  assert.equal(response.ok, false);
  assert.match(response.error, /locked/i);
});

test('a stale close signal after switching sites cannot close the new site early', async () => {
  const h = await start({ rules: [rule('x.com'), rule('reddit.com')], tabs: [
    { id: 1, url: 'https://x.com' }, { id: 2, url: 'https://reddit.com' },
  ] });
  const stale = [...h.timers.values()][0].fn;
  await h.use(100); await h.activate(2);
  await stale(); await h.events.alarm({ name: 'autoclose' }); await h.state();
  assert.deepEqual(h.removed, []);
  assert.equal((await h.state()).focus.domain, 'reddit.com');
});

const settingsSender = { url: 'moz-extension://test/options.html' };
test('independent allowance lock persists, accepts decreases, rejects increases and shortening, then expires', async () => {
  const h = await start({ xProtection: { revealDailySec: 5 } });
  assert.equal((await h.send({ type: 'lockXReveal', durationSec: 120 }, settingsSender)).ok, true);
  assert.equal(h.saved().xProtection.revealLockUntil, 220000);
  assert.equal((await h.send({ type: 'saveXProtection', revealDailySec: 6 })).ok, false);
  assert.equal((await h.send({ type: 'lockXReveal', durationSec: 60 })).ok, false);
  assert.equal((await h.send({ type: 'saveXProtection', revealDailySec: 0 })).ok, true);
  const restarted = await start({ xProtection: h.saved().xProtection });
  assert.equal((await restarted.send({ type: 'saveXProtection', revealDailySec: 1 })).ok, false);
  restarted.advance(121);
  assert.equal((await restarted.send({ type: 'saveXProtection', revealDailySec: 1 })).ok, true);
});
test('adult blocking is opt-in, catches existing tabs and subframes, and preserves its lock across restart', async () => {
  const h = await start({ tabs: [{ id: 1, url: 'https://www.adult.example/video', windowId: 1 }, { id: 2, url: 'https://x.com/home', windowId: 1 }] });
  assert.equal(Object.keys(await h.events.adultRequest({ type: 'main_frame', url: 'https://adult.example/' })).length, 0);
  assert.equal((await h.send({ type: 'saveAdultSites', enabled: true }, settingsSender)).ok, true);
  assert.equal(h.updates.length, 1);
  assert.match(h.updates[0].url, /reason=adult/);
  assert.match((await h.events.adultRequest({ type: 'main_frame', url: 'https://cdn.adult.example/' })).redirectUrl, /reason=adult/);
  assert.equal((await h.events.adultRequest({ type: 'sub_frame', url: 'https://adult.example/' })).cancel, true);
  assert.equal(Object.keys(await h.events.adultRequest({ type: 'main_frame', url: 'https://notadult.example/' })).length, 0);
  assert.equal((await h.send({ type: 'lockAdultSites', durationSec: 120 }, settingsSender)).ok, true);
  assert.equal((await h.send({ type: 'saveAdultSites', enabled: false }, settingsSender)).ok, false);
  assert.equal((await h.send({ type: 'lockAdultSites', durationSec: 60 }, settingsSender)).ok, false);
  const restarted = await start({ adultSites: h.saved().adultSites });
  assert.equal((await restarted.send({ type: 'saveAdultSites', enabled: false }, settingsSender)).ok, false);
  restarted.advance(121);
  assert.equal((await restarted.state()).adultSites.enabled, true, 'expiry unlocks settings, not websites');
  assert.equal((await restarted.send({ type: 'saveAdultSites', enabled: false }, settingsSender)).ok, true);
});
test('a missing adult list prevents enabling; a broken locked installation explains the failure instead of bypassing', async () => {
  const h = await start({ adultListFails: true });
  assert.equal((await h.send({ type: 'saveAdultSites', enabled: true }, settingsSender)).ok, false);
  assert.equal((await h.state()).adultSites.enabled, false);
  const locked = await start({ adultSites: { enabled: true, lockUntil: 999999 }, adultListFails: true });
  assert.match((await locked.events.adultRequest({ type: 'main_frame', url: 'https://example.org' })).redirectUrl, /unavailable=1/);
});
test('adult protection cannot be changed by content scripts', async () => {
  const h = await start();
  assert.equal((await h.send({ type: 'saveAdultSites', enabled: true }, { tab: { id: 1, url: 'https://x.com' } })).ok, false);
});

test('sacred art is a presentation switch: editable under every X lock and never touches the tiers', async () => {
  const xProtection = {
    labeled: { enabled: true, lockUntil: 900000 },
    model: { enabled: true, sensitivity: 'strict', lockUntil: 900000 },
  };
  const h = await start({ xProtection });
  assert.equal((await h.state()).xProtection.sacredArt, false, 'blur is the default');
  assert.equal((await h.send({ type: 'saveXProtection', sacredArt: true }, settingsSender)).ok, true);
  let saved = (await h.state()).xProtection;
  assert.equal(saved.sacredArt, true);
  assert.equal(saved.model.enabled, true, 'an omitted tier keeps its value');
  assert.equal(saved.labeled.enabled, true);
  assert.equal((await h.send({ type: 'saveXProtection', sacredArt: false }, settingsSender)).ok, true);
  saved = (await h.state()).xProtection;
  assert.equal(saved.sacredArt, false, 'switching back to blur is allowed during the lock too');
  assert.equal(saved.model.sensitivity, 'strict');
  const unlocked = await start({ xProtection: { model: { enabled: true } } });
  assert.equal((await unlocked.send({ type: 'saveXProtection', sacredArt: true }, settingsSender)).ok, true);
  assert.equal((await unlocked.state()).xProtection.model.enabled, true, 'presentation saves never switch protection off');
});

test('profile settings save from settings only and stay editable under an X lock', async () => {
  const h = await start({ xProtection: { labeled: { enabled: true, lockUntil: 900000 } } });
  assert.deepEqual(JSON.parse(JSON.stringify((await h.state()).xProtection.profile)), {
    images: 'off', avatars: true, banners: true, markers: false, names: false, alias: 'virtue', collapse: false,
  }, 'profile protection is off by default');
  assert.equal((await h.send({ type: 'saveXProfile', images: 'everyone' }, { tab: { id: 1, url: 'https://x.com/home' } })).ok, false,
    'content scripts cannot change profile protection');
  assert.equal((await h.send({ type: 'saveXProfile', images: 'flagged', names: true, collapse: true }, settingsSender)).ok, true);
  assert.equal((await h.send({ type: 'saveXProfile', images: 'everyone' }, settingsSender)).ok, true, 'widening is allowed');
  assert.equal((await h.send({ type: 'saveXProfile', images: 'flagged' }, settingsSender)).ok, true, 'narrowing is allowed under the lock');
  assert.equal((await h.send({ type: 'saveXProfile', names: false, markers: true }, settingsSender)).ok, true);
  assert.equal((await h.send({ type: 'saveXProfile', alias: 'plain' }, settingsSender)).ok, true);
  assert.equal((await h.send({ type: 'saveXProfile', images: 'all' }, settingsSender)).ok, false, 'unknown scopes are rejected');
  const profile = (await h.state()).xProtection.profile;
  assert.equal(profile.images, 'flagged');
  assert.equal(profile.names, false);
  assert.equal(profile.markers, true);
  assert.equal(profile.alias, 'plain');
  assert.equal(h.saved().xProtection.profile.images, 'flagged');
  assert.equal((await h.send({ type: 'saveXProfile', images: 'off', collapse: false }, settingsSender)).ok, true, 'it can be turned off entirely');
  assert.equal((await h.send({ type: 'saveXProtection', labeled: false, model: false }, settingsSender)).ok, false, 'the media protection stays locked');
});

test('account flags are parsed from X responses only while profile protection needs them', async () => {
  const user = { __typename: 'User', rest_id: '7', core: { screen_name: 'flagged', name: 'Name' }, legacy: { possibly_sensitive: true } };
  const payload = new TextEncoder().encode(JSON.stringify({ data: { user: { result: user } } }));
  const request = { tabId: 3, requestId: 'r1', url: 'https://x.com/i/api/graphql/abc/UserByScreenName?variables=%7B%7D' };
  const off = await start();
  off.events.request(request);
  assert.equal(off.filters.length, 0, 'nothing is intercepted while X and profile protection are off');
  const on = await start({ xProtection: { profile: { images: 'flagged' } } });
  on.events.request(request);
  assert.equal(on.filters.length, 1, 'profile-only protection still reads account data');
  const filter = on.filters[0];
  filter.ondata({ data: payload.buffer });
  await filter.onstop();
  assert.equal(filter.written.length, 1, 'response bytes pass through untouched');
  const delivered = on.tabMessages.find(entry => entry.message.type === 'xSensitiveMediaMetadata');
  assert.equal(delivered.tabId, 3);
  assert.equal(JSON.stringify(delivered.message.metadata.accounts.map(account => [account.handle, account.flagged])), '[["flagged",true]]');
  assert.equal(JSON.stringify(delivered.message).includes('Name'), false, 'display names are never forwarded');
  assert.equal(on.saved()?.xAccounts, undefined, 'account flags are never stored');
});

test('SafeSearch rewrites search engines to their strict filter and shares the adult-site lock', async () => {
  const h = await start();
  const request = url => h.events.adultRequest({ type: 'main_frame', url });
  assert.equal(Object.keys(await request('https://www.google.com/search?q=test')).length, 0, 'off by default');
  assert.equal((await h.send({ type: 'saveAdultSites', enabled: true, safeSearch: true }, settingsSender)).ok, true);
  assert.equal((await request('https://www.google.com/search?q=test&tbm=isch&safe=off')).redirectUrl, 'https://www.google.com/search?q=test&tbm=isch&safe=active');
  assert.equal((await request('https://www.google.co.uk/search?q=test')).redirectUrl, 'https://www.google.co.uk/search?q=test&safe=active');
  assert.equal(Object.keys(await request('https://www.google.com/search?q=test&safe=active')).length, 0, 'no redirect loop');
  assert.equal((await request('https://www.bing.com/images/search?q=test')).redirectUrl, 'https://www.bing.com/images/search?q=test&adlt=strict');
  assert.equal((await request('https://duckduckgo.com/?q=test')).redirectUrl, 'https://duckduckgo.com/?q=test&kp=1');
  assert.equal(Object.keys(await request('https://duckduckgo.com/about')).length, 0);
  const posted = await h.events.adultRequest({ type: 'main_frame', url: 'https://html.duckduckgo.com/html/', requestBody: { formData: { q: ['test query'] } } });
  assert.equal(posted.redirectUrl, 'https://html.duckduckgo.com/html/?q=test+query&kp=1', 'HTML and Lite searches post their query in the body');
  assert.equal(Object.keys(await h.events.adultRequest({ type: 'main_frame', url: 'https://lite.duckduckgo.com/lite/' })).length, 0, 'the empty search form loads');
  assert.equal((await request('https://search.brave.com/images?q=test')).redirectUrl, 'https://search.brave.com/images?q=test&safesearch=strict');
  assert.equal(Object.keys(await request('https://www.google.com/maps?q=test')).length, 0, 'only search pages are rewritten');
  assert.equal(Object.keys(await h.events.adultRequest({ type: 'sub_frame', url: 'https://www.google.com/search?q=test' })).length, 0);
  assert.equal((await h.send({ type: 'lockAdultSites', durationSec: 120 }, settingsSender)).ok, true);
  assert.equal((await h.send({ type: 'saveAdultSites', enabled: true, safeSearch: false }, settingsSender)).ok, true, 'SafeSearch stays editable during the lock');
  assert.equal(Object.keys(await request('https://www.google.com/search?q=test')).length, 0);
  assert.equal((await h.send({ type: 'saveAdultSites', enabled: false, safeSearch: false }, settingsSender)).ok, false, 'blocking itself stays locked');
  assert.equal((await h.send({ type: 'saveAdultSites', enabled: true, safeSearch: true }, settingsSender)).ok, true);
  assert.equal((await request('https://www.google.com/search?q=test')).redirectUrl, 'https://www.google.com/search?q=test&safe=active');
});

test('time per post is 3-5 s and the daily allowance at most 50 s; both reach the ledger and only go down while locked', async () => {
  const h = await start({ xProtection: { revealDailySec: 30 } });
  const sender = { tab: { id: 1, url: 'https://x.com/home' } };
  assert.equal((await h.state()).xProtection.revealPerPostSec, 3, 'defaults to 3 s');
  for (const invalid of [2, 6, 10, 4.5, '4']) {
    assert.equal((await h.send({ type: 'saveXProtection', revealPerPostSec: invalid }, settingsSender)).ok, false, String(invalid));
  }
  for (const invalid of [51, 3600, -1, 2.5]) {
    assert.equal((await h.send({ type: 'saveXProtection', revealDailySec: invalid }, settingsSender)).ok, false, String(invalid));
  }
  assert.equal((await h.send({ type: 'saveXProtection', revealDailySec: 50 }, settingsSender)).ok, true);
  assert.equal((await h.send({ type: 'saveXProtection', revealPerPostSec: 5 }, settingsSender)).ok, true);
  const reveal = await h.send({ type: 'xControlRevealStart', postId: '123' }, sender);
  assert.equal(reveal.durationMs, 5000, 'the background caps reveals with the configured time');
  assert.equal((await h.send({ type: 'xControlGet', postId: '456' }, sender)).revealPerPostSec, 5);
  assert.equal((await h.send({ type: 'lockXReveal', durationSec: 120 }, settingsSender)).ok, true);
  assert.equal((await h.send({ type: 'saveXProtection', revealPerPostSec: 4 }, settingsSender)).ok, true, 'decreasing is allowed');
  assert.equal((await h.send({ type: 'saveXProtection', revealPerPostSec: 5 }, settingsSender)).ok, false, 'no increase under the allowance lock');
  assert.equal((await h.send({ type: 'saveXProtection', revealDailySec: 20 }, settingsSender)).ok, true);
  assert.equal((await h.send({ type: 'saveXProtection', revealDailySec: 21 }, settingsSender)).ok, false);
  const xLocked = await start({ xProtection: { revealDailySec: 30, revealPerPostSec: 4, labeled: { enabled: true, lockUntil: 900000 } } });
  assert.equal((await xLocked.state()).xProtection.revealPerPostSec, 4, 'a saved value survives restart');
  assert.equal((await xLocked.send({ type: 'saveXProtection', revealPerPostSec: 5 }, settingsSender)).ok, false, 'no increase under an X lock');
  const legacy = await start({ xProtection: { revealDailySec: 600, revealPerPostSec: 8 } });
  assert.equal((await legacy.state()).xProtection.revealDailySec, 50, 'older, larger allowances are lowered to the new maximum');
  assert.equal((await legacy.state()).xProtection.revealPerPostSec, 5);
});

const xSender = { tab: { id: 1, url: 'https://x.com/home' } };
// What the classifier answers for a picture with this adult score.
const scored = (adult, sensitivity = 'balanced') => require('../x-verdict.js').decidePredictions(
  [{ className: 'NSFL', probability: 0 }, { className: 'NSFW', probability: adult }, { className: 'SFW', probability: 1 - adult }], sensitivity);

test('enum values from Object.prototype never pass validation or lock checks', async () => {
  const locked = await start({ xProtection: { labeled: { enabled: true, lockUntil: 900000 }, model: { enabled: true, sensitivity: 'strict', lockUntil: 900000 },
    profile: { images: 'flagged', avatars: true } } });
  for (const images of ['constructor', '__proto__', 'toString']) {
    assert.equal((await locked.send({ type: 'saveXProfile', images }, settingsSender)).ok, false, images);
  }
  for (const sensitivity of ['__proto__', 'constructor', 'hasOwnProperty']) {
    assert.equal((await locked.send({ type: 'saveXProtection', sensitivity }, settingsSender)).ok, false, sensitivity);
  }
  const state = (await locked.state()).xProtection;
  assert.equal(state.profile.images, 'flagged');
  assert.equal(state.model.sensitivity, 'strict');
  const stored = await start({ xProtection: { model: { enabled: true, sensitivity: '__proto__' }, profile: { images: 'constructor' } } });
  assert.equal((await stored.state()).xProtection.model.sensitivity, 'balanced', 'tampered storage normalizes safely');
  assert.equal((await stored.state()).xProtection.profile.images, 'off');
  const verdict = require('../x-verdict.js');
  assert.equal(verdict.presetValues('__proto__'), verdict.presetValues('balanced'));
});

test('overflowing lock durations are rejected and never erase an existing lock', async () => {
  const h = await start({ rules: [rule('x.com', { disableLockedUntil: 900000 })], xProtection: { labeled: { enabled: true, lockUntil: 900000 } } });
  for (const durationSec of [1e308, Infinity, 'forever', 30]) {
    assert.equal((await h.send({ type: 'lockRule', id: 'x.com', durationSec })).ok, false, String(durationSec));
    assert.equal((await h.send({ type: 'lockXProtection', target: 'labeled', durationSec })).ok, false, String(durationSec));
    assert.equal((await h.send({ type: 'lockXReveal', durationSec }, settingsSender)).ok, false, String(durationSec));
  }
  const state = await h.state();
  assert.equal(state.rules[0].disableLockedUntil, 900000);
  assert.equal(state.xProtection.labeled.lockUntil, 900000);
  assert.equal((await h.send({ type: 'saveXProtection', labeled: false, model: false }, settingsSender)).ok, false, 'the X lock still holds');
});

test('a locked timer cannot be reset, and a locked rule may only get stricter', async () => {
  const h = await start({ rules: [rule('x.com', { closeAfterSec: 600, blockDurationSec: 1800, disableLockedUntil: 900000 })] });
  assert.equal((await h.send({ type: 'resetAccum', domain: 'x.com' })).ok, false);
  const base = (await h.state()).rules[0];
  const save = change => h.send({ type: 'saveRules', rules: [{ ...base, ...change }] });
  assert.equal((await save({ closeAfterSec: 900 })).ok, false, 'a longer limit is looser');
  assert.equal((await save({ blockDurationSec: 600 })).ok, false, 'a shorter block is looser');
  assert.equal((await save({ blockAfterClose: false })).ok, false, 'removing the block is looser');
  assert.equal((await save({ enabled: false })).ok, false);
  assert.equal((await save({ domain: 'y.com' })).ok, false);
  assert.equal((await save({ closeAfterSec: 300, blockDurationSec: 3600, lockUnblock: true })).ok, true, 'stricter edits are allowed');
  const saved = (await h.state()).rules[0];
  assert.equal(saved.closeAfterSec, 300);
  assert.equal(saved.disableLockedUntil, 900000, 'the lock is kept');
  assert.equal((await h.send({ type: 'saveRules', rules: [{ ...saved, lockUnblock: false }] })).ok, false, 'early unblock stays locked');
});

test('a trailing dot in the host cannot escape timers, cooldowns, or protections', async () => {
  const h = await start({ rules: [rule('x.com')], blocks: { 'x.com': { until: 900000 } }, tabs: [{ id: 1, url: 'https://example.com', windowId: 1 }] });
  assert.equal((await h.events.adultRequest({ type: 'main_frame', url: 'https://x.com./home' })).redirectUrl, 'https://x.com/home');
  await h.events.navigate({ frameId: 0, tabId: 1, url: 'https://x.com./home' });
  await h.state();
  assert.match(h.updates.at(-1)?.url || '', /blocked\.html\?domain=x\.com/);
});

test('how hidden posts are handled stays editable under an X lock; the media protection does not', async () => {
  const locked = await start({ xProtection: { labeled: { enabled: true, lockUntil: 900000 }, replaceText: true, blockLike: true, groupMedia: true } });
  for (const change of [{ replaceText: false }, { blockLike: false }, { groupMedia: false }, { sacredArt: true }, { replaceText: true, groupMedia: true }]) {
    assert.equal((await locked.send({ type: 'saveXProtection', ...change }, settingsSender)).ok, true, JSON.stringify(change));
  }
  const state = (await locked.state()).xProtection;
  assert.equal(state.blockLike, false);
  assert.equal(state.replaceText, true);
  assert.equal(state.labeled.enabled, true, 'the level is untouched');
  assert.equal((await locked.send({ type: 'saveXProtection', labeled: false, model: false }, settingsSender)).ok, false, 'the level stays locked');
});

test('settings that cannot be read at first are read again, and never replaced by the defaults', async () => {
  const until = 100000 + DAY;
  const late = await start({ ...lockedProfile(until), failedReads: 3 });
  assert.equal((await late.state()).rules.length, 1, 'read at the fourth try');
  assert.deepEqual(await refusals(late), Object.keys(loosenings));
  const never = await start({ ...lockedProfile(until), failedReads: 100 });
  await assert.rejects(never.state(), /could not read its settings/);
  await assert.rejects(never.send({ type: 'saveRules', rules: [] }, settingsSender), /could not read its settings/);
  never.events.headers({ url: 'https://x.com/', fromCache: false, responseHeaders: [{ name: 'Date', value: new Date(100000).toUTCString() }] });
  assert.equal(never.saved()?.rules, undefined, 'nothing saved is overwritten');
});

test('moving the system clock forward does not end locks once a server time is known', async () => {
  const h = await start({ xProtection: { labeled: { enabled: true }, model: { enabled: true } } });
  assert.equal((await h.send({ type: 'lockXProtection', target: 'model', durationSec: 120 })).ok, true);
  h.events.headers({ url: 'https://x.com/', fromCache: false, responseHeaders: [{ name: 'Date', value: new Date(100000).toUTCString() }] });
  h.jumpClock(10 * 86400);
  assert.equal((await h.send({ type: 'saveXProtection', labeled: false, model: false }, settingsSender)).ok, false, 'the lock holds after a clock jump');
  h.advance(121);
  assert.equal((await h.send({ type: 'saveXProtection', labeled: false, model: false }, settingsSender)).ok, true, 'real elapsed time still ends it');
});

// A website's answer, as the background sees it: only its Date header counts.
const website = (h, url, at) => h.events.headers({ url, fromCache: false, responseHeaders: [{ name: 'Date', value: new Date(at).toUTCString() }] });
const DAY = 86400000;
// Everything a lock keeps from being loosened, tried the way the settings page would.
const loosenings = {
  'switching X protection off': { type: 'saveXProtection', labeled: false, model: false },
  'a lower sensitivity': { type: 'saveXProtection', labeled: true, model: true, sensitivity: 'lenient' },
  'a larger reveal allowance': { type: 'saveXProtection', labeled: true, model: true, revealDailySec: 30 },
  'switching adult-site protection off': { type: 'saveAdultSites', enabled: false },
  'deleting a locked site': { type: 'saveRules', rules: [] },
  'ending a cooldown early': { type: 'unblock', domain: 'x.com' },
};
async function refusals(h) {
  const refused = [];
  for (const [name, message] of Object.entries(loosenings)) {
    const result = await h.send(structuredClone(message), { url: 'moz-extension://test/options.html' });
    if (result?.ok === false) refused.push(name);
  }
  return refused;
}
// Saved state of a profile whose every lock runs until `until`.
const lockedProfile = until => ({
  rules: [rule('x.com', { lockUnblock: true, disableLockedUntil: until })],
  blocks: { 'x.com': { until } },
  xProtection: { labeled: { enabled: true, lockUntil: until }, model: { enabled: true, lockUntil: until, sensitivity: 'strict' }, revealDailySec: 10, revealLockUntil: until },
  adultSites: { enabled: true, lockUntil: until },
});

test('a browser restart with the system clock moved forward does not end locks', async () => {
  const last = Date.UTC(2026, 11, 15, 12);
  const h = await start({ ...lockedProfile(last + 7 * DAY), serverClock: { server: last, wall: last }, startNow: last + 30 * DAY });
  assert.deepEqual(await refusals(h), Object.keys(loosenings), 'before any website has answered');
  // The first answer alone puts the clock right: it lies between the last known time and the clock's.
  website(h, 'https://news.example/', last + 60000);
  assert.deepEqual(await refusals(h), Object.keys(loosenings), 'after one website has answered');
  const state = await h.state();
  assert.ok(Math.abs(state.trustedNow - (last + 60000)) <= 60000, 'the time is right after one website');
  assert.equal(state.lockNow, state.trustedNow);
  h.advance(7 * 86400);
  assert.deepEqual(await refusals(h), [], 'the locks end when their time has really passed');
});

test('a lock that ended while the browser was closed opens with the first website', async () => {
  const last = Date.UTC(2026, 11, 15, 12);
  const h = await start({ ...lockedProfile(last + DAY), serverClock: { server: last, wall: last }, startNow: last + 2 * DAY });
  const before = await h.state();
  assert.equal(before.lockNow, last, 'locks go by the last time a website gave');
  assert.equal(before.trustedNow, last + 2 * DAY, 'the rest goes by the present time');
  const refused = await h.send({ type: 'saveAdultSites', enabled: false }, settingsSender);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /any website/, 'the refusal says what opens it');
  website(h, 'https://news.example/', last + 2 * DAY);
  assert.deepEqual(await refusals(h), []);
});

test('a mark that came due while the browser was closed shows its media once a website has answered', async () => {
  const last = Date.UTC(2026, 11, 15, 12);
  const key = '123|https://pbs.twimg.com/media/example';
  const marks = { safe: { [key]: { at: last, activeAt: last + DAY, video: false } } };
  const told = h => h.tabMessages.filter(item => item.message.type === 'xControlsChanged').map(item => item.message.snapshot.safeMarks[0].active);
  // A clock moved forward by two days, then a clock that is right.
  for (const [answer, active] of [[last + 60000, false], [last + 2 * DAY, true]]) {
    const h = await start({ tabs: [{ id: 1, url: 'https://x.com/home', windowId: 1 }], allTabsMatch: true, xProtection: { labeled: { enabled: true }, model: { enabled: true } }, xUserControls: marks, serverClock: { server: last, wall: last }, startNow: last + 2 * DAY });
    const before = await h.send({ type: 'xControlGet' }, { tab: { id: 1, url: 'https://x.com/home' } });
    assert.equal(before.safeMarks[0].active, false, 'not on the system clock’s word alone');
    website(h, 'https://x.com/', answer);
    await h.state();
    assert.deepEqual(told(h), active ? [true] : [], 'open X tabs are told when it takes effect');
    const woken = await start({ tabs: [{ id: 1, url: 'https://x.com/home', windowId: 1 }], allTabsMatch: true, xProtection: { labeled: { enabled: true }, model: { enabled: true } }, xUserControls: marks, serverClock: { server: last, wall: last }, startNow: last + 2 * DAY, wokenBy: answer });
    await woken.state();
    assert.deepEqual(told(woken), active ? [true] : [], 'also by the answer that woke this page');
  }
});

test('the date of a copy from a shared cache is not taken for the time', async () => {
  const last = Date.UTC(2026, 11, 15, 12);
  const h = await start({ serverClock: { server: last, wall: last }, startNow: last + 8 * 3600000 });
  h.events.headers({ url: 'https://wiki.example/', fromCache: false, responseHeaders: [{ name: 'date', value: new Date(last + 3600000).toUTCString() }, { name: 'age', value: '25200' }] });
  assert.equal((await h.state()).trustedNow, last + 8 * 3600000);
  assert.equal((await h.state()).lockNow, last + 3600000, 'it is that late at least; the rest waits for a fresh answer');
  h.events.headers({ url: 'https://wiki.example/', fromCache: false, responseHeaders: [{ name: 'date', value: new Date(last + 8 * 3600000).toUTCString() }, { name: 'age', value: '3' }] });
  assert.equal((await h.state()).lockNow, last + 8 * 3600000);
});

test('a copy from a shared cache still tells that it is at least as late as its date', async () => {
  const last = Date.UTC(2026, 11, 15, 12), HOUR = 3600000;
  const copy = (h, date, age, url = 'https://wiki.example/') => h.events.headers({ url, fromCache: false, responseHeaders: [{ name: 'date', value: new Date(date).toUTCString() }, { name: 'age', value: String(age) }] });
  // Many networks send the present time with the age of the copy. A date is never
  // later than now, so one that is the system clock's proves it right.
  const h = await start({ serverClock: { server: last, wall: last }, startNow: last + 8 * HOUR });
  copy(h, last + 8 * HOUR, 734683);
  assert.equal((await h.state()).lockNow, last + 8 * HOUR);
  // Others send the date the copy was made on. What ended before that is over.
  const old = await start({ adultSites: { enabled: true, lockUntil: last + 4 * HOUR }, serverClock: { server: last, wall: last }, startNow: last + 8 * HOUR });
  const off = () => old.send({ type: 'saveAdultSites', enabled: false }, { url: 'moz-extension://test/options.html' });
  copy(old, last + 3 * HOUR, 5 * 3600);
  assert.equal((await off()).ok, false);
  assert.equal((await old.state()).lockNow, last + 3 * HOUR);
  copy(old, last + 2 * HOUR, 6 * 3600, 'https://other.example/');
  assert.equal((await old.state()).lockNow, last + 3 * HOUR, 'an older copy changes nothing');
  copy(old, last + 5 * HOUR, 3 * 3600, 'https://third.example/');
  assert.equal((await off()).ok, true);
  assert.equal((await old.state()).trustedNow, last + 8 * HOUR);
  // Neither ends a lock early on a clock that was set ahead.
  const ahead = await start({ adultSites: { enabled: true, lockUntil: last + 48 * HOUR }, serverClock: { server: last, wall: last }, startNow: last + 72 * HOUR });
  copy(ahead, last + HOUR, 72 * 3600);
  copy(ahead, last + HOUR, 71 * 3600, 'https://other.example/');
  assert.equal((await ahead.state()).lockNow, last + HOUR);
  assert.equal((await ahead.send({ type: 'saveAdultSites', enabled: false }, { url: 'moz-extension://test/options.html' })).ok, false);
});

test('a cooldown that ended while the browser was closed does not hold its site', async () => {
  const last = Date.UTC(2026, 11, 15, 12);
  const h = await start({ rules: [rule('x.com')], blocks: { 'x.com': { until: last + 3600000 } }, serverClock: { server: last, wall: last }, startNow: last + DAY });
  assert.equal(h.events.adultRequest({ url: 'https://x.com/', type: 'main_frame' })?.redirectUrl, undefined);
});

test('a clock moved forward before a restart does not refill the reveal allowance or the marks', async () => {
  const last = Date.UTC(2026, 11, 15, 12);
  const sender = { tab: { id: 1, url: 'https://x.com/home' } };
  const spent = { ledger: { day: '2026-12-15', usedMs: 10000, posts: { 123: 3000 }, marks: 2 } };
  const h = await start({ xProtection: { labeled: { enabled: true }, model: { enabled: true }, revealDailySec: 10, safeMarksPerDay: 2 }, xUserControls: spent, serverClock: { server: last, wall: last }, startNow: last + 3 * DAY });
  const before = await h.send({ type: 'xControlGet', postId: '456' }, sender);
  assert.equal(before.dailyMs, 0);
  assert.equal(before.safeMarksLeft, 0);
  assert.equal((await h.send({ type: 'xControlRevealStart', postId: '456' }, sender)).ok, false);
  website(h, 'https://x.com/', last + 60000);
  assert.equal((await h.send({ type: 'xControlGet', postId: '456' }, sender)).dailyMs, 0, 'still the same day');
  website(h, 'https://x.com/', last + 60000);
  h.advance(86400);
  const next = await h.send({ type: 'xControlGet', postId: '456' }, sender);
  assert.equal(next.dailyMs, 10000, 'a new day refills it');
  assert.equal(next.safeMarksLeft, 2);
});

test('a clock set back does not offer the allowances of past days', async () => {
  const real = Date.UTC(2026, 11, 15, 12);
  const sender = { tab: { id: 1, url: 'https://x.com/home' } };
  // Last used two weeks ago; the time is known from before a restart, or from websites.
  for (const answered of [false, true]) {
    const h = await start({ xProtection: { labeled: { enabled: true }, revealDailySec: 10, revealPerPostSec: 5 }, xUserControls: { ledger: { day: '2026-12-01', usedMs: 10000, posts: {}, marks: 0 } }, serverClock: { server: real, wall: real }, startNow: real });
    if (answered) website(h, 'https://x.com/', real);
    let shown = 0;
    h.jumpClock(-11 * 86400);
    for (let day = 0; day <= 11; day += 1) {
      for (const postId of ['1', '2', '3']) {
        const reveal = await h.send({ type: 'xControlRevealStart', postId }, sender);
        if (!reveal.ok) continue;
        shown += reveal.durationMs;
        h.advance(reveal.durationMs / 1000);
        await h.send({ type: 'xControlRevealEnd', token: reveal.token, postId }, sender);
      }
      h.jumpClock(86400);
    }
    assert.equal(shown, 10000, answered ? 'websites have given the time' : 'before any website has answered');
  }
});

test('a mark made while the clock is ahead does not refill the reveal allowance', async () => {
  const last = Date.UTC(2026, 11, 15, 12);
  const sender = { tab: { id: 1, url: 'https://x.com/home' } };
  const mark = (h, id) => h.send({ type: 'xControlMarkSafe', key: '123|https://pbs.twimg.com/media/' + id, url: 'https://pbs.twimg.com/media/' + id + '?format=jpg&name=small' }, sender);
  const h = await start({ xProtection: { labeled: { enabled: true }, model: { enabled: true }, revealDailySec: 10, safeMarksPerDay: 2 },
    xUserControls: { ledger: { day: '2026-12-15', usedMs: 10000, posts: {}, marks: 0 } }, serverClock: { server: last, wall: last }, startNow: last + 3 * DAY, classify: () => scored(0.6) });
  const first = await mark(h, 'a');
  assert.equal(first.ok, true);
  assert.ok(first.activeAt >= last + 4 * DAY, 'it waits a day from the time the clock shows');
  assert.equal((await h.send({ type: 'xControlRevealStart', postId: '456' }, sender)).ok, false, 'the day’s allowance stays used up');
  assert.equal((await mark(h, 'b')).ok, true);
  h.jumpClock(3 * 86400);
  assert.match((await mark(h, 'c')).error, /left today/, 'nor do more marks come with a later date');
});

test('one website with a slow clock is put right by the next one', async () => {
  const last = Date.UTC(2026, 11, 15, 12);
  const real = last + 5 * 3600000;
  const off = async h => Math.round(((await h.state()).trustedNow - real) / 60000);
  for (const slow of [10 * 60000, 4 * 3600000]) {
    const h = await start({ serverClock: { server: last, wall: last }, startNow: real });
    website(h, 'https://intranet.example/', real - slow);
    assert.ok(await off(h) < -5, 'taken at its word: that can only make locks last longer');
    website(h, 'https://news.example/', real);
    assert.equal(await off(h), 0, 'the next one agrees with the computer’s clock');
    // The same when this page has started anew in between.
    const before = await start({ serverClock: { server: last, wall: last }, startNow: real });
    website(before, 'https://intranet.example/', real - slow);
    const after = await start({ serverClock: before.saved().serverClock, startNow: real });
    website(after, 'https://news.example/', real);
    assert.equal(await off(after), 0, 'after a restart');
  }
  // With the clock moved ahead it is the other way round: two websites agree, and the clock is out.
  const ahead = await start({ ...lockedProfile(last + 7 * DAY), serverClock: { server: last, wall: last }, startNow: last + 30 * DAY });
  website(ahead, 'https://news.example/', last + 60000);
  website(ahead, 'https://mail.example/', last + 60000);
  website(ahead, 'https://rogue.example/', last + 30 * DAY);
  assert.deepEqual(await refusals(ahead), Object.keys(loosenings));
});

test('one website alone cannot move the clock back behind what is already known, or ahead', async () => {
  const last = Date.UTC(2026, 11, 15, 12);
  const until = last + 7 * DAY;
  const behind = await start({ ...lockedProfile(until), serverClock: { server: last, wall: last }, startNow: last + 3600000 });
  website(behind, 'https://rogue.example/', last - 30 * DAY);
  assert.ok((await behind.state()).trustedNow >= last, 'a date before the last known one is not taken from one website');
  const ahead = await start({ ...lockedProfile(until), serverClock: { server: last, wall: last }, startNow: last + 3600000 });
  website(ahead, 'https://rogue.example/', until + DAY);
  assert.deepEqual(await refusals(ahead), Object.keys(loosenings), 'nor one after it');
});

test('with a slow system clock, cooldowns and locks last as long as asked', async () => {
  const real = Date.UTC(2026, 11, 15, 12);
  // Ten minutes slow, and three hours: a clock set by hand in the wrong time zone.
  for (const slow of [600, 3 * 3600]) {
    const h = await start({ startNow: real - slow * 1000, rules: [rule('x.com', { closeAfterSec: 10, blockDurationSec: 900 })], xProtection: { labeled: { enabled: true }, model: { enabled: true } } });
    website(h, 'https://x.com/', real);
    website(h, 'https://api.x.com/', real);
    assert.ok(Math.abs((await h.state()).trustedNow - real) < 2000, 'the time is the websites’');
    assert.equal((await h.send({ type: 'lockXProtection', target: 'model', durationSec: 600 }, settingsSender)).ok, true);
    h.advance(11);
    await h.tick();
    const blocked = () => !!h.events.adultRequest({ url: 'https://x.com/', type: 'main_frame' })?.redirectUrl;
    assert.equal(blocked(), true, 'the site is cooling down');
    h.advance(600);
    assert.equal((await h.send({ type: 'saveXProtection', labeled: true, model: false }, settingsSender)).ok, true, 'the ten-minute lock has ended');
    assert.equal(blocked(), true);
    h.advance(301);
    assert.equal(blocked(), false, 'and the cooldown after its fifteen minutes');
  }
});

test('with a date that is days behind, cooldowns and locks last as long as asked too', async () => {
  const real = Date.UTC(2026, 11, 15, 12);
  for (const slow of [25 * 3600, 30 * 86400]) {
    const h = await start({ startNow: real - slow * 1000, rules: [rule('x.com', { closeAfterSec: 10, blockDurationSec: 900 })], xProtection: { labeled: { enabled: true }, model: { enabled: true } } });
    website(h, 'https://x.com/', real);
    website(h, 'https://api.x.com/', real);
    const lock = await h.send({ type: 'lockXProtection', target: 'model', durationSec: 600 }, settingsSender);
    assert.ok(Math.abs(lock.until - real - 600000) < 2000, 'the lock ends by the real time');
    h.advance(11);
    await h.tick();
    const blocked = () => !!h.events.adultRequest({ url: 'https://x.com/', type: 'main_frame' })?.redirectUrl;
    assert.equal(blocked(), true, 'the site is cooling down');
    h.advance(901);
    assert.equal(blocked(), false, 'the cooldown has ended');
    const open = async () => (await h.send({ type: 'saveXProtection', labeled: true, model: false }, settingsSender)).ok;
    assert.equal(await open(), false, 'two websites could share one wrong clock');
    website(h, 'https://news.example/', real + 912000);
    assert.equal(await open(), true, 'a third one settles it');
  }
});

test('a lock or cooldown made on the word of one slow website is not over when the next one answers', async () => {
  const last = Date.UTC(2026, 11, 14, 23);
  const real = last + 9 * 3600000;
  const h = await start({ startNow: real, rules: [rule('x.com', { closeAfterSec: 10, blockDurationSec: 1800 })], adultSites: { enabled: true }, serverClock: { server: last, wall: last } });
  // The first one to answer in the morning is three hours behind.
  website(h, 'https://wiki.company.example/', real - 3 * 3600000);
  const { until } = await h.send({ type: 'lockAdultSites', durationSec: 3600 }, settingsSender);
  h.advance(11);
  await h.tick();
  const cooldown = (await h.state()).blocks['x.com'].until;
  for (const url of ['https://x.com/', 'https://api.x.com/']) website(h, url, real + 11000);
  assert.ok(Math.abs(until - real - 3600000) <= 60000, 'the lock lasts the hour that was asked');
  assert.ok(Math.abs(cooldown - real - 1811000) <= 60000, 'the cooldown its half hour');
  assert.equal((await h.send({ type: 'saveAdultSites', enabled: false }, settingsSender)).ok, false);
  assert.ok(h.events.adultRequest({ url: 'https://x.com/', type: 'main_frame' })?.redirectUrl);
});

test('a slow system clock that has been set right does not make new locks too long', async () => {
  const real = Date.UTC(2026, 11, 15, 12);
  const lockForADay = async h => (await h.send({ type: 'lockAdultSites', durationSec: 86400 }, settingsSender)).until;
  // Two hours slow, then five years: a flat battery.
  for (const slow of [2 * 3600, 5 * 365 * 86400]) {
    const h = await start({ startNow: real - slow * 1000, adultSites: { enabled: true } });
    website(h, 'https://x.com/', real);
    website(h, 'https://api.x.com/', real);
    h.advance(30);
    h.jumpClock(slow);
    website(h, 'https://x.com/', real + 30000);
    website(h, 'https://api.x.com/', real + 30000);
    const later = await start({ startNow: real + 3600000, serverClock: h.saved().serverClock, adultSites: { enabled: true } });
    assert.ok(Math.abs(await lockForADay(later) - (real + 3600000 + DAY)) <= 60000, 'what was saved knows that the clock is right now');
    // Set right while the browser was closed: until a website answers nothing tells that from a clock still slow.
    const closed = await start({ startNow: real + 3600000, serverClock: { server: real, wall: real - slow * 1000 }, adultSites: { enabled: true } });
    const until = await lockForADay(closed);
    assert.ok(until >= real + 3600000 + DAY && until <= real + 3600000 + 2 * DAY, 'never more than a day too long');
  }
});

test('a lock made after a restart with the system clock moved back is not over before it began', async () => {
  const last = Date.UTC(2026, 11, 15, 12);
  for (const back of [3600000, 3 * DAY, 400 * DAY]) {
    const h = await start({ startNow: last - back, serverClock: { server: last, wall: last }, adultSites: { enabled: true } });
    const { until } = await h.send({ type: 'lockAdultSites', durationSec: 86400 }, settingsSender);
    assert.ok(until >= last + DAY, 'counted from the last time known, not from the clock');
  }
});

test('a reveal is measured by the time it was held, whatever the system clock says', async () => {
  const real = Date.UTC(2026, 11, 15, 12);
  const sender = { tab: { id: 1, url: 'https://x.com/home' } };
  for (const off of [0, -2, -3600, 2, 45, 3600]) {
    const h = await start({ startNow: real + off * 1000, xProtection: { revealDailySec: 10, revealPerPostSec: 3 } });
    website(h, 'https://x.com/', real);
    website(h, 'https://api.x.com/', real);
    const first = await h.send({ type: 'xControlRevealStart', postId: '123' }, sender);
    assert.equal(first.durationMs, 3000);
    h.advance(1);
    const after = await h.send({ type: 'xControlRevealEnd', token: first.token, postId: '123' }, sender);
    assert.deepEqual([after.postMs, after.dailyMs], [2000, 9000], `one second held, clock ${off} s off`);
    // The system clock corrected in the middle of a reveal changes nothing.
    const second = await h.send({ type: 'xControlRevealStart', postId: '123' }, sender);
    h.jumpClock(-off);
    h.advance(1);
    const end = await h.send({ type: 'xControlRevealEnd', token: second.token, postId: '123' }, sender);
    assert.deepEqual([end.postMs, end.dailyMs], [1000, 8000], `another second, clock set right meanwhile from ${off} s`);
  }
});

test('“Not sensitive” marks: borderline classifier images only, effective a day later, capped, and lock-aware', async () => {
  const verdicts = { a: scored(0.6), b: scored(0.95), c: scored(0.05), d: scored(0.6) };
  let current = 'a';
  const h = await start({ xProtection: { labeled: { enabled: true }, model: { enabled: true } }, classify: () => verdicts[current] });
  const key = id => '123|https://pbs.twimg.com/media/' + id;
  const mark = id => { current = id; return h.send({ type: 'xControlMarkSafe', key: key(id), url: 'https://pbs.twimg.com/media/' + id + '?format=jpg&name=small' }, xSender); };
  assert.match((await mark('a')).error, /off/, 'marks are off by default');
  for (const invalid of [6, -1, 1.5, '2']) {
    assert.equal((await h.send({ type: 'saveXProtection', safeMarksPerDay: invalid }, settingsSender)).ok, false, String(invalid));
  }
  assert.equal((await h.send({ type: 'saveXProtection', safeMarksPerDay: 1 }, settingsSender)).ok, true);
  assert.equal((await h.send({ type: 'xControlMarkSafe', key: key('a'), url: 'https://pbs.twimg.com/media/zzz?format=jpg' }, xSender)).ok, false, 'the image must match the key');
  assert.equal((await h.send({ type: 'xControlMarkSafe', key: key('a'), url: 'https://pbs.twimg.com/tweet_video_thumb/a.jpg' }, xSender)).ok, false, 'GIF thumbnails cannot be marked');
  assert.equal((await h.send({ type: 'xControlMarkSafe', key: key('a'), url: 'https://pbs.twimg.com/media/a?format=jpg' }, settingsSender)).ok, false, 'only from X');
  assert.match((await mark('b')).error, /too confident/);
  assert.match((await mark('c')).error, /does not hide/);
  const marked = await mark('a');
  assert.equal(marked.ok, true);
  assert.equal(marked.activeAt, 100000 + 86400000, 'a mark takes effect 24 hours later');
  let controls = await h.send({ type: 'xControlGet' }, xSender);
  assert.deepEqual(controls.safeMarks.map(entry => [entry.key, entry.active]), [[key('a'), false]]);
  assert.equal(controls.safeMarksLeft, 0);
  assert.ok(h.alarms.has('xSafeMarks'), 'an alarm wakes X tabs when the mark takes effect');
  assert.match((await mark('d')).error, /left today/, 'the daily number caps marks');
  // A device clock jump cannot bring the mark forward once a server time is known.
  h.events.headers({ url: 'https://x.com/', fromCache: false, responseHeaders: [{ name: 'Date', value: new Date(100000).toUTCString() }] });
  h.jumpClock(3 * 86400);
  controls = await h.send({ type: 'xControlGet' }, xSender);
  assert.equal(controls.safeMarks[0].active, false);
  h.advance(86401);
  await h.events.alarm({ name: 'xSafeMarks' });
  controls = await h.send({ type: 'xControlGet' }, xSender);
  assert.equal(controls.safeMarks[0].active, true, 'real elapsed time activates it');
  assert.equal(h.alarms.has('xSafeMarks'), false, 'no pending marks, no alarm');
  // Locks: the number can only go down; removing a mark always works.
  assert.equal((await h.send({ type: 'lockXReveal', durationSec: 3600 }, settingsSender)).ok, true);
  assert.equal((await h.send({ type: 'saveXProtection', safeMarksPerDay: 3 }, settingsSender)).ok, false, 'no increase under the allowance lock');
  assert.equal((await h.send({ type: 'saveXProtection', safeMarksPerDay: 0 }, settingsSender)).ok, true, 'decreasing is allowed');
  assert.equal((await h.send({ type: 'xControlUnmarkSafe', key: key('a') }, settingsSender)).ok, true);
  assert.equal((await h.send({ type: 'xControlGet' }, xSender)).safeMarks.length, 0);
  assert.equal(h.saved().xUserControls.safe[key('a')], undefined, 'removal is persisted');
});

test('“Not sensitive” marks on videos: the background re-scores the thumbnail and samples frames across the video itself', async () => {
  const borderline = scored(0.6), clean = scored(0.02), confident = scored(0.95);
  let queue = [];
  let calls = 0;
  const h = await start({ xProtection: { labeled: { enabled: true }, model: { enabled: true }, safeMarksPerDay: 3 },
    classify: () => { calls += 1; return queue.length ? queue.shift() : clean; } });
  const poster = id => 'https://pbs.twimg.com/amplify_video_thumb/' + id + '/img/p.jpg';
  const mark = (id, videoSource = 'https://video.twimg.com/amplify_video/' + id + '/vid/a.mp4') =>
    h.send({ type: 'xControlMarkSafe', key: '500|' + poster(id), url: poster(id) + '?format=jpg', videoSource }, xSender);
  assert.match((await mark('1', null)).error, /could not find this video/, 'frames cannot be checked without the video file');
  assert.match((await mark('1', 'https://evil.example/v.mp4')).error, /could not find this video/, 'only X’s video servers');
  queue = [borderline];
  calls = 0;
  const accepted = await mark('2');
  assert.equal(accepted.ok, true, 'a borderline thumbnail with clean frames can be marked');
  assert.equal(calls, 1 + 6 * 2, 'the thumbnail, then six frames each with a center crop');
  queue = [borderline, clean, clean, clean, confident];
  assert.match((await mark('3')).error, /Part of this video is too confident/, 'one confident frame refuses the mark');
  queue = [confident];
  assert.match((await mark('4')).error, /too confident/, 'a confident thumbnail refuses the mark');
  // A thumbnail its author chose has a photo's address; the page says it stands for a video.
  const chosen = 'https://pbs.twimg.com/media/Chosen';
  const markChosen = videoSource => h.send({ type: 'xControlMarkSafe', key: '500|' + chosen, url: chosen + '?format=jpg', video: true, videoSource }, xSender);
  assert.match((await markChosen(null)).error, /could not find this video/, 'its picture alone is not enough');
  queue = [borderline, clean, clean, clean, confident];
  assert.match((await markChosen('https://video.twimg.com/amplify_video/5/vid/a.mp4')).error, /Part of this video is too confident/, 'its frames are checked');
  let controls = await h.send({ type: 'xControlGet' }, xSender);
  assert.deepEqual(controls.safeMarks.map(entry => entry.key), ['500|' + poster('2').replace(/\.jpg$/, '')], 'stored keys carry no image extension');
  // The same thumbnail, marked while the page took it for a photo, then as a video.
  queue = [borderline];
  assert.equal((await h.send({ type: 'xControlMarkSafe', key: '500|' + chosen, url: chosen + '?format=jpg', video: false }, xSender)).ok, true);
  queue = [borderline];
  assert.equal((await markChosen('https://video.twimg.com/amplify_video/6/vid/a.mp4')).ok, true, 'the video can still be marked');
  controls = await h.send({ type: 'xControlGet' }, xSender);
  assert.deepEqual(controls.safeMarks.map(entry => entry.video), [true, true]);
});

test('on a phone, checking a video for a mark takes a place only once the video is there', async () => {
  let calls = 0;
  const h = await start({ phone: true, tabs: [inFront(1)], videoReads: 5, xProtection: { labeled: { enabled: true }, model: { enabled: true }, safeMarksPerDay: 3 },
    classify: () => { calls += 1; return scored(calls === 1 ? 0.6 : 0.02); } });
  const mark = async name => {
    calls = 0;
    const poster = 'https://pbs.twimg.com/amplify_video_thumb/' + name + '/img/p.jpg';
    const { ok } = await h.send({ type: 'xControlMarkSafe', key: '500|' + poster, url: poster, videoSource: 'https://video.twimg.com/amplify_video/1/vid/' + name + '.mp4' }, xSender);
    return [ok, h.sessionSaved().videoReads];
  };
  assert.deepEqual(await mark('missing'), [false, 5]);
  assert.deepEqual(await mark('there'), [true, 6]);
});

test('a see-through picture is judged on white and on black, never over the picture before it', async () => {
  const seen = [];
  const h = await start({ xProtection: { labeled: { enabled: true }, model: { enabled: true } },
    // Half-clear red, then a clear pixel.
    picture: new ImageData(new Uint8ClampedArray([255, 0, 0, 102, 0, 0, 0, 0]), 2),
    classify: pixels => { seen.push([...pixels.data]); return scored(pixels.data[4] === 0 ? 0.9 : 0.1); } });
  for (const name of ['FIRST', 'SECOND']) {
    const result = await h.send({ type: 'classifyXMedia', kind: 'url', mediaKey: '1|img|' + name, url: 'https://pbs.twimg.com/media/' + name + '?format=png' }, xSender);
    assert.deepEqual(seen.splice(0), [[255, 153, 153, 255, 255, 255, 255, 255], [102, 0, 0, 255, 0, 0, 0, 255]], name);
    assert.deepEqual([result.verdict, result.adultScore], ['protect', 0.9], 'the higher score counts');
  }
});

test('a video is judged by frames read from its file, once, and by three more when one looks suspicious', async () => {
  let queue = [];
  let calls = 0;
  const wanted = [];
  let open = 0;
  const h = await start({ xProtection: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' } },
    classify: () => { calls += 1; return queue.shift() || scored(0.01); },
    openVideo: async () => ({ duration: 20, frames: async times => { wanted.push(Array.from(times, time => Math.round(time * 10) / 10)); return times.map(time => { open += 1; return { time, frame: { displayWidth: 640, displayHeight: 360, close() { open -= 1; } } }; }); } }) });
  const check = (id, thumbnail) => h.send({ type: 'classifyXVideo', url: 'https://video.twimg.com/amplify_video/' + id + '/vid/a.mp4?tag=14', thumbnail }, xSender);
  const clean = await check(1, 0.01);
  assert.deepEqual([clean.verdict, clean.reason, clean.samplesChecked, calls], ['safe', 'visual', 3, 3]);
  assert.deepEqual(wanted, [[3, 10, 17]]);
  assert.deepEqual([...clean.frames].map(frame => [frame.t, frame.crop]), [[3, null], [10, null], [17, null]]);
  assert.equal((await check(1, 0.01)).verdict, 'safe');
  assert.equal(calls, 3, 'the same video is not checked twice');
  wanted.length = 0;
  queue = [scored(0.01), scored(0.2)];
  const curious = await check(2, 0.01);
  assert.deepEqual([curious.verdict, curious.samplesChecked], ['safe', 6]);
  assert.deepEqual(wanted, [[3, 10, 17], [6, 13, 19]]);
  assert.equal(curious.frames.find(frame => frame.t === 10).crop, 0.01, 'a suspicious frame has its center checked');
  queue = [scored(0.6), scored(0.55)];
  const flagged = await check(3, 0.01);
  assert.deepEqual([flagged.verdict, flagged.samplesChecked], ['protect', 3], 'two frames that agree settle it');
  assert.equal((await check(1, 0.9)).verdict, 'protect', 'the thumbnail counts as a look, for a remembered video too');
  wanted.length = 0;
  const worse = [await check(1, 0.3), await check(1, 0.3)];
  assert.deepEqual(worse.map(look => [look.verdict, look.samplesChecked]), [['safe', 6], ['safe', 6]]);
  assert.deepEqual(wanted, [[3, 10, 17], [6, 13, 19]], 'three remembered frames do not do for a thumbnail that looks worse; six do');
  const together = await Promise.all([check(4, 0.01), check(4, 0.3)]);
  assert.deepEqual(together.map(look => look.samplesChecked), [3, 6], 'nor do the three of a check that was under way');
  assert.equal(open, 0, 'every frame is closed');
});

test('a video check that hangs is answered in the end, and the next one starts afresh', async () => {
  let opened = 0;
  const h = await start({ xProtection: { labeled: { enabled: true }, model: { enabled: true } }, classify: () => scored(0.01),
    openVideo: () => { opened += 1; return new Promise(() => {}); } });
  const check = () => h.send({ type: 'classifyXVideo', url: 'https://video.twimg.com/amplify_video/1/vid/a.mp4' }, xSender);
  for (const attempt of [1, 2]) {
    const pending = check();
    await new Promise(setImmediate);
    assert.equal(opened, attempt);
    h.advance(20);
    await h.tick();
    const answer = await pending;
    assert.deepEqual([answer.reason, answer.probeError], ['probe-unavailable', 'timed out']);
  }
});

test('parts of a video file: partial requests only, a stalled one is tried again, and refusals are told apart', async () => {
  const asked = [];
  let answers = [];
  const part = { ok: true, status: 206, arrayBuffer: async () => new ArrayBuffer(10) };
  const whole = { ok: true, status: 200, body: { cancel: async () => {} } };
  const h = await start({ xProtection: { labeled: { enabled: true }, model: { enabled: true } }, classify: () => scored(0.01),
    openVideo: async read => { await read(0, 65536); return { duration: 20, frames: async times => times.map(time => ({ time, frame: { displayWidth: 64, displayHeight: 64, close() {} } })) }; },
    fetchMedia: async (url, init) => { asked.push([url, init.headers.Range, init.credentials]); const answer = answers.shift() || part; if (answer instanceof Error) throw answer; return { url, ...answer }; } });
  const source = id => 'https://video.twimg.com/amplify_video/' + id + '/vid/a.mp4';
  const check = (url, sender = xSender) => h.send({ type: 'classifyXVideo', url }, sender);
  assert.equal((await check(source(1))).reason, 'visual');
  assert.deepEqual(asked, [[source(1), 'bytes=0-65535', 'omit']]);
  answers = [new Error('The operation timed out.')];
  assert.equal((await check(source(2))).reason, 'visual', 'one stalled request is tried again');
  answers = [new Error('The operation timed out.'), new Error('The operation timed out.')];
  const slow = await check(source(3));
  assert.deepEqual([slow.reason, slow.verdict], ['probe-unavailable', 'safe']);
  assert.match(slow.probeError, /timed out/);
  answers = [new DOMException('The operation was aborted.', 'AbortError'), new DOMException('The operation was aborted.', 'AbortError')];
  assert.match((await check(source(3))).probeError, /timed out/, 'the page reads this to know that another try may help');
  assert.equal((await check(source(3))).reason, 'visual', 'a check that could not finish is not remembered');
  answers = [whole];
  assert.equal((await check(source(4))).reason, 'unsupported', 'a server that sends the whole file is left to the page');
  asked.length = 0;
  answers = [{ ok: false, status: 403, body: whole.body }];
  assert.equal((await check(source(5))).reason, 'unsupported', 'so is a refusal: X’s own player may still get the file');
  assert.equal(asked.length, 1, 'a refusal is not repeated');
  asked.length = 0;
  for (const url of ['https://evil.example/a.mp4', 'http://video.twimg.com/a.mp4', 'nonsense']) assert.equal((await check(url)).reason, 'unsupported', url);
  assert.equal((await check(source(6), { url: 'https://example.com/', tab: { id: 1, url: 'https://example.com/' } })).reason, 'probe-unavailable');
  assert.equal(asked.length, 0, 'nothing is fetched for them');
});

test('right-click hide items hide when the page reports nothing left to hide, and come back after the menu closes', async () => {
  const h = await start({ tabReply: message => message.type === 'xContextMenuState' ? { media: false, text: true } : {} });
  await h.events.menuShown({ menuIds: ['tabcloser-hide-text', 'tabcloser-hide-media'], frameId: 0, targetElementId: 12 }, { id: 1 });
  assert.deepEqual(h.menuUpdates, [{ id: 'tabcloser-hide-text', visible: true }, { id: 'tabcloser-hide-media', visible: false }]);
  h.events.menuClicked({ menuItemId: 'tabcloser-hide-text', frameId: 0, targetElementId: 12 }, { id: 1 });
  assert.deepEqual(h.tabMessages.map(({ message }) => [message.type, message.targetElementId]),
    [['xContextMenuState', 12], ['xManualHideSelection', 12]], 'the page hears which element was clicked');
  assert.equal(h.menuRefreshes(), 1, 'the open menu is redrawn');
  h.menuUpdates.length = 0;
  await h.events.menuHidden();
  assert.deepEqual(h.menuUpdates, [{ id: 'tabcloser-hide-text', visible: true }, { id: 'tabcloser-hide-media', visible: true }]);
  const silent = await start({ tabReply: () => { throw new Error('no content script'); } });
  await silent.events.menuShown({ menuIds: ['tabcloser-hide-media'], frameId: 0 }, { id: 1 });
  assert.deepEqual(silent.menuUpdates, [], 'without an answer the items stay as they are');
});

test('X 2026: GraphQL on api.x.com is read; preflights and other sites’ tabless requests are not', async () => {
  const tweet = { __typename: 'Tweet', rest_id: '55', legacy: { possibly_sensitive: true },
    media_entities2: [{ media_url_https: 'https://pbs.twimg.com/media/S55.jpg' }] };
  const payload = new TextEncoder().encode(JSON.stringify({ data: { post: tweet } }));
  const h = await start({ xProtection: { labeled: { enabled: true } } });
  h.events.request({ tabId: 3, requestId: 'p', method: 'OPTIONS', url: 'https://api.x.com/graphql/abc/HomeTimeline' });
  assert.equal(h.filters.length, 0, 'CORS preflights carry no data');
  h.events.request({ tabId: -1, requestId: 'w', method: 'GET', url: 'https://api.x.com/graphql/abc/HomeTimeline', documentUrl: 'https://example.com/' });
  assert.equal(h.filters.length, 0, 'a tabless request from another site is ignored');
  h.events.request({ tabId: -1, requestId: 'x', method: 'GET', url: 'https://api.x.com/graphql/abc/HomeTimeline', documentUrl: 'https://x.com/home' });
  assert.equal(h.filters.length, 1, 'a tabless request from an X page is read');
  h.events.request({ tabId: 3, requestId: 'r', method: 'GET', url: 'https://api.x.com/graphql/abc/HomeTimeline?variables=%7B%7D' });
  assert.equal(h.filters.length, 2);
  const filter = h.filters[1];
  filter.ondata({ data: payload.buffer });
  await filter.onstop();
  const delivered = h.tabMessages.find(entry => entry.message.type === 'xSensitiveMediaMetadata');
  assert.equal(delivered.tabId, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(delivered.message.metadata.tweetIds)), ['55']);
  assert.deepEqual(JSON.parse(JSON.stringify(delivered.message.metadata.urls)), ['https://pbs.twimg.com/media/S55']);
});

test('X 2026: server-rendered page data is answered in the reply, even before Firefox names the tab', async () => {
  const tweet = { __typename: 'Tweet', rest_id: '66', legacy: { possibly_sensitive: true },
    media_entities2: [{ media_url_https: 'https://pbs.twimg.com/media/S66.jpg' }] };
  const script = '($R=>$R[1]={value:' + JSON.stringify(JSON.stringify({ data: { post: tweet } })) + '})($R["tsr"]);';
  const h = await start({ xProtection: { labeled: { enabled: true } } });
  const reply = await h.send({ type: 'xPagePayloads', scripts: [script] }, { url: 'https://x.com/someone/status/66' });
  assert.equal(reply.ok, true);
  assert.equal(reply.tweets, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(reply.metadata.tweetIds)), ['66']);
  assert.equal(h.tabMessages.some(entry => entry.message.type === 'xSensitiveMediaMetadata'), false, 'nothing is sent to a tab');
  assert.equal((await h.send({ type: 'xPagePayloads', scripts: [script] }, { url: 'https://example.com/' })).ok, false, 'only X pages');
  const off = await start();
  assert.equal((await off.send({ type: 'xPagePayloads', scripts: [script] }, { url: 'https://x.com/home' })).metadata, null,
    'nothing is read while X protection is off');
});

test('URL score caching avoids duplicate inference across DOM fingerprints and sensitivity changes, while fresh marks still re-score', async () => {
  let calls = 0;
  const h = await start({
    xProtection: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' }, safeMarksPerDay: 2 },
    classify: () => {
      calls += 1;
      return scored(0.4);
    },
  });
  const url = 'https://pbs.twimg.com/media/SHARED123?format=jpg&name=large';
  const first = await h.send({ type: 'classifyXMedia', kind: 'url', mediaKey: '100|images=1,videos=0|image|https://pbs.twimg.com/media/SHARED123', url }, xSender);
  assert.equal(first.verdict, 'safe');
  assert.equal(calls, 1);
  // Different DOM fingerprint & image/poster prefix for the same normalized URL reuses raw scores:
  const second = await h.send({ type: 'classifyXMedia', kind: 'url', mediaKey: '200|images=1,videos=1|poster|https://pbs.twimg.com/media/SHARED123', url: 'https://pbs.twimg.com/media/SHARED123.jpg?name=900x900' }, xSender);
  assert.equal(second.verdict, 'safe');
  assert.equal(calls, 1, 'same normalized URL must reuse cached model scores');
  // Switching to strict re-evaluates thresholds from cached raw scores without re-running inference:
  assert.equal((await h.send({ type: 'saveXProtection', sensitivity: 'strict' }, settingsSender)).ok, true);
  const strictRes = await h.send({ type: 'classifyXMedia', kind: 'url', mediaKey: '300|images=1,videos=0|image|https://pbs.twimg.com/media/SHARED123', url }, xSender);
  assert.equal(strictRes.verdict, 'protect', 'borderline scores protect under strict preset');
  assert.equal(calls, 1, 'preset switch re-decides from cached raw scores');
  // Mark verification bypasses the score cache and runs a fresh check:
  await h.send({ type: 'classifyXMedia', kind: 'url', mediaKey: 'mark|100|https://pbs.twimg.com/media/SHARED123', url }, xSender);
  assert.equal(calls, 2, 'mark verification must always re-score freshly');
});

test('SafeSearch rejects duplicate query parameters and case/trailing-slash bypasses, and onBeforeRequest stays synchronous when idle', async () => {
  const h = await start();
  // When adult blocking is off and state is loaded, onBeforeRequest returns synchronously (not a Promise):
  const idleResult = h.events.adultRequest({ type: 'main_frame', url: 'https://example.org/' });
  assert.equal(typeof idleResult?.then, 'undefined', 'disabled adult blocking should return synchronously without Promise allocation');
  assert.equal((await h.send({ type: 'saveAdultSites', enabled: true, safeSearch: true }, settingsSender)).ok, true);
  assert.equal((await h.events.adultRequest({ type: 'main_frame', url: 'https://www.google.com/search?q=test&safe=active&safe=off' })).redirectUrl, 'https://www.google.com/search?q=test&safe=active');
  assert.equal((await h.events.adultRequest({ type: 'main_frame', url: 'https://www.bing.com/IMAGES/Search/?q=test' })).redirectUrl, 'https://www.bing.com/IMAGES/Search/?q=test&adlt=strict');
  assert.equal((await h.events.adultRequest({ type: 'main_frame', url: 'https://images.google.com/search/?q=test' })).redirectUrl, 'https://images.google.com/search/?q=test&safe=active');
  assert.equal((await h.events.adultRequest({ type: 'main_frame', url: 'https://search.brave.com/images/?q=test&safesearch=strict&safesearch=off' })).redirectUrl, 'https://search.brave.com/images/?q=test&safesearch=strict');
});

test('gated aspect-preserving center crop catches suspicious non-square stills without slowing clean images', async () => {
  const queue = [
    scored(0.02), // a clean tall image: no second pass
    scored(0.3), scored(0.74), // a suspicious one: its centre is checked, and flagged
  ];
  let calls = 0;
  const h = await start({
    xProtection: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' } },
    bitmapSize: { width: 360, height: 720 },
    classify: () => { calls += 1; return queue.shift(); },
  });
  const clean = await h.send({ type: 'classifyXMedia', kind: 'url', mediaKey: '1|img|clean', url: 'https://pbs.twimg.com/media/TALL_CLEAN?format=jpg&name=large' }, xSender);
  assert.equal(clean.verdict, 'safe');
  assert.equal(calls, 1, 'clean non-square stills must not trigger a second pass');
  const caught = await h.send({ type: 'classifyXMedia', kind: 'url', mediaKey: '2|img|suspicious', url: 'https://pbs.twimg.com/media/TALL_SUSP?format=jpg&name=large' }, xSender);
  assert.equal(caught.verdict, 'protect', 'gated center crop must promote suspicious non-square stills to protect');
  assert.equal(caught.adultScore, 0.74);
  assert.equal(calls, 3, 'suspicious non-square still ran full + center crop');
  // Remembered scores follow the sensitivity: Lenient goes by the whole picture.
  const again = async (sensitivity, key) => {
    await h.send({ type: 'saveXProtection', sensitivity }, settingsSender);
    return h.send({ type: 'classifyXMedia', kind: 'url', mediaKey: key, url: 'https://pbs.twimg.com/media/TALL_SUSP?format=jpg&name=small' }, xSender);
  };
  assert.deepEqual([(await again('lenient', '3')).adultScore, (await again('strict', '4')).adultScore, (await again('balanced', '5')).adultScore], [0.3, 0.3, 0.74]);
  assert.equal(calls, 3, 'without looking again');
});

test('a check shared by two places answers each at the sensitivity it asked for', async () => {
  const waiting = [];
  const h = await start({ xProtection: { labeled: { enabled: true }, model: { enabled: true, sensitivity: 'balanced' } }, bitmapSize: { width: 360, height: 720 },
    classify: () => new Promise(resolve => { waiting.push(resolve); }) });
  const check = key => h.send({ type: 'classifyXMedia', kind: 'url', mediaKey: key, url: 'https://pbs.twimg.com/media/SHARED_TALL?format=jpg' }, xSender);
  const turn = () => new Promise(setImmediate);
  const balanced = check('1');
  await turn();
  await h.send({ type: 'saveXProtection', sensitivity: 'lenient' }, settingsSender);
  const lenient = check('2');
  for (const score of [0.3, 0.9]) {
    await turn();
    waiting.shift()(scored(score));
  }
  assert.deepEqual([(await balanced).verdict, (await balanced).adultScore], ['protect', 0.9]);
  assert.deepEqual([(await lenient).verdict, (await lenient).adultScore], ['safe', 0.3]);
  assert.equal(waiting.length, 0, 'one look at the whole, one at its center');
});

test('security hardening: site cooldowns block synchronously in webRequest, reader/view-source unwrap, and content scripts cannot mutate settings', async () => {
  const h = await start({
    rules: [
      rule('x.com', { id: 'disabled-dup', enabled: false, lockUnblock: false }),
      rule('x.com', { id: 'locked-x', enabled: true, lockUnblock: true, disableLockedUntil: 900000 }),
    ],
    blocks: { 'x.com': { until: 900000 } },
    url: 'https://example.org/',
  });
  // Site-timer cooldown enforced synchronously inside webRequest even with adult blocking off:
  const mainBlocked = h.events.adultRequest({ type: 'main_frame', url: 'https://x.com/home' });
  assert.equal(typeof mainBlocked?.then, 'undefined', 'cooldown redirect must be synchronous');
  assert.match(mainBlocked.redirectUrl, /blocked\.html\?domain=x\.com&until=900000/);
  const subBlocked = h.events.adultRequest({ type: 'sub_frame', url: 'https://sub.x.com/embed' });
  assert.equal(subBlocked.cancel, true, 'subframes on cooled-down domains must cancel');
  // Legacy duplicate disabled rule cannot bypass locked early-unblock:
  assert.equal((await h.send({ type: 'unblock', domain: 'x.com' }, settingsSender)).ok, false, 'locked duplicate must still block early unblock');
  // view-source: and about:reader?url= unwrap to the underlying host on navigation:
  await h.events.navigate({ frameId: 0, tabId: 1, url: 'view-source:https://x.com/home' });
  await h.state();
  assert.match(h.updates.at(-1)?.url || '', /blocked\.html\?domain=x\.com/);
  for (const reader of ['about:reader', 'moz-extension://5f0c-reader/readerview.html']) {
    h.updates.length = 0;
    await h.events.navigate({ frameId: 0, tabId: 1, url: reader + '?url=' + encodeURIComponent('https://x.com/post') });
    await h.state();
    assert.match(h.updates.at(-1)?.url || '', /blocked\.html\?domain=x\.com/, reader);
  }
  // Content script senders are rejected across all settings mutations:
  const evilSender = { tab: { id: 1, url: 'https://x.com/home' }, url: 'https://x.com/home' };
  for (const msg of [
    { type: 'saveRules', rules: [] },
    { type: 'lockRule', id: 'locked-x', durationSec: 3600 },
    { type: 'saveXProtection', labeled: false },
    { type: 'lockXReveal', durationSec: 3600 },
    { type: 'lockXProtection', target: 'labeled', durationSec: 3600 },
    { type: 'unblock', domain: 'x.com' },
    { type: 'resetAccum', domain: 'x.com' },
  ]) {
    assert.equal((await h.send(msg, evilSender)).ok, false, 'content script must not be allowed to send ' + msg.type);
  }
  // getState supports includeControls: false and exposes trustedNow:
  const slim = await h.send({ type: 'getState', includeControls: false });
  assert.equal(slim.xUserControls, undefined);
  assert.equal(Number.isFinite(slim.trustedNow), true);
});

test('trusted time resists backward clock shifts, poisoned Date headers, and recovers focus across session storage', async () => {
  const real2026 = Date.UTC(2026, 6, 1, 12, 0, 0);
  const h = await start({
    startNow: real2026,
    rules: [rule('x.com', { closeAfterSec: 20, blockDurationSec: 600 })],
    xProtection: { labeled: { enabled: true }, model: { enabled: true } },
    url: 'https://x.com/home',
  });
  // Backup autoclose alarm is scheduled even when remainingSec < 30:
  assert.ok(h.alarms.has('autoclose'), 'backup autoclose alarm must exist even for <30s timers');
  // Session focus mirrored:
  assert.equal(h.sessionSaved().focus?.domain, 'x.com');
  // Legitimate server time establishes trusted clock:
  h.events.headers({ url: 'https://x.com/', fromCache: false, responseHeaders: [{ name: 'Date', value: new Date(real2026).toUTCString() }] });
  // Poisoned 1970 header is ignored:
  h.advance(70);
  h.events.headers({ url: 'https://poison.example/', fromCache: false, responseHeaders: [{ name: 'Date', value: 'Thu, 01 Jan 1970 00:00:00 GMT' }] });
  assert.ok((await h.state()).trustedNow >= real2026, '1970 Date header must be rejected');
  // Single rogue far-future Date header is ignored without corroboration from a second host:
  h.advance(70);
  h.events.headers({ url: 'https://rogue.example/', fromCache: false, responseHeaders: [{ name: 'Date', value: new Date(real2026 + 30 * 86400000).toUTCString() }] });
  assert.equal((await h.send({ type: 'lockXProtection', target: 'model', durationSec: 300 }, settingsSender)).ok, true);
  // Moving OS clock backward does NOT zero focus elapsed time or create an already-expired lock:
  const beforeBackJump = (await h.state()).trustedNow;
  h.jumpClock(-3600);
  h.advance(10);
  const lockAfterBackJump = await h.send({ type: 'lockXReveal', durationSec: 300 }, settingsSender);
  assert.equal(lockAfterBackJump.ok, true);
  assert.ok(lockAfterBackJump.until >= beforeBackJump + 300000, 'new lock must anchor to network time when OS clock shifts backward');
  // Session focus recovery across restart adds elapsed focus time cleanly:
  const restarted = await start({
    startNow: real2026 + 15000,
    rules: [rule('x.com', { closeAfterSec: 180 })],
    sessionFocus: { tabId: 1, domain: 'x.com', enteredAt: real2026 },
    url: 'https://x.com/home',
  });
  assert.equal((await restarted.state()).accumSec['x.com'], 15, 'restored session focus must credit elapsed seconds');
});

test('a picture is downloaded for its check from X’s servers only, also after a redirect', async () => {
  const fetched = [];
  let answer = url => url;
  const picture = url => ({ ok: true, url, headers: new Map([['content-type', 'image/jpeg']]), blob: async () => ({ size: 10 }) });
  const h = await start({ xProtection: { model: { enabled: true } }, classify: () => scored(0.01), fetchMedia: async url => { fetched.push(url); return picture(answer(url)); } });
  const check = url => h.send({ type: 'classifyXMedia', kind: 'url', mediaKey: 'key|' + url, url }, xSender);
  const live = 'https://prod-fastly-p.video.pscp.tv/Transcoding/v1/live_thumbnail/key/latest.jpg?token=1';
  assert.equal((await check(live)).verdict, 'safe');
  assert.deepEqual(fetched, [live], 'with its whole address');
  fetched.length = 0;
  assert.deepEqual((({ verdict, reason }) => [verdict, reason])(await check('https://evil.example/a.jpg')), ['protect', 'error']);
  assert.deepEqual(fetched, [], 'nothing is loaded from elsewhere');
  answer = () => 'https://evil.example/a.jpg';
  assert.equal((await check('https://pbs.twimg.com/media/moved?format=jpg&name=small')).reason, 'error', 'nor taken from there');
});

test('a picture checked for a private window stays out of Firefox’s cache', async () => {
  const asked = [];
  // The smaller version is refused, so that the picture is asked for twice.
  const h = await start({ xProtection: { model: { enabled: true } }, classify: () => scored(0.01), fetchMedia: async (url, { cache }) => {
    asked.push(cache);
    return { ok: !url.includes('360x360'), url, headers: new Map([['content-type', 'image/jpeg']]), blob: async () => ({ size: 10 }) };
  } });
  const check = async (name, incognito) => {
    const url = `https://pbs.twimg.com/media/${name}?format=jpg&name=small`;
    const result = await h.send({ type: 'classifyXMedia', kind: 'url', mediaKey: 'key|' + url, url }, { ...xSender, tab: { ...xSender.tab, incognito } });
    assert.equal(result.verdict, 'safe');
    return asked.splice(0);
  };
  assert.deepEqual(await check('seen-in-private', true), ['no-store', 'no-store']);
  assert.deepEqual(await check('seen-normally', false), ['force-cache', 'reload']);
});

test('waking up prepares the classifier only for an X page in view', async () => {
  const model = { model: { enabled: true, sensitivity: 'balanced' } };
  const visibleXTab = { id: 1, url: 'https://x.com/home', active: true };
  assert.equal((await start({ xProtection: model, visibleXTab })).warmUps(), 1);
  assert.equal((await start({ xProtection: model })).warmUps(), 0, 'the first picture starts it otherwise');
  assert.equal((await start({ visibleXTab })).warmUps(), 0, 'never while the classifier is off');
});

const inFront = (id, url = 'https://x.com/home') => ({ id, url, active: true, shown: true });
const behind = (id, url) => ({ id, url, active: false, shown: false });
// A page that another app opened, like a link tapped in a chat.
const insideApp = (id, url) => ({ id, url, active: false, shown: true, inApp: true });
const used = async h => (await h.state()).accumSec['x.com'] ?? 0;

test('on a phone, a site’s time counts only while its page is on the screen', async () => {
  const h = await start({ phone: true, tabs: [inFront(1), behind(2, 'https://mobile.x.com/explore')] });
  h.advance(10);
  // The home screen, the list of tabs or another app: the tab stays the active one.
  await h.show(1, false);
  h.advance(300);
  assert.equal(await used(h), 10);
  assert.equal((await h.state()).focus.domain, null);
  assert.equal(h.alarms.has('commit') || h.alarms.has('autoclose'), false, 'and nothing keeps running');
  await h.show(1, true);
  h.advance(5);
  assert.equal(await used(h), 15);
  // Should a page not tell that it left the screen, the next look finds out.
  await h.show(1, false, null);
  await h.use(30);
  const last = await used(h);
  assert.ok(last <= 45, String(last));
  await h.use(60);
  assert.equal(await used(h), last);
});

test('a page is heard where another add-on, to keep videos playing, hides that it left the screen', async () => {
  const h = await start({ phone: true, tabs: [{ ...inFront(1), muted: true }] });
  h.advance(10);
  await h.show(1, false);
  h.advance(300);
  await h.show(1, true);
  h.advance(5);
  assert.equal(await used(h), 15);
});

test('a page that cannot be asked, like Reader View, costs little more than its time when Firefox is left', async () => {
  const h = await start({ phone: true, tabs: [inFront(1, 'about:reader?url=' + encodeURIComponent('https://x.com/i/article/1'))] });
  await h.use(30);
  h.advance(300);
  assert.equal(await used(h), 70);
});

test('a page that another app opened counts too, but not one that was never shown', async () => {
  const h = await start({ phone: true, tabs: [{ ...inFront(1, 'https://example.org/'), shown: false }, insideApp(2, 'https://x.com/nasa')] });
  h.advance(10);
  assert.equal(await used(h), 10);
  const waiting = await start({ phone: true, tabs: [inFront(1, 'https://example.org/'), { ...insideApp(2, 'https://x.com/nasa'), width: 0 }] });
  waiting.advance(10);
  assert.equal(await used(waiting), 0);
});

test('when the time is up on a phone, the page in front shows the block page, and only the others close', async () => {
  const tabs = [inFront(1), behind(2, 'https://mobile.x.com/explore'), behind(3, 'https://example.org/'), { ...insideApp(4, 'https://x.com/nasa'), shown: false }];
  const h = await start({ phone: true, rules: [rule('x.com', { closeAfterSec: 60 })], tabs });
  await h.use(60);
  assert.deepEqual(h.removed, [2, 4]);
  const { until } = (await h.state()).blocks['x.com'];
  const page = 'moz-extension://test/blocked.html?domain=x.com&until=' + until;
  assert.deepEqual(h.updates, [{ id: 1, url: page }, { id: 4, url: page }], 'a page inside another app cannot be closed');
  assert.deepEqual(tabs.map(tab => tab.id), [1, 3, 4]);
  // Opened by another app and in front; here the site is not blocked afterwards.
  const inApp = [{ ...inFront(1, 'https://example.org/'), shown: false }, insideApp(2, 'https://x.com/nasa')];
  const limit = await start({ phone: true, rules: [rule('x.com', { closeAfterSec: 60, blockAfterClose: false })], tabs: inApp });
  await limit.use(60);
  assert.deepEqual([limit.removed, limit.updates], [[], [{ id: 2, url: 'moz-extension://test/blocked.html?domain=x.com&until=0' }]]);
});

test('“Close this tab” leaves Firefox for Android a tab to show, and answers the block page only', async () => {
  const blockPage = { url: 'moz-extension://test/blocked.html?domain=x.com&until=1' };
  const close = async (options, sender = {}) => {
    const h = await start(options);
    const closing = h.send({ type: 'closeBlockedTab' }, { ...blockPage, ...sender, tab: options.tabs[0] });
    await new Promise(setImmediate);
    h.advance(2);
    await h.tick();
    await closing;
    return [h.removed, h.created.length];
  };
  const only = () => [{ ...inFront(1, blockPage.url) }];
  assert.deepEqual(await close({ phone: true, tabs: only() }), [[1], 1]);
  assert.deepEqual(await close({ phone: true, tabs: [{ ...only()[0], active: false }] }), [[1], 1], 'not called active after Android had ended its page');
  assert.deepEqual(await close({ phone: true, tabs: [...only(), { ...behind(2, 'https://example.org/'), active: true }] }), [[1], 0]);
  assert.deepEqual(await close({ phone: true, tabs: [insideApp(1, blockPage.url)] }), [[1], 0], 'a page inside another app stays');
  assert.deepEqual(await close({ tabs: only() }), [[1], 0], 'a computer closes the window instead');
  assert.deepEqual(await close({ phone: true, tabs: only() }, { url: 'https://x.com/home' }), [[], 0]);
});

test('a reveal starts in Firefox for Android, which has no windows to ask', async () => {
  const h = await start({ phone: true, tabs: [insideApp(1, 'https://x.com/home')], xProtection: { revealDailySec: 5 } });
  assert.equal((await h.send({ type: 'xControlRevealStart', postId: '123' }, { tab: { id: 1, url: 'https://x.com/home' } })).ok, true);
});

test('a phone reads the frames of a few videos only, and keeps half of them for the suspicious ones', async () => {
  const { UnsupportedVideo } = require('../x-video-frames.js');
  const options = { xProtection: { labeled: { enabled: true }, model: { enabled: true } }, openVideo: async () => { throw new UnsupportedVideo('no decoder'); } };
  let id = 0;
  const ask = async (h, thumbnail) => {
    const answer = await h.send({ type: 'classifyXVideo', url: 'https://video.twimg.com/amplify_video/' + (id += 1) + '/vid/a.mp4', thumbnail }, xSender);
    assert.equal(answer.reason, 'unsupported');
    return answer.webgl;
  };
  const take = (h, thumbnail) => h.send({ type: 'takeVideoPlace', thumbnail }, xSender);
  const allowed = async (h, thumbnail, count) => {
    let read = 0;
    for (let turn = 0; turn < count; turn += 1) if (await ask(h, thumbnail) && await take(h, thumbnail)) read += 1;
    return read;
  };
  const h = await start({ ...options, phone: true, tabs: [inFront(1)] });
  // Videos that never load, as without a connection, use up nothing.
  for (let turn = 0; turn < 50; turn += 1) assert.equal(await ask(h, undefined), true);
  assert.equal(await allowed(h, 0.01, 25), 20);
  assert.equal(await allowed(h, 0.4, 10), 10);
  assert.equal(await allowed(h, undefined, 9), 9, 'a missing thumbnail counts as suspicious');
  assert.deepEqual([await ask(h, 0.9), await ask(h, 0.9), await take(h, 0.9), await take(h, 0.9)], [true, true, true, false], 'two pages want the last one');
  assert.equal(await allowed(h, 0.9, 1), 0);
  // Firefox stops this page when it is idle, and gives nothing back for that.
  const again = await start({ ...options, phone: true, tabs: [inFront(1)], videoReads: h.sessionSaved().videoReads });
  assert.equal(await allowed(again, 0.9, 1), 0);
  assert.equal(await allowed(await start(options), 0.01, 60), 60, 'a computer has no such limit');
});

test('what a page saw in a video counts until Firefox restarts, also with no read left for it', async () => {
  const { UnsupportedVideo } = require('../x-video-frames.js');
  const options = { phone: true, tabs: [inFront(1)], openVideo: async () => { throw new UnsupportedVideo('no decoder'); } };
  const at = sensitivity => ({ xProtection: { labeled: { enabled: true }, model: { enabled: true, sensitivity } } });
  const video = id => 'https://video.twimg.com/amplify_video/' + id + '/vid/a.mp4';
  const ask = async (h, id, thumbnail) => {
    const { verdict, reason, samplesChecked } = await h.send({ type: 'classifyXVideo', url: video(id) + '?tag=14', thumbnail }, xSender);
    return [verdict, reason, samplesChecked];
  };
  const looks = (...scores) => ({ frames: scores.map((full, index) => ({ t: index, full, crop: null })), samplesChecked: scores.length });
  const first = await start({ ...options, ...at('balanced') });
  await Promise.all(Object.entries({ adult: looks(0.02, 0.95), harmless: looks(0.01, 0.01, 0.06, 0.01, 0.01, 0.01), partly: looks(0.01, 0.01, 0.01) })
    .map(([id, seen]) => first.send({ type: 'keepVideoLooks', url: video(id) + '?tag=12', ...seen }, xSender)));
  assert.deepEqual(await ask(first, 'adult', 0.01), ['protect', 'visual', 2], 'no second read');
  assert.deepEqual(await ask(first, 'partly', 0.3), ['safe', 'unsupported', 0], 'a thumbnail this suspicious wants more looks than that');
  // The page is loaded again, Firefox has stopped the background page meanwhile, and the setting is another one.
  for (const sensitivity of ['balanced', 'strict']) {
    const later = await start({ ...options, ...at(sensitivity), videoReads: 40, videoLooks: first.sessionSaved().videoLooks });
    assert.deepEqual(await ask(later, 'adult', 0.01), ['protect', 'visual', 2], sensitivity);
    assert.deepEqual(await ask(later, 'harmless', 0.2), ['safe', 'visual', 6], sensitivity + ': a flagged thumbnail stays cleared');
    assert.deepEqual(await ask(later, 'partly', 0.2), ['safe', 'visual', 3], sensitivity + ': with no read left, the looks there are');
    assert.deepEqual(await ask(later, 'new', 0.01), ['safe', 'unsupported', 0], sensitivity);
  }
  // Lenient never looks at the centers of wide pictures.
  const lenient = await start({ ...options, ...at('lenient') });
  await Promise.all(Object.entries({ adult: looks(0.9, 0.9), wide: looks(0.2, 0.2, 0.2, 0.2, 0.2, 0.2) })
    .map(([id, seen]) => lenient.send({ type: 'keepVideoLooks', url: video(id), ...seen, centers: false }, xSender)));
  for (const [sensitivity, wide] of [['lenient', ['safe', 'visual', 6]], ['balanced', ['safe', 'unsupported', 0]], ['strict', ['safe', 'unsupported', 0]]]) {
    const later = await start({ ...options, ...at(sensitivity), videoLooks: lenient.sessionSaved().videoLooks });
    assert.deepEqual([await ask(later, 'wide', 0.01), await ask(later, 'adult', 0.01)], [wide, ['protect', 'visual', 2]], sensitivity + ': what Lenient let pass is read again');
  }
});

test('a new installation starts with adult-site blocking and X protection on, and nothing else', async () => {
  const tabs = () => [{ id: 1, url: 'https://x.com/home', windowId: 1 }, { id: 2, url: 'https://adult.example/', windowId: 1 }];
  const fresh = { rules: [], adultSites: null, xProtection: null, xUserControls: null };
  const h = await start({ ...fresh, tabs: tabs() });
  await h.install('install');
  const { adultSites, xProtection } = h.saved();
  assert.deepEqual(adultSites, { enabled: true, lockUntil: null, safeSearch: false });
  assert.deepEqual(xProtection.labeled, { enabled: true, lockUntil: null });
  assert.deepEqual(xProtection.model, { enabled: true, lockUntil: null, sensitivity: 'balanced' });
  assert.deepEqual([xProtection.revealLockUntil, xProtection.blockLike, xProtection.replaceText, xProtection.profile.images], [null, false, false, 'off']);
  assert.deepEqual(h.updates, [{ id: 2, url: 'moz-extension://test/blocked.html?reason=adult&domain=adult.example' }], 'also for what is open already');
  assert.ok(h.tabMessages.some(({ tabId, message }) => tabId === 1 && message.type === 'xProtectionChanged' && message.xProtection.model.enabled));
  // A start that ends before the big list has been read.
  const cutShort = await start({ ...fresh, adultListLoads: new Promise(() => {}) });
  cutShort.install('install');
  for (let turn = 0; turn < 10; turn += 1) await new Promise(setImmediate);
  assert.deepEqual([cutShort.saved()?.adultSites.enabled, cutShort.saved()?.xProtection.model.enabled], [true, true]);
  // Without its list, adult-site blocking would hold back every page.
  const listless = await start({ ...fresh, adultListFails: true });
  await listless.install('install');
  assert.deepEqual([listless.saved().adultSites.enabled, listless.saved().xProtection.model.enabled], [false, true]);
});

test('an update changes no setting, nor does installing again over settings that are still there', async () => {
  const states = h => h.state().then(({ adultSites, xProtection }) => [adultSites.enabled, xProtection.labeled.enabled, xProtection.model.enabled]);
  const never = { adultSites: null, xProtection: null };
  const off = { adultSites: { enabled: false }, xProtection: { labeled: { enabled: false }, model: { enabled: false } } };
  for (const [settings, reason, expected] of [
    [never, 'update', [false, false, false]],
    [{ ...off, xProtection: { labeled: { enabled: true }, model: { enabled: false } } }, 'update', [false, true, false]],
    [off, 'update', [false, false, false]],
    [off, 'install', [false, false, false]],
    [{ ...off, adultSites: null }, 'install', [true, false, false]],
  ]) {
    const h = await start(settings);
    await h.install(reason);
    assert.deepEqual(await states(h), expected, reason);
  }
});

test('setting the clock ahead does not end a cooldown', async () => {
  const noon = Date.UTC(2026, 11, 16, 12);
  const blocks = { 'x.com': { until: noon + 1800000 } };
  const held = h => /blocked\.html/.test(h.events.adultRequest({ url: 'https://x.com/', type: 'main_frame' })?.redirectUrl);
  const h = await start({ startNow: noon, url: 'https://example.org/', blocks });
  website(h, 'https://news.example/', noon);
  h.jumpClock(1801);
  assert.equal(held(h), true);
  h.advance(1801);
  assert.equal(held(h), false, 'the time itself ends it');
  // Other systems may have slept instead. The next website tells, and then the
  // site closes again that had opened meanwhile.
  const tabs = [{ id: 1, url: 'https://example.org/', windowId: 1 }];
  const mac = await start({ startNow: noon, tabs, blocks, system: 'Macintosh; Intel Mac OS X 10.15' });
  website(mac, 'https://news.example/', noon);
  mac.jumpClock(1801);
  assert.equal(held(mac), false);
  tabs[0].url = 'https://x.com/home';
  await mac.events.updated(1, { url: tabs[0].url }, { active: true });
  assert.deepEqual(mac.updates, []);
  website(mac, 'https://x.com/i/api/graphql/1/HomeTimeline', noon);
  assert.equal(held(mac), true);
  await mac.state();
  assert.match(tabs[0].url, /blocked\.html\?domain=x\.com/);
});

test('while a phone sleeps, a cooldown goes on and a lock waits for a website', async () => {
  const noon = Date.UTC(2026, 11, 16, 12);
  const until = noon + 1800000;
  const h = await start({ phone: true, startNow: noon, tabs: [inFront(1, 'https://example.org/')], blocks: { 'x.com': { until } }, adultSites: { enabled: true, lockUntil: until } });
  website(h, 'https://news.example/', noon);
  const held = () => /blocked\.html/.test(h.events.adultRequest({ url: 'https://x.com/', type: 'main_frame' })?.redirectUrl);
  assert.equal(held(), true);
  // Asleep, only the system clock goes on.
  h.jumpClock(1801);
  assert.equal(held(), false);
  assert.equal((await h.send({ type: 'saveAdultSites', enabled: false }, settingsSender)).ok, false);
  website(h, 'https://news.example/', until + 1000);
  website(h, 'https://wiki.example/', until + 1000);
  assert.equal((await h.send({ type: 'saveAdultSites', enabled: false }, settingsSender)).ok, true);
});

test('in labeled-only mode without profile protection, UserByScreenName delivers flaggedAuthorIds (opaque IDs only, never stored) for slim timelines', async () => {
  const userPayload = new TextEncoder().encode(JSON.stringify({
    data: {
      user: {
        result: {
          __typename: 'User',
          rest_id: '1619309316330213378',
          core: { screen_name: 'secret_handle', name: 'Secret Name' },
          possibly_sensitive: true,
          profile_metadata: { profile_interstitial_type: 'sensitive_media' },
        },
      },
    },
  }));
  const h = await start({ xProtection: { labeled: { enabled: true }, model: { enabled: false }, profile: { images: 'off', names: false, collapse: false } } });
  h.events.request({ tabId: 4, requestId: 'u1', method: 'GET', url: 'https://api.x.com/graphql/abc/UserByScreenName?variables=%7B%7D' });
  assert.equal(h.filters.length, 1);
  h.filters[0].ondata({ data: userPayload.buffer });
  await h.filters[0].onstop();
  const delivered = h.tabMessages.find(entry => entry.message.type === 'xSensitiveMediaMetadata');
  assert.equal(delivered.tabId, 4);
  assert.deepEqual(JSON.parse(JSON.stringify(delivered.message.metadata.flaggedAuthorIds)), ['1619309316330213378']);
  assert.deepEqual(JSON.parse(JSON.stringify(delivered.message.metadata.accounts)), [], 'profile accounts stay empty when profile protection is off');
  assert.equal(JSON.stringify(delivered.message).includes('secret_handle'), false);
  assert.equal(JSON.stringify(delivered.message).includes('Secret Name'), false);
  assert.equal(h.saved()?.flaggedAuthorIds, undefined, 'flagged author IDs are never stored');
});

const blockedPage = (domain, until) => `/blocked.html?domain=${domain}&until=${until}`;
const openedInstead = h => Object.fromEntries([...h.siteRules.values()].filter(({ action }) => action.type === 'redirect')
  .map(({ condition, action }) => [condition.requestDomains[0], action.redirect.extensionPath]));

test('in Chrome a timed block stands as a rule of the browser for as long as it lasts', async () => {
  const h = await start({ chrome: true, rules: [rule('x.com', { closeAfterSec: 60, blockDurationSec: 600 })], tabs: [
    { id: 1, url: 'https://x.com/home', windowId: 1 }, { id: 2, url: 'https://free.example', windowId: 1 },
  ] });
  assert.equal(h.events.adultRequest, undefined, 'Chrome ignores a listener that wants to hold requests back');
  assert.equal(h.events.request, undefined);
  assert.equal(h.siteRules.size, 0);
  assert.equal(h.alarms.get('autoclose').delayInMinutes, 1);
  await h.use(60);
  assert.deepEqual(h.removed, [1]);
  const { until } = (await h.state()).blocks['x.com'];
  assert.deepEqual([...h.siteRules.values()].map(({ condition, action }) => [condition.resourceTypes[0], condition.requestDomains[0], action.type]),
    [['main_frame', 'x.com', 'redirect'], ['sub_frame', 'x.com', 'block']]);
  assert.deepEqual(openedInstead(h), { 'x.com': blockedPage('x.com', until) });

  assert.equal(h.alarms.get('siteRules').delayInMinutes, 10);
  h.advance(599);
  await h.events.alarm({ name: 'siteRules' });
  assert.equal(h.siteRules.size, 2, 'an alarm that comes too early ends nothing');
  h.advance(1);
  await h.events.alarm({ name: 'siteRules' });
  assert.equal(h.siteRules.size, 0);
  assert.equal(h.alarms.has('siteRules'), false);
});

test('in Chrome a short limit has a backup alarm at the exact second', async () => {
  const rules = [rule('x.com', { closeAfterSec: 6 })];
  assert.equal((await start({ chrome: true, rules })).alarms.get('autoclose').delayInMinutes, 0.1);
  assert.equal((await start({ rules })).alarms.get('autoclose').delayInMinutes, 0.5, 'Firefox allows no less than half a minute');
});

test('in Chrome the rules follow the blocks: ended early, overlapping, or with a name that Chrome refuses', async () => {
  const blocks = { 'x.com': { until: 900000 }, 'mobile.x.com': { until: 500000 }, 'münchen.example': { until: 900000 }, 'old.example': { until: 50000 } };
  const rules = Object.keys(blocks).map(domain => rule(domain));
  // What was there before this start: a block that is over, and a rule of another part of Custos.
  const kept = id => ({ id, priority: 1, condition: { requestDomains: ['old.example'], resourceTypes: ['main_frame'] }, action: { type: 'block' } });
  const h = await start({ chrome: true, url: 'https://free.example', rules, blocks, keptRules: [kept(1), kept(100000)] });
  assert.deepEqual(openedInstead(h), { 'x.com': blockedPage('x.com', 900000), 'mobile.x.com': blockedPage('mobile.x.com', 500000) });
  const priority = domain => [...h.siteRules.values()].find(({ condition }) => condition.requestDomains[0] === domain).priority;
  assert.ok(priority('x.com') > priority('mobile.x.com'), 'the page tells of the block that lasts longer');
  assert.equal(h.siteRules.get(100000).action.type, 'block', 'rules of other parts stay');

  assert.equal((await h.send({ type: 'unblock', domain: 'x.com' }, { url: 'moz-extension://test/options.html' })).ok, true);
  assert.deepEqual(Object.keys(openedInstead(h)), ['mobile.x.com']);
});

test('in Chrome a clock set ahead ends a block only until a website gives the time', async () => {
  const at = Date.UTC(2026, 11, 21, 12);
  const answer = (host, time, more = {}) => ({ url: 'https://' + host + '/', fromCache: false, responseHeaders: [{ name: 'Date', value: new Date(time).toUTCString() }], ...more });
  const h = await start({ chrome: true, url: 'https://free.example', startNow: at + 7200000,
    serverClock: { server: at, wall: at }, blocks: { 'x.com': { until: at + 3600000 } } });
  assert.equal(h.events.headersTooEarly, undefined);
  assert.equal(h.siteRules.size, 0, 'the clock says that the block is over');
  h.events.headers(answer('x.com', at - 86400000, { fromCache: true }));
  await h.state();
  assert.equal(h.siteRules.size, 0, 'an old answer from the cache tells nothing');
  h.events.headers(answer('x.com', at + 1000));
  await h.state();
  assert.deepEqual(Object.keys(openedInstead(h)), ['x.com']);
});

test('in Chrome the adult list and SafeSearch are rules that follow the settings, also after an update', async () => {
  const settings = { url: 'moz-extension://test/options.html' };
  const h = await start({ chrome: true, url: 'https://free.example', adultSites: { enabled: true, safeSearch: true } });
  // Chrome forgets over an update which of them are on.
  assert.deepEqual([...h.rulesets], ['adult', 'safesearch']);
  assert.equal((await h.send({ type: 'saveAdultSites', enabled: true, safeSearch: false }, settings)).ok, true);
  assert.deepEqual([...h.rulesets], ['adult']);
  assert.equal((await h.send({ type: 'saveAdultSites', enabled: false, safeSearch: true }, settings)).ok, true);
  assert.deepEqual([...h.rulesets], [], 'SafeSearch needs adult-site blocking, as in Firefox');

  const locked = await start({ chrome: true, url: 'https://free.example', adultSites: { enabled: true, lockUntil: 900000 } });
  assert.equal((await locked.send({ type: 'saveAdultSites', enabled: false }, settings)).ok, false);
  assert.deepEqual([...locked.rulesets], ['adult']);

  const fresh = await start({ chrome: true, url: 'https://free.example', adultSites: null, xProtection: null });
  assert.deepEqual([...fresh.rulesets], []);
  await fresh.install('install');
  assert.deepEqual([...fresh.rulesets], ['adult']);
});

test('in Chrome the block page learns which listed site it stands for, and a listed page that opened all the same is sent away', async () => {
  const h = await start({ chrome: true, url: 'https://free.example', adultSites: { enabled: true } });
  const blockPage = { tab: { id: 1 }, url: 'moz-extension://test/blocked.html?reason=adult' };
  const siteOf = async sender => (await h.send({ type: 'getState', includeControls: false }, sender)).blockedSite;
  assert.equal(await siteOf(blockPage), null);
  h.events.beforeNavigate({ tabId: 1, frameId: 0, url: 'https://www.adult.example/page?a=1' });
  h.events.beforeNavigate({ tabId: 1, frameId: 7, url: 'https://free.example/frame' });
  h.events.beforeNavigate({ tabId: 2, frameId: 0, url: 'https://free.example/' });
  assert.equal(await siteOf(blockPage), 'adult.example');
  assert.equal(await siteOf({ tab: { id: 2 } }), null);
  assert.deepEqual(h.updates, [], 'the rule has done it');

  await h.events.navigate({ tabId: 1, frameId: 0, url: 'https://adult.example/' });
  assert.match(h.updates.at(-1).url, /blocked\.html\?reason=adult&domain=adult\.example$/);
  assert.equal('blockedSite' in await (await start()).state(), false, 'Firefox names the site in the address');
});

test('in Chrome the SafeSearch rules change the same searches in the same way as Firefox', async () => {
  const { safeSearchRules } = await import('../scripts/chrome-rules.mjs');
  const h = await start({ adultSites: { enabled: true, safeSearch: true } });
  // What Chrome does with such a rule.
  const byRule = address => {
    const rule = safeSearchRules.find(({ condition }) => new RegExp(condition.regexFilter, 'i').test(address));
    if (!rule) return address;
    const { removeParams: [gone], addOrReplaceParams: [{ key, value }] } = rule.action.redirect.transform.queryTransform;
    const url = new URL(address);
    url.searchParams.delete(gone);
    url.searchParams.append(key, value);
    return url.href;
  };
  const sorted = address => { const url = new URL(address); url.searchParams.sort(); return url.href; };
  let changed = 0;
  for (const address of [
    'https://www.google.com/search?q=a', 'https://google.com.br/search?q=a&safe=off', 'https://www.google.co.uk/search?safe=active&q=a',
    'https://www.google.de/search?q=a&safe=active&safe=off', 'https://images.google.com/search/?q=a&udm=2', 'https://www.google.com/maps?q=a',
    'https://www.google.com/searchbyimage?q=a', 'https://mail.google.com/search?q=a', 'https://notgoogle.com/search?q=a', 'https://www.google.com.evil.example/search?q=a',
    'https://www.bing.com/search?q=a', 'https://www.bing.com/images/search?q=a&adlt=off', 'https://cn.bing.com/videos/search?q=a', 'https://www.bing.com/maps?q=a',
    'https://duckduckgo.com/?q=a&t=h_', 'https://duckduckgo.com/?t=h_&q=a&kp=-2', 'https://duckduckgo.com/', 'https://duckduckgo.com/about?q=a', 'https://html.duckduckgo.com/html/?q=a', 'https://lite.duckduckgo.com/lite/?q=a',
    'https://search.brave.com/search?q=a', 'https://search.brave.com/images?q=a&safesearch=off', 'https://search.brave.com/settings', 'https://example.org/search?q=a',
  ]) {
    const byFirefox = h.events.adultRequest({ url: address, type: 'main_frame' }).redirectUrl;
    if (byFirefox) changed += 1;
    assert.equal(sorted(byRule(address)), sorted(byFirefox || address), address);
  }
  assert.equal(changed, 13);
});

test('Chrome gets the whole adult list as one rule for pages and one for frames, and no list with a name it refuses', async () => {
  const { adultRules } = await import('../scripts/chrome-rules.mjs');
  const [pages, frames] = adultRules(['adult.example', 'xn--mnchen-3ya.example']);
  assert.deepEqual([pages.condition.resourceTypes, pages.action.redirect.extensionPath], [['main_frame'], '/blocked.html?reason=adult']);
  assert.deepEqual([frames.condition.resourceTypes, frames.action.type], [['sub_frame'], 'block']);
  assert.throws(() => adultRules(['adult.example', 'münchen.example']), /münchen/);
});
