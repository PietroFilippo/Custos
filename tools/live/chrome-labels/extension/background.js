// Counts, on its own and without touching anything, every GraphQL request
// Chrome makes for X, whoever makes it (page, frame or worker), and passes
// these counts and the pages' notes to the receiver on this PC (run.mjs).
importScripts('scramble.js');
const receiver = 'http://127.0.0.1:0'; // both filled in by build.mjs
const token = '';
const xPages = ['*://x.com/*', '*://*.x.com/*', '*://twitter.com/*', '*://*.twitter.com/*'];

const awake = Math.random().toString(36).slice(2, 8); // this start of the background
let count = 0, queue = [], timer = null, sending = null;
function record(entry) {
  queue.push({ id: awake + '-' + (++count), ...entry });
  timer ??= setTimeout(flush, 400);
}

// What could not be delivered is kept and goes out with the next delivery.
// The answer given in the panel ends the test, once everything is delivered.
async function deliver() {
  const batch = queue;
  queue = [];
  const { unsent = [], answer } = await chrome.storage.local.get(['unsent', 'answer']);
  const entries = unsent.concat(batch);
  if (entries.length) {
    if (!await post('/entries', { entries })) return chrome.storage.local.set({ unsent: entries });
    if (unsent.length) await chrome.storage.local.remove('unsent');
  }
  if (answer === 'given' && !queue.length && await post('/finish', {})) await chrome.storage.local.set({ answer: 'delivered' });
}
function flush() {
  clearTimeout(timer);
  timer = null;
  return sending ??= deliver().finally(() => { sending = null; if (queue.length) timer ??= setTimeout(flush, 400); });
}
async function post(path, body) {
  try {
    const response = await fetch(receiver + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-custos-token': token }, body: JSON.stringify(body) });
    return response.ok ? await response.json() : null;
  } catch {
    return null; // the receiver is not running at the moment
  }
}
const retryEveryMinute = () => chrome.alarms.create('deliver', { periodInMinutes: 1 });
chrome.runtime.onStartup.addListener(retryEveryMinute);
chrome.alarms.onAlarm.addListener(() => flush());

// === The independent count ===
const isGraphql = url => /^\/(?:i\/api\/)?graphql\//.test(new URL(url).pathname);
for (const [stage, event] of [['begin', 'onBeforeRequest'], ['done', 'onCompleted'], ['error', 'onErrorOccurred']]) {
  chrome.webRequest[event].addListener(details => {
    if (details.method === 'OPTIONS' || !isGraphql(details.url)) return;
    const url = new URL(details.url);
    record({ kind: 'net', stage, at: details.timeStamp, request: details.requestId, operation: url.pathname.split('/').pop().slice(0, 60), url: custosScramble(url.href), host: url.hostname, method: details.method,
      type: details.type, tab: details.tabId, frame: details.frameId, document: details.documentId, lifecycle: details.documentLifecycle, initiator: details.initiator,
      status: details.statusCode, fromCache: details.fromCache, error: details.error });
  }, { urls: xPages });
}

// === The pages' notes, and the checklist in the side panel ===
const fresh = () => ({ hook: null, replies: 0, batches: {}, labelledPosts: 0, labelledPictures: 0, flaggedProfiles: 0 });
let progress = null;
const loaded = chrome.storage.session.get('progress').then(data => { progress = data.progress || fresh(); });
const pageOf = { HomeTimeline: 'home', SearchByRawQuery: 'search', TweetDetail: 'post' };
function follow(entry) {
  if (entry.kind === 'document') progress.hook = entry.hook;
  else if (entry.kind === 'reply' || entry.kind === 'embedded') {
    if (entry.kind === 'reply') progress.replies += 1;
    const page = pageOf[entry.operation] || entry.page;
    if (entry.posts) progress.batches[page] = (progress.batches[page] || 0) + 1;
    progress.labelledPosts += entry.labelledPosts;
    if (entry.flaggedAccounts && (entry.operation === 'UserByScreenName' || entry.page.startsWith('profile'))) progress.flaggedProfiles += 1;
  } else if (entry.kind === 'picture' && entry.label && entry.drawnAt) progress.labelledPictures += 1;
}
async function take(entries, sender) {
  await loaded;
  const { tab, documentId, frameId } = sender;
  for (const entry of entries) {
    record({ ...entry, tab: tab?.id, document: documentId, frame: frameId });
    follow(entry);
  }
  await chrome.storage.session.set({ progress });
}
async function finish({ worked, remark }) {
  record({ kind: 'finish', at: Date.now(), worked, remark: String(remark || '').slice(0, 1000) });
  await chrome.storage.local.set({ answer: 'given' });
  await flush(); // perhaps one under way, which read no answer yet
  await flush();
}
chrome.runtime.onMessage.addListener((message, sender, answer) => {
  if (message.entries) take(message.entries, sender).then(() => answer(true));
  else if (message.finish) finish(message.finish).then(() => answer(true));
  else if (message.awake) answer(true);
  return true;
});

// The toolbar button brings the checklist back.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.runtime.onInstalled.addListener(async () => {
  retryEveryMinute();
  await chrome.storage.local.remove('answer');
  // Pages of X that were open before do not have the test's scripts.
  const open = await chrome.tabs.query({ url: xPages });
  record({ kind: 'installed', at: Date.now(), browser: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0], version: chrome.runtime.getManifest().version, openBefore: open.map(tab => tab.id) });
  await chrome.storage.session.set({ progress: fresh() });
  if (chrome.runtime.getManifest().version_name !== 'self-test') chrome.tabs.create({ url: 'start.html' });
});
