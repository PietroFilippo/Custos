const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const root = path.resolve(__dirname, '..');
const rule = domain => ({ id: domain, domain, enabled: true, closeAfterSec: 180, blockDurationSec: 1800 });

async function start(t, rules, blocks = {}, state = {}, unread = 0) {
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
  w.browser = { runtime: { getManifest: () => ({ version: '0.5.1' }), sendMessage: async msg => {
    if (msg.type !== 'getState') { sent.push(msg); return { ok: false, error: 'x.com already has a rule. Edit that rule instead.' }; }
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
  assert.match(h.w.document.querySelector('#saveStatus').textContent, /already has a rule/);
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
