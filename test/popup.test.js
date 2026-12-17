const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const now = 100000;
const rule = (domain, extra = {}) => ({ domain, id: domain, enabled: true, closeAfterSec: 180, ...extra });
async function start(t, { rules = [], blocks = {}, accumSec = {}, focus = {}, adultSites = {}, xProtection = {}, lockNow, trustedNow, url = 'https://untracked.test', windows, otherTabs = [] } = {}) {
  const dom = new JSDOM(fs.readFileSync(path.join(root, 'popup.html'), 'utf8'), { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const w = dom.window;
  const data = { rules, blocks, accumSec, focus, adultSites, xProtection, lockNow, trustedNow };
  let refresh;
  const opened = [];
  w.Date.now = () => now;
  w.setInterval = callback => { refresh = callback; };
  w.browser = {
    runtime: { getURL: value => 'moz-extension://test/' + value, sendMessage: async () => data, openOptionsPage: async () => { opened.push('a new tab'); } },
    tabs: { query: async () => [{ id: 1, url }, ...otherTabs], update: async (id, change) => { opened.push([id, change.active]); } },
    windows,
  };
  for (const file of ['common.js', 'popup.js']) w.eval(fs.readFileSync(path.join(root, file), 'utf8'));
  await new Promise(resolve => setImmediate(resolve));
  return { document: w.document, data, opened, async refresh() { await refresh(); await new Promise(resolve => setImmediate(resolve)); } };
}

test('a blocked site appears once, without a reset progress bar', async t => {
  const h = await start(t, { rules: [rule('x.com')], blocks: { 'x.com': { until: now + 1800000 } } });
  assert.equal(h.document.querySelectorAll('.row.blocked').length, 1);
  assert.equal(h.document.querySelectorAll('#active .row').length, 0);
  assert.equal(h.document.querySelectorAll('.bar').length, 0);
  assert.equal(h.document.querySelector('#activeSection').hidden, true);
  assert.equal(h.document.querySelector('#current').closest('[hidden]'), null);
  assert.match(h.document.querySelector('#blocks').textContent, /30:00/);
});

test('the block page shows its original domain as current without duplicating it', async t => {
  const h = await start(t, { rules: [rule('x.com')], blocks: { 'x.com': { until: now + 1800000 } },
    url: 'moz-extension://test/blocked.html?domain=x.com&until=1900000' });
  assert.match(h.document.querySelector('#current').textContent, /x.com/);
  assert.ok(h.document.querySelector('#current .blocked'));
  assert.equal(h.document.querySelector('#current').closest('[hidden]'), null);
  assert.equal(h.document.querySelectorAll('#blocks .row, #active .row').length, 0);
});

test('internal browser pages have a friendly current-site description', async t => {
  const h = await start(t, { url: 'about:addons' });
  assert.doesNotMatch(h.document.querySelector('#current').textContent, /has no timer/);
  assert.match(h.document.querySelector('#current').textContent, /browser|internal/i);
});

test('a lock’s date is shown by the computer’s clock, and says when it waits for a website', async t => {
  const hour = 3600000, until = 5 * hour;
  const note = async state => (await start(t, { adultSites: { enabled: true, lockUntil: until }, url: 'moz-extension://test/blocked.html?reason=adult&domain=adult.example', ...state })).document.querySelector('.row-note').textContent;
  const at = time => new Date(time).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  assert.ok((await note({ trustedNow: now })).includes(at(until)));
  // Three hours slow: when the lock ends, that clock says three hours less.
  const slow = await note({ trustedNow: now + 3 * hour });
  assert.ok(slow.includes(at(until - 3 * hour)), slow);
  assert.doesNotMatch(slow, /any website/);
  assert.match(await note({ trustedNow: until + hour, lockNow: now }), /open any website to confirm the time/);
});

test('adult block pages never promise an expired cooldown', async t => {
  const h = await start(t, { rules: [rule('adult.example')], adultSites: { enabled: true, lockUntil: now + 60000 }, url: 'moz-extension://test/blocked.html?reason=adult&domain=adult.example' });
  assert.match(h.document.querySelector('#current').textContent, /Blocked by adult-site protection/);
  assert.doesNotMatch(h.document.querySelector('#current').textContent, /Cooldown finished/);
  assert.equal(h.document.querySelectorAll('#active .row').length, 0);
  h.data.adultSites.enabled = false;
  await h.refresh();
  assert.match(h.document.querySelector('#current').textContent, /Paused/);
  h.data.rules = [];
  await h.refresh();
  assert.match(h.document.querySelector('#current').textContent, /protection is off/);
});

test('a child-only block does not relabel or hide the unblocked parent timer', async t => {
  const h = await start(t, { rules: [rule('example.com')],
    blocks: { 'video.example.com': { until: now + 60000 } }, url: 'https://video.example.com' });
  assert.equal(h.document.querySelector('#current .dom').textContent, 'video.example.com');
  assert.equal(h.document.querySelector('#active .dom').textContent, 'example.com');
  assert.equal(h.document.querySelectorAll('#blocks .row').length, 0);
});

test('an empty configuration leaves the current-site note and settings button visible', async t => {
  const h = await start(t);
  assert.match(h.document.querySelector('#current').textContent, /No timer/);
  assert.equal(h.document.querySelector('#current').closest('[hidden]'), null);
  assert.equal(h.document.querySelector('#openOptions').closest('[hidden]'), null);
  assert.equal(h.document.querySelector('#activeSection').hidden, true);
  assert.equal(h.document.querySelector('#blockSection').hidden, true);
});

test('current-site status uses actual focus and the most specific rule', async t => {
  const h = await start(t, { rules: [rule('example.com'), rule('video.example.com')],
    url: 'https://video.example.com', focus: {} });
  assert.match(h.document.querySelector('#current').textContent, /video.example.com/);
  assert.match(h.document.querySelector('#current').textContent, /paused/i);
  h.data.focus = { domain: 'video.example.com', tabId: 1, enteredAt: now };
  await h.refresh();
  assert.match(h.document.querySelector('#current').textContent, /counting/i);
});

for (const count of [1, 5, 10]) {
  test(`${count} tracked sites have accurate counts and working overflow controls`, async t => {
    const h = await start(t, { rules: Array.from({ length: count }, (_, i) => rule(`site${i}.test`)) });
    assert.equal(h.document.querySelectorAll('#active .row').length, Math.min(5, count));
    assert.equal(h.document.querySelector('#activeCount').textContent, String(count));
    assert.equal(h.document.querySelector('#active').closest('[hidden]'), null);
    if (count > 5) {
      const more = h.document.querySelector('#activeMore');
      assert.equal(more.tagName, 'BUTTON');
      more.click(); await h.refresh();
      assert.equal(h.document.querySelectorAll('#active .row').length, count);
      assert.equal(more.getAttribute('aria-expanded'), 'true');
      more.click(); await h.refresh();
      assert.equal(h.document.querySelectorAll('#active .row').length, 5);
    }
  });
}

test('ten blocked sites are counted only once and expand in expiry order', async t => {
  const rules = Array.from({ length: 10 }, (_, i) => rule(`site${i}.test`));
  const blocks = Object.fromEntries(rules.map((r, i) => [r.domain, { until: now + (10 - i) * 60000 }]));
  const h = await start(t, { rules, blocks });
  assert.equal(h.document.querySelectorAll('#active .row').length, 0);
  assert.equal(h.document.querySelector('#blockCount').textContent, '10');
  assert.match(h.document.querySelector('#blocks .row').textContent, /site9.test/);
  h.document.querySelector('#blockMore').click(); await h.refresh();
  assert.equal(h.document.querySelectorAll('#blocks .row').length, 10);
});

test('an expired cooldown becomes a paused timer and parent blocks also cover child rules', async t => {
  const h = await start(t, { rules: [rule('example.com'), rule('video.example.com')],
    blocks: { 'example.com': { until: now + 60000 } } });
  assert.equal(h.document.querySelectorAll('#active .row').length, 0);
  delete h.data.blocks['example.com'];
  await h.refresh();
  assert.equal(h.document.querySelectorAll('#active .row').length, 2);
  assert.equal(h.document.querySelectorAll('#blocks .row').length, 0);
});

test('overview distinguishes partial X locks and refreshes when a lock expires', async t => {
  const h = await start(t, { xProtection: {
    labeled: { enabled: true, lockUntil: now + 60000 },
    model: { enabled: true, sensitivity: 'lenient', lockUntil: 0 },
  } });
  const overview = () => h.document.querySelector('#xOverview').textContent;
  assert.match(overview(), /Labels \+ classifier · Lenient/);
  assert.match(overview(), /Labels locked/);
  assert.doesNotMatch(overview(), /(?<!Labels )Locked/);
  h.data.xProtection.labeled.lockUntil = now - 1;
  h.data.xProtection.model.lockUntil = now + 60000;
  await h.refresh();
  assert.doesNotMatch(overview(), /Labels locked/);
  assert.match(overview(), /Locked 1 min/, 'the classifier lock is the level lock');
  h.data.xProtection = {};
  await h.refresh();
  assert.match(overview(), /Off/);
  assert.doesNotMatch(overview(), /locked/);
});

test('a lock past its date stays shown, without a time, until a website has confirmed the time', async t => {
  const until = now - 60000;
  const h = await start(t, { rules: [rule('x.com', { disableLockedUntil: until })], lockNow: until - 3600000,
    adultSites: { enabled: true, lockUntil: until }, xProtection: { labeled: { enabled: true, lockUntil: until }, model: { enabled: true, lockUntil: until } } });
  const chips = () => [...h.document.querySelectorAll('.lock-chip')].map(node => node.textContent);
  assert.deepEqual(chips(), ['Locked', 'Locked', 'Locked']);
  h.data.lockNow = now;
  await h.refresh();
  assert.deepEqual(chips(), []);
});

test('overview distinguishes adult list failures, unlocked protection, and disabled protection', async t => {
  const h = await start(t, { adultSites: { enabled: true, lockUntil: now + 60000 } });
  const overview = () => h.document.querySelector('#adultOverview').textContent;
  assert.match(overview(), /On.*Locked/);
  h.data.adultSites.lockUntil = now - 1;
  await h.refresh();
  assert.match(overview(), /On/);
  assert.doesNotMatch(overview(), /Locked/);
  h.data.adultSites.error = 'Broken bundled list';
  await h.refresh();
  assert.match(overview(), /Attention.*navigation held/);
  assert.equal(h.document.querySelector('#headerSummary').textContent, 'Check settings');
  h.data.adultSites.enabled = false;
  await h.refresh();
  assert.match(overview(), /Off/);
  assert.doesNotMatch(overview(), /Attention|navigation held/);
});

test('overview counts enabled timer domains once including cooldowns, and excludes disabled or expired locks', async t => {
  const h = await start(t, { rules: [
    rule('x.com', { disableLockedUntil: now + 60000 }), rule('x.com'),
    rule('example.com', { disableLockedUntil: now - 1 }), rule('disabled.test', { enabled: false, disableLockedUntil: now + 60000 }),
  ], blocks: { 'x.com': { until: now + 60000 } } });
  const overview = h.document.querySelector('#timersOverview');
  assert.match(overview.textContent, /2 enabled/);
  assert.match(overview.textContent, /1 locked/);
  assert.equal(overview.querySelector('button, input'), null);
});

test('“Open settings” goes back to the settings tab of a phone instead of opening one more', async t => {
  const settingsTab = { id: 7, url: 'moz-extension://test/options.html#x-protection' };
  for (const [options, expected] of [
    [{ otherTabs: [settingsTab] }, [[7, true]]],
    [{}, ['a new tab']],
    // Firefox on a computer does that by itself.
    [{ otherTabs: [settingsTab], windows: {} }, ['a new tab']],
  ]) {
    const h = await start(t, options);
    assert.equal(h.document.documentElement.classList.contains('android'), !options.windows);
    h.document.querySelector('#openOptions').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.opened.map(item => (Array.isArray(item) ? [...item] : item)), expected);
  }
});

// Firefox takes the size of the popup's window from this width. Set by the window's
// own width (vw), it opened as an empty strip now and then.
test('the width of the popup does not depend on the window it opens in', () => {
  const css = fs.readFileSync(path.join(root, 'popup.css'), 'utf8');
  assert.match(css, /\nbody \{[^}]*\n  width: \d+px;/);
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ''), /\dvw/);
});
