#!/usr/bin/env node
// Tries the label test before anyone is asked to run it, in a throwaway Chrome.
//
//   node tools/live/chrome-labels/selftest.mjs           from Start to Remove, as the user gets it, on a stand-in for signed-in X (nothing leaves this PC)
//   node tools/live/chrome-labels/selftest.mjs late      the same, with nothing there to receive the results when the test ends, then a second run
//   node tools/live/chrome-labels/selftest.mjs x [url…]  the real X, signed out
//
// The three can run at the same time.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyse, readEntries } from './analyse.mjs';
import { buildTest } from './build.mjs';
import { sleep, start, watch } from './cdp.mjs';
import { receive } from './run.mjs';
import { answer } from './stand-in.mjs';

const onX = process.argv[2] === 'x', late = process.argv[2] === 'late';
const keep = process.argv.find(value => value.startsWith('--keep='))?.slice(7);
const folder = mkdtempSync(path.join(tmpdir(), 'custos-label-test-'));
const token = 'self-test', port = onX ? 47334 : late ? 47333 : 47332;
const extension = buildTest({ out: path.join(folder, 'extension'), port, token, signedOut: onX });
let finished = false;
const listen = () => receive({ folder, port, token, onFinish: () => { finished = true; } });
const silence = () => { server.close(); server.closeAllConnections(); };
let server = await listen();
const chrome = await start({ shown: process.argv.includes('--shown'), extra: onX ? [] : ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
try {
  console.log((await chrome.send('Browser.getVersion')).product, onX ? 'on X, signed out' : 'with the stand-in');
  const { targets, requests, open, find, run, press } = await watch(chrome);
  const { id } = await chrome.send('Extensions.loadUnpacked', { path: extension });
  // Its first message shows that it counts from here on.
  for (let i = 0; !existsSync(path.join(folder, 'results.jsonl')); i += 1) { assert.ok(i < 100, 'the test did not start'); await sleep(100); }
  const own = file => `chrome-extension://${id}/${file}`;
  const click = async (session, selector) => {
    const { x, y } = await run(session, `(() => { const element = document.querySelector('${selector}'); element.scrollIntoView(); const box = element.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
    await press(session, x, y);
  };
  const until = async (session, expression, seconds) => {
    for (let i = 0; i < seconds * 4; i += 1) {
      const value = await run(session, expression).catch(() => null);
      if (value) return value;
      await sleep(250);
    }
    throw new Error('waited in vain for ' + expression);
  };
  const picture = async (session, name) => { if (keep) writeFileSync(path.join(keep, name + '.png'), Buffer.from((await chrome.send('Page.captureScreenshot', { format: 'png' }, session)).data, 'base64')); };
  let panel;

  if (onX) {
    const session = await open();
    const pages = process.argv.slice(3).filter(value => value.startsWith('https://'));
    for (const url of pages.length ? pages : ['https://x.com/NASA', 'https://x.com/NASA/status/2132163081526493577']) {
      await chrome.send('Page.navigate', { url }, session);
      await sleep(9000);
      for (let i = 0; i < 3; i += 1) { await run(session, 'scrollBy(0, innerHeight * 0.9)'); await sleep(2200); }
      // Hover cards and links bring GraphQL replies also when signed out.
      const spot = await run(session, `(async () => { const link = [...document.querySelectorAll('article a[href]')].find(a => /^\\/[A-Za-z0-9_]{1,15}$/.test(a.getAttribute('href'))); if (!link) return null; link.scrollIntoView({ block: 'center' }); await new Promise(r => setTimeout(r, 700)); const box = link.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
      if (spot) for (let i = 0; i < 5; i += 1) { await chrome.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: spot.x + i, y: spot.y }, session); await sleep(150); }
      await sleep(3500);
      const blurred = await run(session, `[...document.querySelectorAll('img[src*="pbs.twimg.com/"], img[src*=".pscp.tv/"], video')].filter(element => !element.hasAttribute('data-custos-clear')).map(element => element.nodeName + ' ' + (element.poster || element.src))`);
      console.log(url, '->', await run(session, 'document.title'), '| blurred:', blurred.length);
      assert.deepEqual(blurred, [], 'X marks nothing here, so nothing is blurred');
    }
    await chrome.send('Page.navigate', { url: own('panel.html') }, session);
    panel = session;
  } else {
    chrome.on(async message => {
      if (message.method !== 'Fetch.requestPaused') return;
      const reply = await answer(message.params.request);
      const { requestId } = message.params;
      if (!reply) return chrome.send('Fetch.failRequest', { requestId, errorReason: 'ConnectionReset' }, message.sessionId).catch(() => {});
      const [responseCode, headers, body] = reply;
      chrome.send('Fetch.fulfillRequest', { requestId, responseCode, responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })), body: Buffer.from(body).toString('base64') }, message.sessionId).catch(() => {});
    });
    const intercept = session => chrome.send('Fetch.enable', { patterns: [{ urlPattern: 'https://*' }] }, session);

    // Not signed in, and on X's sign-in pages: nothing of the page is touched.
    const visitor = await open();
    await intercept(visitor);
    await chrome.send('Page.navigate', { url: 'https://x.com/visitor' }, visitor);
    assert.equal(await until(visitor, `/^(marked|left alone)$/.test(document.title) && document.title`, 8), 'left alone');
    await sleep(1800);
    await chrome.send('Page.navigate', { url: own('panel.html') }, visitor);
    await sleep(800);
    console.log('not signed in:', await run(visitor, `document.getElementById('notice').hidden ? 'no notice' : document.getElementById('notice').textContent`));
    assert.equal(await run(visitor, `document.getElementById('notice').hidden`), false, 'the panel says that nobody is signed in');
    await picture(visitor, 'panel-not-signed-in');
    await chrome.send('Network.setCookie', { name: 'twid', value: 'u%3D1', domain: '.x.com', path: '/', secure: true }, visitor);
    await chrome.send('Page.navigate', { url: 'https://x.com/i/jf/onboarding/web?mode=login' }, visitor);
    assert.equal(await until(visitor, `/^(marked|left alone)$/.test(document.title) && document.title`, 8), 'left alone');
    await sleep(1800);

    // Signed in: Start opens X, with the checklist beside it.
    const tab = await find(own('start.html'));
    await chrome.send('Page.bringToFront', {}, tab);
    await sleep(500);
    await picture(tab, 'start');
    await intercept(tab);
    await click(tab, '#start');
    panel = await find(own('panel.html'), { except: visitor });
    console.log('stand-in:', await until(tab, `/^(played|stopped)/.test(document.title) && document.title`, 60), await run(tab, 'JSON.stringify({ aborted, limited, broken })'));
    // Only marked pictures are covered, from their first frame on unless the mark came later.
    const covers = await run(tab, 'covers()'), later = ['P200005', 'P200006', 'v200007'];
    const marked = ['P100103', 'P100113', 'P100203', 'P100213', 'P100303', 'P100313', 'P200001', 'P200002', 'v200003', 'P200004', ...later, 'P200050', 'P300001', 'v300002', 'P400002', 'P500001'];
    const careful = ['P600001', 'P600002', 'P600003', 'P600004', 'P600005', 'P600006', 'P600007', 'profile12', 'profile17', 'profile18'];
    assert.deepEqual(covers.covered, [...marked, ...careful, 'LOST'].sort(), 'what is marked, what came with many marked posts, and what has no data');
    assert.deepEqual(covers.seenBefore, later, 'no other covered picture could be seen in any frame');
    console.log('covers:', covers.covered.length, 'covered,', covers.visible.length, 'visible | photo viewer:', await run(tab, 'viewed.join(" and ")'), 'px of blur');
    assert.deepEqual(await run(tab, 'viewed.map(blur => blur > 56)'), [true, false], 'the same in the photo viewer');
    await picture(tab, 'stand-in');
  }

  // The checklist as the user sees it, then "Yes, finish".
  await sleep(1500);
  const ticked = await run(panel, `[...document.querySelectorAll('#steps .done')].map(step => step.dataset.step).join(' ')`);
  console.log('panel: ticked', ticked || 'nothing', '|', await run(panel, `document.getElementById('count').textContent`));
  await picture(panel, 'panel');
  if (late) silence();
  await click(panel, '#yes');
  if (late) {
    await sleep(3000);
    assert.deepEqual(await run(panel, `[document.getElementById('result').textContent, document.getElementById('remove').hidden, document.getElementById('done').hidden]`), ['Not saved yet', true, false]);
    assert.equal(finished, false);
    console.log('panel: Not saved yet | the receiver is back');
    server = await listen();
  }
  console.log('panel:', await until(panel, `document.getElementById('result').textContent.startsWith('Saved') && document.getElementById('result').textContent`, late ? 90 : 8), '| receiver told:', finished);
  await picture(panel, 'panel-finished');

  const entries = readEntries(path.join(folder, 'results.jsonl'));
  if (keep) writeFileSync(path.join(keep, 'results.jsonl'), entries.map(entry => JSON.stringify(entry) + '\n').join(''));
  const result = analyse(entries);
  if (!late) console.dir(result, { depth: 8, maxArrayLength: 40, breakLength: 170 });

  // DevTools counts too, so the extension's own count is checked as well.
  const counted = {};
  for (const request of requests.values()) {
    if (request.method === 'OPTIONS' || !request.finished || !/^https:\/\/(?:[^/]+\.)?x\.com\/(?:i\/api\/)?graphql\//.test(request.url)) continue;
    const operation = new URL(request.url).pathname.split('/').pop();
    counted[operation] = (counted[operation] || 0) + 1;
  }
  const byExtension = Object.fromEntries(Object.entries(result.replies.byOperation).map(([operation, row]) => [operation, row.received]));
  console.log('counted by DevTools', JSON.stringify(counted), '\ncounted by the test ', JSON.stringify(byExtension));
  // What a page still asks for as it is left can end after DevTools let go of it.
  const leaving = result.replies.notRead.filter(item => item.reason.startsWith('the page was left')).map(item => item.operation);
  if (onX) for (const operation of leaving) if ((counted[operation] || 0) < byExtension[operation]) counted[operation] = (counted[operation] || 0) + 1;
  assert.deepEqual(byExtension, counted, 'the extension’s own count is off');
  assert.ok(finished, 'the panel’s answer did not arrive');
  assert.deepEqual(result.health.ownFaults, [], 'the test itself failed somewhere');
  assert.equal(result.marks.gone, 0, 'the mark on <html> is back wherever X cleared it');
  if (onX) assert.equal(result.replies.notRead.length, leaving.length, 'replies were not read');
  else {
    const { replies, labels, pictures, documents, marks } = result;
    const around = 'made around the script (worker or frame of the page)', without = 'made by a page without the test’s script';
    assert.deepEqual(Object.fromEntries(replies.notRead.map(item => [item.operation, item.reason])), { Visitor: without, SignIn: without, FromWorker: around, FromFrame: around }, 'only these may be missed');
    assert.deepEqual([documents.withScript, documents.without], [1, 2]);
    assert.deepEqual([marks.pages, marks.clearedOn, marks.otherRoot], [1, 1, 0]);
    assert.deepEqual(replies.failed.map(item => item.operation).sort(), ['TweetDetail', 'UserByScreenName']);
    assert.equal(labels.missed.length, 0, 'every known form of label is understood');
    assert.ok(Object.keys(labels.otherFields).some(name => name.includes('new_adult_warning')), 'an unknown form is reported');
    assert.deepEqual(Object.fromEntries(Object.entries(pictures.labelled).map(([origin, row]) => [origin, row.pictures])), { post: 17, account: 4, source: 1 });
    assert.equal(pictures.labelled.post.beforeItEnteredThePage, 16, 'all but the picture in the page itself');
    assert.equal(pictures.labelled.account.beforeItEnteredThePage, 2, 'posts of the account flagged before');
    assert.equal(pictures.labelled.account.afterItWasDrawn, 2, 'posts of the accounts flagged later');
    assert.deepEqual(Object.keys(pictures.withoutData), ['post · media'], 'the picture without data is reported');
    assert.deepEqual([pictures.covers.label, pictures.covers['label, shown before'], pictures.covers.careful, pictures.covers['no data']], [19, 3, 3, 1], 'why pictures were covered');
    assert.deepEqual(result.careful, ['profile on', 'home off', 'search on', 'home off']);
    assert.equal(ticked, 'home search labelled post account media');
    if (late) {
      // A second run: its files are replaced, then its reload button is clicked.
      buildTest({ out: extension, port, token });
      const list = await open('chrome://extensions');
      // Without Developer mode, Chrome turns an unpacked extension off as it is reloaded.
      await until(list, `chrome.developerPrivate?.updateProfileConfiguration({ inDeveloperMode: true }).then(() => true)`, 8);
      await until(list, `(() => { const button = document.querySelector('extensions-manager').shadowRoot.querySelector('extensions-item-list').shadowRoot.querySelector('extensions-item').shadowRoot.querySelector('#dev-reload-button'); button.click(); return true; })()`, 8);
      const again = await find(own('start.html'));
      await chrome.send('Page.navigate', { url: own('panel.html') }, again);
      await sleep(1000);
      assert.deepEqual(await run(again, `[document.getElementById('finish').hidden, document.getElementById('done').hidden, document.querySelectorAll('.done').length]`), [false, true, 0], 'the checklist starts afresh');
      await click(again, '#yes');
      console.log('reloaded: the start page opens, the checklist is fresh |', await until(again, `document.getElementById('result').textContent.startsWith('Saved') && document.getElementById('result').textContent`, 8));
      panel = again;
      await chrome.send('Target.closeTarget', { targetId: targets.get(list).targetId });
    }
    // "Remove this test" takes the whole extension away, with its panel.
    await click(panel, '#remove');
    await sleep(2000);
    const left = (await chrome.send('Target.getTargets')).targetInfos.filter(target => target.url.startsWith(own('')));
    assert.deepEqual(left.map(target => target.type + ' ' + target.url), [], 'the test is gone');
  }
  console.log('\nThe label test works' + (onX ? ' on X, signed out.' : ': it reads what it should, and it reports what gets past it.'));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await chrome.close();
  silence();
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
