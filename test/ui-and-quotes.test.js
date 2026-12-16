const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');

test('catholic-quotes.js has clean UTF-8 typography, unique quotations, and valid author names', () => {
  const quotes = require('../catholic-quotes.js');
  assert.ok(Array.isArray(quotes) && quotes.length > 100);
  const seen = new Set();
  for (const quote of quotes) {
    assert.ok(quote.text && quote.author, 'every quote must have text and author');
    assert.doesNotMatch(quote.text + ' ' + quote.author, /[Ãâ]/, 'no UTF-8 mojibake: ' + JSON.stringify(quote));
    assert.doesNotMatch(quote.author, /\//, 'no slash-merged calendar authors: ' + quote.author);
    assert.doesNotMatch(quote.author, /^Saints\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?$/, 'no singular Saint labeled plural "Saints": ' + quote.author);
    const normalized = quote.text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    assert.equal(seen.has(normalized), false, 'duplicate quote: ' + quote.text);
    seen.add(normalized);
  }
});

test('blocked.js syncs live unblocks, guards invalid until params, and handles unavailable recovery', async t => {
  async function loadBlocked(query, stateReply, { windows, sent = [] } = {}) {
    const dom = new JSDOM(fs.readFileSync(path.join(root, 'blocked.html'), 'utf8'), {
      url: 'moz-extension://test/blocked.html' + query,
      runScripts: 'outside-only',
    });
    t.after(() => dom.window.close());
    const w = dom.window;
    w.setInterval = () => 0;
    w.setTimeout = callback => { w.later = callback; return 1; };
    w.browser = {
      runtime: { sendMessage: async message => { sent.push(message.type); return stateReply; }, openOptionsPage: async () => {} },
      windows,
    };
    for (const file of ['common.js', 'blocked.js']) w.eval(fs.readFileSync(path.join(root, file), 'utf8'));
    await new Promise(resolve => setImmediate(resolve));
    return w.document;
  }

  // Invalid until parameter must not render NaN:NaN
  const bad = await loadBlocked('?domain=x.com&until=abc', { rules: [], blocks: {}, trustedNow: 100000 });
  assert.doesNotMatch(bad.getElementById('time').textContent, /NaN/);
  assert.equal(bad.getElementById('title').textContent, 'Your break is over');

  // Unblocked early in background syncs the blocked tab to expired state
  const unblocked = await loadBlocked('?domain=x.com&until=' + (Date.now() + 900000), { rules: [], blocks: {}, trustedNow: Date.now() });
  assert.equal(unblocked.getElementById('title').textContent, 'Your break is over');

  // Unavailable adult-list recovery shows resumed message
  const recovered = await loadBlocked('?reason=adult&domain=example.org&unavailable=1', {
    adultSites: { enabled: true, error: null },
    trustedNow: Date.now(),
  });
  assert.equal(recovered.getElementById('title').textContent, 'Navigation has resumed');
  assert.match(recovered.getElementById('statement').textContent, /available again/);

  // The wording is right before Custos has answered, which can take seconds on a phone
  const starting = await loadBlocked('?reason=adult&domain=adult.example', null);
  assert.equal(starting.getElementById('title').textContent, 'This site is blocked');
  assert.equal(starting.getElementById('badge').textContent, 'Adult-site protection');
  assert.equal(starting.getElementById('countdown').hidden, true);

  // On a phone, this page also takes the place of a site whose time is up, without a block
  const limit = await loadBlocked('?domain=x.com&until=0', {
    rules: [{ domain: 'x.com', enabled: true, closeAfterSec: 180, blockAfterClose: false, blockDurationSec: 1800 }], blocks: {}, trustedNow: Date.now(),
  });
  assert.equal(limit.getElementById('title').textContent, 'Your time is up');
  assert.equal(limit.getElementById('statement').textContent, 'You have used the 3 minutes of your timer. It starts again when you go back.');

  // A page inside another app cannot be closed from here: a phone then says how to leave
  for (const windows of [undefined, {}]) {
    const sent = [];
    const page = await loadBlocked('?reason=adult&domain=adult.example', { adultSites: { enabled: true }, trustedNow: Date.now() }, { windows, sent });
    page.getElementById('closeTab').click();
    assert.equal(sent.at(-1), 'closeBlockedTab');
    page.defaultView.later?.();
    assert.equal(page.getElementById('leaveNote').hidden, !!windows);
  }

  // A lock past its date that still waits for a website says so
  const ended = Date.now() - 60000;
  const waiting = await loadBlocked('?domain=x.com&until=' + (Date.now() + 900000), {
    rules: [{ domain: 'x.com', enabled: true, closeAfterSec: 180, blockDurationSec: 1800, lockUnblock: true, disableLockedUntil: ended }],
    blocks: { 'x.com': { until: Date.now() + 900000 } }, trustedNow: Date.now(), lockNow: ended - 3600000,
  });
  assert.match(waiting.getElementById('lockNote').textContent, /open any website to confirm the time/);
});

test('x-interactions cancels active keyboard reveals on contextmenu and never wedges holding after abort', async t => {
  const html = `<article><a href="/someone/status/777"><time>1h</time></a><div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/X777.jpg"></div></article>`;
  const dom = new JSDOM(html, { url: 'https://x.com/home', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const w = dom.window;
  let focused = true;
  Object.defineProperty(w.document, 'visibilityState', { value: 'visible' });
  w.document.hasFocus = () => focused;
  w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.TabCloserXMediaUtils = require('../x-media-utils.js');
  w.TabCloserXMetadata = require('../x-metadata.js');
  w.TabCloserXVerdict = require('../x-verdict.js');
  let resolveFirstReveal;
  let revealStarts = 0;
  let revealEnds = 0;
  w.browser = {
    storage: { local: { get: async () => ({ xProtection: { labeled: { enabled: true }, model: { enabled: true } } }) } },
    runtime: {
      getURL: value => 'moz-extension://tabcloser/' + value,
      onMessage: { addListener() {} },
      async sendMessage(msg) {
        if (msg.type === 'classifyXMedia') return { verdict: 'protect', reason: 'visual', adultScore: 0.8 };
        if (msg.type === 'xControlGet') return { ok: true, posts: [], texts: [], media: [], revealDailySec: 30, dailyMs: 30000, postMs: 3000, postLimitMs: 3000 };
        if (msg.type === 'xControlRevealStart') {
          revealStarts += 1;
          if (revealStarts === 1) return new Promise(resolve => { resolveFirstReveal = resolve; });
          return { ok: true, token: 'tok2', postId: msg.postId, durationMs: 3000, postLimitMs: 3000, deadline: Date.now() + 3000 };
        }
        if (msg.type === 'xControlRevealEnd') { revealEnds += 1; return { ok: true }; }
        return { ok: true };
      },
    },
  };
  for (const file of ['common.js', 'x-protection-v2.js', 'x-interactions.js']) w.eval(fs.readFileSync(path.join(root, file), 'utf8'));
  await new Promise(resolve => w.setTimeout(resolve, 40));

  const rootEl = w.document.querySelector('[data-testid="tweetPhoto"]');
  rootEl.dataset.tabcloserMediaState = 'protected';
  rootEl.dataset.tabcloserMediaReason = 'visual';
  w.TabCloserXInteractions.openPanel(rootEl);
  await new Promise(resolve => w.setTimeout(resolve, 40));
  const hold = w.document.querySelector('.tabcloser-hold');
  assert.equal(hold.disabled, false);

  // Start reveal #1, lose focus before IPC resolves -> must bail cleanly without wedging `holding = true`
  hold.dispatchEvent(new w.KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
  focused = false;
  resolveFirstReveal({ ok: true, token: 'tok1', postId: '777', durationMs: 3000, deadline: Date.now() + 3000 });
  await new Promise(resolve => w.setTimeout(resolve, 20));
  assert.equal(revealEnds, 1, 'aborted in-flight reveal must end its lease');

  // Regain focus and start reveal #2 -> must succeed (proving holding was cleared!)
  focused = true;
  hold.dispatchEvent(new w.KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
  await new Promise(resolve => w.setTimeout(resolve, 20));
  assert.equal(revealStarts, 2, 'second reveal must start after aborted first reveal');
  assert.equal(rootEl.hasAttribute('data-tabcloser-revealed'), true, 'media is temporarily revealed');

  // Context menu during active keyboard reveal must immediately end the reveal
  w.document.dispatchEvent(new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  assert.equal(rootEl.hasAttribute('data-tabcloser-revealed'), false, 'contextmenu must immediately cancel active reveal');
  assert.equal(revealEnds, 2);
});
