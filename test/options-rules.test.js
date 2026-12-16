const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const root = path.resolve(__dirname, '..');
const rule = domain => ({ id: domain, domain, enabled: true, closeAfterSec: 180, blockDurationSec: 1800 });

async function start(t, rules, blocks = {}, state = {}, unread = 0, windows) {
  const dom = new JSDOM(fs.readFileSync(path.join(root, 'options.html'), 'utf8'), { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const w = dom.window;
  const callbacks = new Map();
  let intervalFn = null;
  let timerId = 0;
  const sent = [];
  w.setInterval = fn => { intervalFn = fn; return 1; };
  w.setTimeout = callback => { const id = ++timerId; callbacks.set(id, callback); return id; };
  w.clearTimeout = id => callbacks.delete(id);
  w.browser = { windows, runtime: { getManifest: () => ({ version: '0.5.1' }), sendMessage: async msg => {
    if (msg.type !== 'getState') { sent.push(msg); return { ok: false, error: 'x.com is already in the list. Delete one of the two; until then nothing is saved.' }; }
    if (unread-- > 0) throw new Error('Custos could not read its settings. Restart the browser.');
    return { rules: structuredClone(rules), accumSec: {}, blocks, xProtection: {}, trustedNow: Date.now(), ...state };
  } } };
  for (const file of ['common.js', 'options.js']) w.eval(fs.readFileSync(path.join(root, file), 'utf8'));
  await new Promise(resolve => setImmediate(resolve));
  return {
    w, sent,
    async tick() { if (intervalFn) await intervalFn(); },
    async save() { for (const [id, fn] of [...callbacks]) { callbacks.delete(id); await fn(); } },
  };
}

test('duplicate-domain validation keeps the draft available to correct', async t => {
  const h = await start(t, [rule('x.com')]);
  h.w.document.querySelector('#addRule').click();
  const input = h.w.document.querySelectorAll('input[placeholder="e.g. x.com"]')[1];
  input.value = 'x.com';
  input.dispatchEvent(new h.w.Event('input', { bubbles: true }));
  await h.save();
  assert.match(h.w.document.querySelector('#saveStatus').textContent, /already in the list/);
  assert.equal(h.w.document.querySelectorAll('.rule').length, 2);
  assert.equal(input.isConnected, true);
  assert.equal(input.value, 'x.com');
});

test('settings explain a longer inherited cooldown instead of promising an earlier unblock', async t => {
  const h = await start(t, [rule('example.com'), rule('video.example.com')], {
    'example.com': { until: Date.now() + 1800000 },
    'video.example.com': { until: Date.now() + 60000 },
  });
  const child = h.w.document.querySelectorAll('.rule')[1];
  assert.match(child.querySelector('.status').textContent, /Blocked by example.com/);
  assert.equal(child.querySelector('[data-action="unblock"]'), null);
});

test('settings that could not be read are not shown as an empty list, nor replaced by one', async t => {
  const h = await start(t, [rule('reddit.com'), rule('youtube.com')], {}, {}, 1);
  const at = id => h.w.document.getElementById(id);
  const shown = node => !node.closest('[hidden]');
  assert.equal(shown(at('loadError')), true);
  assert.match(at('loadError').textContent, /could not read its settings/);
  assert.equal(shown(at('rules')) || shown(at('glance')), false, 'nothing is shown as if it were the settings');
  at('addRule').click();
  assert.equal(h.w.document.querySelectorAll('.rule').length, 0);
  // The page tries again by itself.
  await h.save();
  assert.equal(shown(at('loadError')), false);
  assert.equal(shown(at('rules')) && shown(at('glance')), true);
  assert.equal(h.w.document.querySelectorAll('.rule').length, 2);
  at('addRule').click();
  const input = [...h.w.document.querySelectorAll('.rule .domain-input')].pop();
  input.value = 'x.com';
  input.dispatchEvent(new h.w.Event('input', { bubbles: true }));
  await h.save();
  assert.deepEqual(h.sent.filter(msg => msg.type === 'saveRules').map(msg => msg.rules.map(item => item.domain)), [['reddit.com', 'youtube.com', 'x.com']]);
});

test('a lock past its date stays shown until a website has confirmed the time', async t => {
  const until = Date.now() - 60000;
  const state = { lockNow: until - 3600000, adultSites: { enabled: true, lockUntil: until } };
  const h = await start(t, [{ ...rule('x.com'), disableLockedUntil: until }], {}, state);
  const banners = () => [...h.w.document.querySelectorAll('.lock-banner')].map(node => node.textContent);
  assert.equal(banners().length, 2, 'the rule’s and the adult-site lock');
  for (const text of banners()) assert.match(text, /open any website to confirm the time/);
  await h.tick();
  for (const text of banners()) assert.match(text, /open any website to confirm the time/);
  state.xUserControls = { safeMarks: [{ key: '123|https://pbs.twimg.com/media/a.jpg', active: false, activeAt: until }] };
  await h.tick();
  assert.match(h.w.document.getElementById('xSafeMarks').textContent, /^Shows once a website confirms the time/);
  delete state.lockNow;
  await h.tick();
  assert.equal(banners().length, 0, 'both open once the time is confirmed');
});

test('a lock “until a date” ends when the computer’s clock says so, also when that is hours off', async t => {
  const pad = value => String(value).padStart(2, '0');
  const typed = date => date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  for (const slowBy of [0, 3 * 3600000, -3 * 3600000]) {
    const state = { adultSites: { enabled: true }, get trustedNow() { return Date.now() + slowBy; } };
    const h = await start(t, [], {}, state);
    const { runtime } = h.w.browser, { sendMessage } = runtime;
    let durationSec;
    runtime.sendMessage = async msg => {
      if (msg.type !== 'lockAdultSites') return sendMessage(msg);
      ({ durationSec } = msg);
      state.adultSites.lockUntil = Date.now() + slowBy + durationSec * 1000;
      return { ok: true };
    };
    const box = h.w.document.querySelector('#adultLock');
    box.querySelector('.btn-lock').click();
    [...box.querySelectorAll('.presets button')].find(button => /Until a date/.test(button.textContent)).click();
    const chosen = new Date(Math.ceil(Date.now() / 60000) * 60000 + 2 * 3600000);
    box.querySelector('input[type="datetime-local"]').value = typed(chosen);
    box.querySelector('.actions .btn-primary').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(Math.abs(Date.now() + durationSec * 1000 - chosen) < 2000, durationSec + ' s');
    await h.tick();
    assert.ok(box.querySelector('.lock-banner').textContent.includes(chosen.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })),
      box.textContent);
    assert.match(box.querySelector('.lock-left').textContent, / · (2 h|1 h 59 min|2 h 1 min) left/);
  }
});

test('turning X protection on asks to reload open X tabs', async t => {
  const state = { xProtection: { labeled: { enabled: false }, model: { enabled: false } } };
  const h = await start(t, [], {}, state);
  const { document } = h.w;
  h.w.browser.runtime.sendMessage = async msg => {
    if (msg.type === 'getState') return { rules: [], blocks: {}, accumSec: {}, trustedNow: Date.now(), ...structuredClone(state) };
    if (msg.type === 'saveXProtection') state.xProtection = { labeled: { enabled: msg.labeled }, model: { enabled: msg.model } };
    return { ok: true };
  };
  const choose = async value => {
    const radio = document.querySelector('input[name="xLevel"][value="' + value + '"]');
    radio.checked = true;
    radio.dispatchEvent(new h.w.Event('change', { bubbles: true }));
    await new Promise(resolve => setImmediate(resolve));
    return !document.getElementById('xReloadNote').hidden;
  };
  assert.equal(document.getElementById('xReloadNote').hidden, true);
  assert.equal(await choose('labels'), true);
  assert.equal(await choose('classifier'), true, 'it stays while the tabs may still need it');
  assert.equal(await choose('off'), false);
  state.xProtection = { labeled: { enabled: true }, model: { enabled: false } };
  await h.tick();
  assert.equal(await choose('classifier'), false, 'X’s labels were read before');
});

test('allowance save feedback appears by its controls and clears instead of sticking to the page footer', async t => {
  const h = await start(t, []);
  h.w.browser.runtime.sendMessage = async msg => msg.type === 'getState'
    ? { rules: [], blocks: {}, xProtection: { revealDailySec: 5 }, xUserControls: { dailyMs: 0 } }
    : { ok: true };
  h.w.document.querySelector('#xRevealDailySec').value = '5';
  h.w.document.querySelector('#saveXReveal').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.w.document.querySelector('#xRevealFeedback').textContent, 'Reveal allowance saved.');
  assert.equal(h.w.document.querySelector('#saveStatus').textContent, '');
  assert.match(h.w.document.querySelector('#xRevealStatus').textContent, /Daily allowance used up/);
  await h.save();
  assert.equal(h.w.document.querySelector('#xRevealFeedback').textContent, '');
});

test('1 s refresh preserves rule action buttons and focus in place, and lock popovers reflect live edits', async t => {
  const h = await start(t, [rule('x.com')]);
  const resetBefore = h.w.document.querySelector('.rule [data-action="reset"]');
  assert.ok(resetBefore);
  resetBefore.focus();
  await h.tick();
  const resetAfter = h.w.document.querySelector('.rule [data-action="reset"]');
  assert.equal(resetAfter, resetBefore, '1 s refresh must not recreate unchanged action buttons');
  assert.equal(h.w.document.activeElement, resetBefore, 'keyboard focus must stay on Reset timer across ticks');

  const revealInput = h.w.document.querySelector('#xRevealDailySec');
  revealInput.value = '12';
  revealInput.dispatchEvent(new h.w.Event('input', { bubbles: true }));
  const lockTrigger = h.w.document.querySelector('#xRevealLock .btn-lock');
  lockTrigger.click();
  const scope = h.w.document.querySelector('#xRevealLock .lock-popover .scope');
  assert.equal(scope.textContent, '12 seconds per day', 'lock popover scope must read the current draft value');
});

// Asking for support stays out of the popup, the block page, and X, and nothing
// is loaded from the page it leads to.
test('only the About section of the settings has a support link, and it is a plain one', () => {
  const read = file => fs.readFileSync(path.join(root, file), 'utf8');
  const pages = fs.readdirSync(root).filter(file => /\.(html|js|css|json)$/.test(file));
  assert.deepEqual(pages.filter(file => /buymeacoffee/i.test(read(file))), ['options.html']);
  const { document } = new JSDOM(read('options.html')).window;
  const [link, ...others] = document.querySelectorAll('[href*="buymeacoffee"], [src*="buymeacoffee"]');
  assert.equal(others.length, 0);
  assert.equal(link.tagName, 'A');
  assert.ok(link.closest('#about'));
  // Mozilla's contribution field takes the same address, only without www.
  assert.match(link.href, /^https:\/\/buymeacoffee\.com\/\w+$/);
  assert.equal(link.rel, 'noopener noreferrer');
});

// The saved list of sites, as the background keeps it for every settings tab.
function keepList(h, rules) {
  const list = { rules: structuredClone(rules), saves: 0, refuse: null, answered: null };
  h.w.browser.runtime.sendMessage = async msg => {
    if (msg.type === 'getState') return { rules: structuredClone(list.rules), accumSec: {}, blocks: {}, xProtection: {}, trustedNow: Date.now() };
    if (list.refuse) return { ok: false, error: list.refuse };
    list.saves += 1;
    list.rules = structuredClone(msg.rules);
    await list.answered;
    return { ok: true };
  };
  return list;
}
const fields = (h, at) => {
  const card = h.w.document.querySelectorAll('.rule')[at];
  return { card, domain: card.querySelector('.domain-input'), minutes: card.querySelector('.input-num'), error: card.querySelector('.rule-error') };
};
const type = (h, input, value, events = ['input', 'change']) => {
  input.value = value;
  for (const name of events) input.dispatchEvent(new h.w.Event(name, { bubbles: true }));
};
const domains = h => [...h.w.document.querySelectorAll('.domain-input')].map(input => input.value);

test('a change made in another settings tab is shown, and never undone by this one', async t => {
  const rules = [rule('x.com'), rule('reddit.com')];
  const h = await start(t, rules);
  const list = keepList(h, rules);
  // The other tab deletes a site while something is being changed here.
  type(h, fields(h, 0).minutes, '5');
  list.rules.splice(1, 1);
  await h.save();
  assert.deepEqual([list.saves, domains(h)], [0, ['x.com']]);
  assert.match(fields(h, 0).error.textContent, /changed in another tab.*repeat your change/);
  assert.equal(fields(h, 0).minutes.value, '3', 'the saved values are shown, not the lost draft');
  type(h, fields(h, 0).minutes, '5');
  await h.save();
  assert.deepEqual([list.saves, list.rules.map(item => item.closeAfterSec)], [1, [300]]);
  assert.equal(fields(h, 0).error.textContent, '');
  // Saved by this tab: not taken for a change made elsewhere.
  type(h, fields(h, 0).minutes, '6');
  await h.save();
  assert.equal(list.saves, 2);
  // With nothing being changed here, the list follows by itself.
  list.rules.push(rule('youtube.com'));
  await h.tick();
  assert.deepEqual(domains(h), ['x.com', 'youtube.com']);
});

test('two changes in a row are both saved, though the first is still on its way', async t => {
  const rules = [rule('x.com')];
  const h = await start(t, rules);
  const list = keepList(h, rules);
  const { minutes } = fields(h, 0);
  let answer;
  list.answered = new Promise(resolve => { answer = resolve; });
  type(h, minutes, '5', ['input']);
  const first = h.save();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(list.saves, 1, 'stored, but not yet answered');
  type(h, minutes, '7');
  const second = h.save();
  await new Promise(resolve => setImmediate(resolve));
  answer();
  await Promise.all([first, second]);
  assert.deepEqual([list.saves, list.rules[0].closeAfterSec], [2, 420]);
  assert.equal(h.w.document.querySelector('#saveStatus').textContent, 'All changes saved');
});

test('a refused change is explained in the card it belongs to', async t => {
  const rules = [rule('x.com'), rule('reddit.com'), rule('youtube.com')];
  const h = await start(t, rules);
  const list = keepList(h, rules);
  const errors = () => [0, 1, 2].map(at => fields(h, at).error.textContent);
  const reason = list.refuse = 'x.com is already in the list. Delete one of the two; until then nothing is saved.';
  type(h, fields(h, 1).domain, 'x.com');
  await h.save();
  assert.deepEqual(errors(), ['', reason, '']);
  // The list is saved as a whole, so this is not saved either.
  type(h, fields(h, 2).minutes, '5');
  await h.save();
  assert.deepEqual(errors(), ['', reason, reason]);
  list.refuse = null;
  // The keyboard of a phone adds a space to each word it suggests.
  type(h, fields(h, 1).domain, 'old.reddit.com ');
  await h.save();
  assert.deepEqual(list.rules.map(item => [item.domain, item.closeAfterSec]), [['x.com', 180], ['old.reddit.com', 180], ['youtube.com', 300]]);
  assert.deepEqual(errors(), ['', '', '']);
});

test('the number of a locked site counts once it is typed in full', async t => {
  const rules = [{ ...rule('x.com'), closeAfterSec: 3600, disableLockedUntil: Date.now() + 3600000 }];
  const h = await start(t, rules);
  const list = keepList(h, rules);
  const { minutes } = fields(h, 0);
  // Saved on its way to 30, the 3 could not be taken back.
  type(h, minutes, '3', ['input']);
  await h.save();
  assert.equal(list.saves, 0);
  type(h, minutes, '30');
  await h.save();
  assert.deepEqual([list.saves, list.rules[0].closeAfterSec], [1, 1800]);
});

test('what was typed last counts when the tab, or the whole browser, is closed on it', async t => {
  const rules = [{ ...rule('x.com'), closeAfterSec: 3600, disableLockedUntil: Date.now() + 3600000 }, rule('reddit.com')];
  let h;
  const closed = async (events, at, value, meanwhile = () => {}) => {
    h = await start(t, rules);
    const list = keepList(h, rules);
    const { minutes } = fields(h, at);
    // Browsers report a change when somebody leaves a field they typed in.
    minutes.addEventListener('blur', () => { if (value) minutes.dispatchEvent(new h.w.Event('change', { bubbles: true })); });
    minutes.focus();
    if (value) type(h, minutes, value, ['input']);
    await meanwhile(h, list);
    for (const name of events) h.w.dispatchEvent(new h.w.Event(name));
    // Nothing that has to wait is done any more.
    return [list.saves, ...list.rules.map(item => item.closeAfterSec)];
  };
  // With the browser closing, only the first event still reaches the background
  // page; some ways to close a tab skip it.
  for (const events of [['beforeunload'], ['pagehide'], ['beforeunload', 'pagehide']]) {
    assert.deepEqual(await closed(events, 0, '30'), [1, 1800, 180]);
    assert.deepEqual(await closed(events, 1, '5'), [1, 3600, 300]);
    assert.deepEqual(await closed(events, 0, null), [0, 3600, 180]);
    // Changed in another tab since: that one wins.
    assert.deepEqual(await closed(events, 1, '5', (h, list) => { list.rules[1].closeAfterSec = 600; return h.tick(); }), [0, 3600, 600]);
  }
  // Still open, because a page in another tab asked to stay: it shows what it saved.
  await closed(['beforeunload'], 0, '30');
  await h.save();
  await h.tick();
  assert.deepEqual([fields(h, 0).minutes.value, fields(h, 0).error.textContent], ['30', '']);
});

test('the summary keeps its parts apart', async t => {
  const h = await start(t, [], {}, { adultSites: { enabled: true, safeSearch: true, listCount: 5 } });
  assert.match(h.w.document.getElementById('glance').textContent, /SafeSearch on · Not locked/);
});

test('settings speak of private tabs on a phone, and of private windows on a computer', async t => {
  const h = await start(t, []);
  const page = h.w.document.documentElement;
  assert.equal(page.classList.contains('android'), true, 'this stand-in has no windows, like Firefox for Android');
  assert.equal((await start(t, [], {}, {}, 0, {})).w.document.documentElement.classList.contains('android'), false);
  for (const selector of ['.on-phone', '.on-computer']) assert.ok(h.w.document.querySelector('#privateWarning ' + selector), selector);
  const theme = fs.readFileSync(path.join(root, 'theme.css'), 'utf8');
  assert.match(theme, /\.on-phone, \.android \.on-computer \{ display: none; \}/);
  for (const file of ['popup.html', 'options.html']) assert.match(fs.readFileSync(path.join(root, file), 'utf8'), /href="theme\.css"/);
});
