// === State (in-memory; subset persisted) ===
const state = {
  rules: [],          // [{ id, domain, closeAfterSec, blockAfterClose, blockDurationSec, enabled }]
  accumSec: {},       // { [normalizedDomain]: accumulated active seconds }
  blocks: {},         // { [normalizedDomain]: { until: epochMs } }
  adultSites: { enabled: false, lockUntil: null, safeSearch: false },
  // Two tiers: 'labeled' hides only media X itself marks mature; 'model' adds
  // the on-device classifier. model implies labeled (enable and lock).
  xProtection: {
    labeled: { enabled: false, lockUntil: null },
    model: { enabled: false, lockUntil: null, sensitivity: 'balanced' },
    replaceText: false, // swap censored post text for a Catholic quote
    blockLike: false,   // prevent liking posts whose media is censored
    sacredArt: false,   // presentation only: cover hidden media with a painting instead of the blur
    groupMedia: false,  // hide all of a post's media when one item is hidden
    revealDailySec: 0,  // opt-in; shared across all X tabs
    revealPerPostSec: 3, // daily reveal time per post, 3-5 s
    revealLockUntil: null,
    safeMarksPerDay: 0, // "Not sensitive" marks allowed per day (0-5); 0 turns them off
    profile: null,      // see normalizeXProfile
  },
  focus: { tabId: null, domain: null, enteredAt: null, enteredMono: null }, // mirrored to storage.session
};

// What Chrome does another way: chrome/platform.js. Firefox has no such file.
const inChrome = globalThis.CustosChrome;

let closeTimer = null;
let stateReadyPromise = null;
let bootPromise = null;
let stateQueue = Promise.resolve();
let closeTimerGeneration = 0;
let xUserControls;
let stateLoaded = false;
let adultList = null, adultListError = null, adultListRetryMono = -Infinity;

// Browser notifications can overlap across awaits. Serialize timer/rule state,
// including settings messages, without putting media inference on this queue.
function enqueueStateChange(work) {
  const job = stateQueue.then(async () => {
    if (bootPromise) await bootPromise;
    // Settings and locks are saved as a whole: working on without having read
    // them would replace them with the defaults.
    if (!stateLoaded) throw new Error('Custos could not read its settings. Restart the browser.');
    return work();
  });
  stateQueue = job.catch(error => console.warn('[Custos] State update failed', error));
  return job;
}

// === Persistence ===
function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

const MAX_RULE_DURATION_SEC = 365 * 86400;

function sanitizeStoredRules(raw) {
  if (!Array.isArray(raw)) return [];
  const cleaned = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || typeof item.domain !== 'string') continue;
    const domain = normalizeRuleDomain(item.domain);
    const closeAfterSec = Math.round(Number(item.closeAfterSec));
    const blockDurationSec = Math.round(Number(item.blockDurationSec));
    if (!domain || !Number.isFinite(closeAfterSec) || !Number.isFinite(blockDurationSec)) continue;
    cleaned.push({
      id: typeof item.id === 'string' && item.id ? item.id : uuid(),
      domain,
      closeAfterSec: Math.min(MAX_RULE_DURATION_SEC, Math.max(1, closeAfterSec)),
      blockAfterClose: item.blockAfterClose === true,
      blockDurationSec: Math.min(MAX_RULE_DURATION_SEC, Math.max(1, blockDurationSec)),
      lockUnblock: item.lockUnblock === true,
      enabled: item.enabled !== false,
      disableLockedUntil: finiteOrNull(item.disableLockedUntil),
    });
  }
  return cleaned;
}

function sanitizeStoredAccum(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    const normalized = normalizeRuleDomain(key);
    const seconds = Number(value);
    if (normalized && Number.isFinite(seconds) && seconds >= 0) out[normalized] = seconds;
  }
  return out;
}

function sanitizeStoredBlocks(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    const normalized = normalizeRuleDomain(key);
    if (normalized && value && typeof value === 'object' && Number.isFinite(value.until)) {
      out[normalized] = { until: value.until };
    }
  }
  return out;
}

async function mirrorSessionFocus() {
  if (!browser.storage?.session?.set) return;
  const payload = state.focus.domain && state.focus.enteredAt != null
    ? { tabId: state.focus.tabId, domain: state.focus.domain, enteredAt: state.focus.enteredAt }
    : null;
  await browser.storage.session.set({ focus: payload }).catch(() => {});
}

async function loadState() {
  const [data, sessionData] = await Promise.all([
    browser.storage.local.get(['rules', 'accumSec', 'blocks', 'xProtection', 'xUserControls', 'adultSites', 'serverClock']),
    browser.storage?.session?.get ? browser.storage.session.get('focus').catch(() => ({})) : Promise.resolve({}),
  ]);
  // A server time seen before a restart, aged by the device clock until a
  // fresh response arrives.
  const savedClock = data.serverClock;
  xUserControls = TabCloserXUserControls.normalize(data.xUserControls);
  if (Number.isFinite(savedClock?.server) && Number.isFinite(savedClock?.wall)) {
    serverClock = { server: savedClock.server, wall: savedClock.wall, mono: null, doubt: savedClock.doubt > 0 ? savedClock.doubt : 0, hosts: [] };
  }
  const answers = earlyAnswers ?? [];
  earlyAnswers = null;
  for (const answer of answers) recordServerTime(...answer);
  state.rules = sanitizeStoredRules(data.rules);
  state.accumSec = sanitizeStoredAccum(data.accumSec);
  state.blocks = sanitizeStoredBlocks(data.blocks);
  const savedFocus = sessionData?.focus;
  if (savedFocus && typeof savedFocus.domain === 'string' && Number.isFinite(savedFocus.enteredAt)) {
    state.focus = {
      tabId: Number.isInteger(savedFocus.tabId) ? savedFocus.tabId : null,
      domain: normalizeRuleDomain(savedFocus.domain) || null,
      enteredAt: savedFocus.enteredAt,
      enteredMono: null,
    };
  }
  state.adultSites = {
    enabled: data.adultSites?.enabled === true,
    lockUntil: finiteOrNull(data.adultSites?.lockUntil),
    safeSearch: data.adultSites?.safeSearch === true,
  };
  const raw = data.xProtection ?? {};
  // Migrate the legacy single-toggle shape { enabled, disableLockedUntil }.
  const legacyEnabled = raw.enabled === true;
  const legacyLock = finiteOrNull(raw.disableLockedUntil);
  state.xProtection = {
    labeled: {
      enabled: raw.labeled?.enabled === true || legacyEnabled,
      lockUntil: finiteOrNull(raw.labeled?.lockUntil) ?? legacyLock,
    },
    model: {
      enabled: raw.model?.enabled === true || legacyEnabled,
      lockUntil: finiteOrNull(raw.model?.lockUntil) ?? legacyLock,
      sensitivity: ownKey(SENSITIVITY_RANK, raw.model?.sensitivity) ? raw.model.sensitivity : 'balanced',
    },
    replaceText: raw.replaceText === true,
    blockLike: raw.blockLike === true,
    sacredArt: raw.sacredArt === true,
    groupMedia: raw.groupMedia === true,
    revealDailySec: Number.isInteger(raw.revealDailySec) ? Math.max(0, Math.min(TabCloserXUserControls.MAX_DAILY_SEC, raw.revealDailySec)) : 0,
    revealLockUntil: finiteOrNull(raw.revealLockUntil),
    revealPerPostSec: TabCloserXUserControls.postLimitSec(raw.revealPerPostSec),
    safeMarksPerDay: TabCloserXUserControls.safeMarksPerDay(raw.safeMarksPerDay),
    profile: normalizeXProfile(raw.profile),
  };
  // Obsolete learning data is optional cleanup and must never abort startup.
  browser.storage.local.remove(['xSensitiveTweetCache', 'xRestrictedAuthorCache']).catch(() => {});
}

// Higher rank censors more; loosening is refused while the model tier is locked.
const SENSITIVITY_RANK = { lenient: 0, balanced: 1, strict: 2 };
// Enum lookups accept own keys only: "constructor" or "__proto__" would
// otherwise pass validation and compare as NaN, slipping past lock checks.
const ownKey = (table, key) => typeof key === 'string' && Object.hasOwn(table, key);

// Profile protection works from account flags kept only in the X page's
// memory. Image scope applies to pictures and banners; names and reply
// collapse only ever apply to flagged accounts.
const PROFILE_IMAGE_RANK = { off: 0, flagged: 1, everyone: 2 };
const PROFILE_SWITCHES = ['avatars', 'banners', 'markers', 'names', 'collapse'];
function normalizeXProfile(raw) {
  return {
    images: ownKey(PROFILE_IMAGE_RANK, raw?.images) ? raw.images : 'off',
    avatars: raw?.avatars !== false,
    banners: raw?.banners !== false,
    markers: raw?.markers === true,
    names: raw?.names === true,
    alias: raw?.alias === 'plain' ? 'plain' : 'virtue',
    collapse: raw?.collapse === true,
  };
}
function xProfileActive() {
  const profile = state.xProtection.profile;
  return !!profile && ((profile.images !== 'off' && (profile.avatars || profile.banners)) || profile.names || profile.collapse);
}

const xContentScriptVersion = 'media-controls-v2';
const xTabUrlPatterns = [
  '*://x.com/*',
  '*://*.x.com/*',
  '*://twitter.com/*',
  '*://*.twitter.com/*',
];
const xContentStyleFiles = ['x-protection-v3.css'];
const xContentScriptFiles = [
  'common.js',
  'x-metadata.js',
  'x-verdict.js',
  'x-media-utils.js',
  'sacred-art-list.js',
  'catholic-quotes.js',
  'x-protection-v2.js',
  'x-interactions.js',
  'x-profile-protection.js',
];

async function persist() {
  const payload = {
    rules: state.rules,
    accumSec: state.accumSec,
    blocks: state.blocks,
    xProtection: state.xProtection,
    adultSites: state.adultSites,
  };
  if (serverClock) payload.serverClock = storedServerClock();
  await browser.storage.local.set(payload);
  await updateRules();
}

// Firefox asks onNavigation() about every page instead.
const updateRules = async () => inChrome?.setRules(state, trustedNow());

// === Trusted time ===
// Locks, cooldowns, and the reveal day must not end early because the system
// clock was moved forward, nor be created in the past if the clock was moved
// backward. Servers' Date headers give an independent clock.
const MIN_REAL_SERVER_EPOCH = Date.UTC(2025, 0, 1);
const SLOW_CLOCK_MS = 24 * 60 * 60 * 1000;
// `mono` is null from a start of this page until a website has given the time.
// `hosts` are the websites that agree on it, up to three. `doubt` is set while
// one alone says that the system clock is ahead: by how much.
let serverClock = null; // { server, wall, mono, doubt, hosts }
let pendingClockJump = null; // { server, host, mono }
const monotonic = () => (typeof performance === 'object' ? performance.now() : null);

function serverClockEstimate() {
  if (!serverClock) return null;
  const mono = monotonic();
  const elapsed = serverClock.mono != null && mono != null
    ? mono - serverClock.mono
    : Date.now() - serverClock.wall;
  return Math.round(serverClock.server + Math.max(0, elapsed));
}

// The system clock, put right by the servers': never more than a minute ahead
// of them, and moved up to them when it is slow (a wrong time zone or date), or
// locks and cooldowns would outlast what was asked.
const nearEstimate = estimate => Math.min(Math.max(Date.now(), estimate), estimate + 60000);

// The clock of this page stands still while a phone sleeps, or a computer that
// does not run Windows. For cooldowns, what the system clock has counted since
// the last answer then counts too, as it does after a start of this page. Locks
// wait for a website.
const clockStopsInSleep = !/Windows/.test(navigator.userAgent);
function trustedNow() {
  if (!serverClock) return Date.now();
  const estimate = serverClockEstimate();
  return nearEstimate(clockStopsInSleep ? Math.max(estimate, serverClock.server + Date.now() - serverClock.wall) : estimate);
}

// Two servers could share a wrong date, which must not end a long lock. Where
// they put the system clock more than a day behind, a third one has to agree.
const farBehind = () => serverClock.hosts.length < 3 && serverClockEstimate() > Date.now() + SLOW_CLOCK_MS;

// What locks and "Not sensitive" marks go by. After a start of this page only
// the system clock tells how long it was away, and that may have been moved.
// Until a website gives the time again, they stay as they were at the last time
// known. Cooldowns go by trustedNow(): they are short, and the blocked site
// itself gives the time.
function lockNow() {
  const now = trustedNow();
  if (!serverClock) return now;
  if (serverClock.mono == null) return Math.min(now, serverClock.server);
  return farBehind() ? Date.now() + SLOW_CLOCK_MS : nearEstimate(serverClockEstimate());
}

// The day that the daily allowances count for. The system clock has no say in
// it: set back, it would offer those of past days, and set ahead, tomorrow's.
function dayNow() {
  if (!serverClock) return Date.now();
  return serverClock.mono == null ? serverClock.server : serverClockEstimate();
}

// Anchor newly created deadlines (locks, cooldowns, marks, reveal holds) at or
// above network time so a backward OS clock shift cannot create already-expired
// locks, while never exceeding trustedNow() slack when the OS clock is ahead.
// Before a website has confirmed it, the estimate may run ahead by as much as
// the clock was slow before it was set right, so only the last time known counts.
// While one website alone calls the clock fast, it may itself be slow: nothing
// made now may be over as soon as the next one answers. A day too long at most.
function trustedDeadlineNow() {
  if (!serverClock) return Date.now();
  const unconfirmed = serverClock.mono == null;
  const now = unconfirmed ? Math.min(trustedNow(), Date.now() + SLOW_CLOCK_MS) : trustedNow();
  return Math.max(now, (unconfirmed ? serverClock.server : serverClockEstimate()) + Math.min(serverClock.doubt, SLOW_CLOCK_MS));
}

let savedServerClock = { mono: -Infinity, ahead: 0, doubt: 0 }; // when it was saved, and how far ahead the system clock was
const storedServerClock = () => ({ server: serverClock.server, wall: serverClock.wall, doubt: serverClock.doubt });
function saveServerClock() {
  browser.storage.local.set({ serverClock: storedServerClock() }).catch(() => {});
}
// The answer that wakes this page arrives before the last time known has been
// read. It waits for that, and is then judged like any other.
let earlyAnswers = [];
function recordServerTime(details, monoNow = monotonic(), wallNow = Date.now()) {
  if (details.fromCache) return;
  if (earlyAnswers) {
    if (earlyAnswers.length < 20) earlyAnswers.push([details, monoNow, wallNow]);
    return;
  }
  const header = name => details.responseHeaders?.find(item => item.name.toLowerCase() === name)?.value;
  if (serverClock?.mono != null && monoNow != null && !serverClock.doubt && !farBehind()) {
    const monoElapsed = monoNow - serverClock.mono;
    const wallElapsed = wallNow - serverClock.wall;
    const wakeOrJump = Math.abs(wallElapsed - monoElapsed) > 60000;
    if (!wakeOrJump && monoElapsed < 60000) return;
  }
  const server = Date.parse(header('date') || '');
  if (!Number.isFinite(server)) return;
  if (wallNow >= MIN_REAL_SERVER_EPOCH && server < MIN_REAL_SERVER_EPOCH) return;

  let host = '';
  try { host = new URL(details.url).hostname.toLowerCase(); } catch {}
  const expected = serverClockEstimate() ?? wallNow;
  const unconfirmed = serverClock != null && serverClock.mono == null;
  const near = time => Math.abs(server - time) <= 120000;
  const heldAt = lockNow();
  const before = trustedNow();
  // A copy from a shared cache carries the present time or the date it was made
  // on, and its age does not tell which. It proves the system clock right when it
  // says the same. Otherwise it is only known to be that late, or later.
  if (Number(header('age')) > 60 && !near(expected + (serverClock?.doubt ?? 0))) {
    if (!unconfirmed || server <= serverClock.server || server >= expected) return;
    serverClock = { ...serverClock, server, wall: serverClock.wall + server - serverClock.server };
    releaseDueMarks(heldAt);
    saveServerClock();
    return;
  }
  let doubt = 0;
  let hosts = [host];
  if (near(expected)) {
    hosts = [...new Set([...(serverClock?.hosts ?? []), host])].slice(0, 3);
    // A second host that says the same settles it.
    if (serverClock?.doubt && hosts.length < 2) doubt = expected + serverClock.doubt - server;
    pendingClockJump = null;
  } else if (serverClock?.doubt && near(expected + serverClock.doubt)) {
    // The system clock was right, and the host that said otherwise was slow.
    pendingClockJump = null;
  } else if (unconfirmed && server < expected && server >= serverClock.server - 120000) {
    // After a start one host is enough for a time between the last one known and
    // the system clock's: taking it can only make locks last longer.
    doubt = expected + serverClock.doubt - server;
    pendingClockJump = null;
  } else {
    // Require a second distinct host to corroborate large forward or backward
    // jumps (protects against a single rogue server while recovering after OS sleep).
    if (pendingClockJump && host && pendingClockJump.host && host !== pendingClockJump.host) {
      const pendingElapsed = pendingClockJump.mono != null && monoNow != null
        ? Math.max(0, monoNow - pendingClockJump.mono)
        : 0;
      if (Math.abs(server - (pendingClockJump.server + pendingElapsed)) <= 120000) {
        hosts = [pendingClockJump.host, host];
        pendingClockJump = null;
      } else {
        pendingClockJump = { server, host, mono: monoNow };
        return;
      }
    } else {
      pendingClockJump = { server, host, mono: monoNow };
      return;
    }
  }

  serverClock = { server, wall: wallNow, mono: monoNow, doubt, hosts };
  releaseDueMarks(heldAt);
  // The system clock had been set ahead: a cooldown that seemed to be over goes
  // on, and its site may be open already.
  if (before - trustedNow() > 60000) enqueueStateChange(handleFocusChange);
  if (inChrome) enqueueStateChange(updateRules);
  const ahead = wallNow - server;
  if (monoNow == null || monoNow - savedServerClock.mono > 600000 || Math.abs(ahead - savedServerClock.ahead) > 60000 || !doubt !== !savedServerClock.doubt) {
    savedServerClock = { mono: monoNow ?? 0, ahead, doubt };
    saveServerClock();
  }
}
// Chrome tells only at the later event that an answer comes from its cache.
browser.webRequest[inChrome ? 'onResponseStarted' : 'onHeadersReceived']?.addListener(details => recordServerTime(details),
  { urls: ['https://*/*'], types: ['main_frame', 'sub_frame', 'xmlhttprequest'] }, ['responseHeaders']);

function isLockActive(until) {
  return Number.isFinite(until) && until > lockNow();
}

// For refusals.
function lockedUntil(until) {
  setTrustedNow(trustedNow());
  return lockedUntilText(until);
}

// One validator for every lock: whole minutes, never overflowing to a value
// that isLockActive would treat as "no lock".
const MAX_LOCK_UNTIL = 8640000000000000;
function lockDeadline(durationSec) {
  const seconds = Math.round(Number(durationSec));
  if (!Number.isFinite(seconds) || seconds < 60) return null;
  const until = Math.round(trustedDeadlineNow() + seconds * 1000);
  return Number.isSafeInteger(until) && until <= MAX_LOCK_UNTIL ? until : null;
}

async function notifyXProtection() {
  const tabs = await browser.tabs.query({});
  await Promise.all(tabs.map(tab => browser.tabs.sendMessage(tab.id, {
    type: 'xProtectionChanged',
    xProtection: state.xProtection,
  }).catch(() => {})));
}

// === X content-script lifecycle ===
async function ensureXContentScriptInTab(tab) {
  if (!Number.isInteger(tab?.id)) return;

  try {
    const response = await browser.tabs.sendMessage(tab.id, { type: 'tabCloserProtectionPing' });
    if (response?.version === xContentScriptVersion) return;
  } catch {
    // Expected after an extension reload: Firefox removes the old content
    // script realm but does not reload an already-open single-page app.
  }

  try {
    await browser.scripting.insertCSS({
      target: { tabId: tab.id },
      files: xContentStyleFiles,
    });
    await browser.scripting.executeScript({
      target: { tabId: tab.id },
      files: xContentScriptFiles,
    });
    console.debug('[Custos DEBUG lifecycle-v1]', JSON.stringify({
      event: 'existing-tab-restored',
      tabId: tab.id,
      version: xContentScriptVersion,
    }));
  } catch (error) {
    console.warn('[Custos] Could not restore X protection in an existing tab', {
      tabId: tab.id,
      error: String(error?.message || error),
    });
  }
}

async function ensureExistingXTabsProtected() {
  let tabs;
  try {
    tabs = await browser.tabs.query({ url: xTabUrlPatterns });
  } catch (error) {
    console.warn('[Custos] Could not find existing X tabs for protection restoration', {
      error: String(error?.message || error),
    });
    return;
  }
  await Promise.all(tabs.map(ensureXContentScriptInTab));
}

// This page starts again after every idle half minute, mostly for tabs that
// are not X. Only an X page in view will need the classifier right away;
// otherwise the first picture starts it.
async function warmUpForVisibleXTab() {
  if (!state.xProtection.model.enabled) return;
  const visible = await browser.tabs.query({ active: true, url: xTabUrlPatterns }).catch(() => []);
  if (visible.length) TabCloserClassifier.warmUp();
}

// === Lookups ===
function findRule(host) {
  return ruleForHost(state.rules, host);
}

async function loadAdultList({ force = false } = {}) {
  const monoNow = monotonic();
  if (!force && !adultList && adultListError && monoNow != null && monoNow < adultListRetryMono) {
    return false;
  }
  try {
    adultList = await TabCloserAdultSites.load();
    adultListError = null;
    adultListRetryMono = -Infinity;
    return true;
  } catch (error) {
    adultListError = error.message;
    adultListRetryMono = (monoNow ?? 0) + 5000;
    return false;
  }
}

function adultSiteDomain(url) {
  return state.adultSites.enabled && adultList ? TabCloserAdultSites.match(url, adultList.domains) : null;
}
function adultBlockedUrl(domain) {
  return browser.runtime.getURL('blocked.html?reason=adult&domain=' + encodeURIComponent(domain));
}
async function enforceAdultSites() {
  if (!state.adultSites.enabled) return;
  const tabs = await browser.tabs.query({});
  await Promise.all(tabs.map(tab => {
    const domain = adultSiteDomain(tab.url);
    return domain ? sendTab(tab, adultBlockedUrl(domain)) : null;
  }));
}

// SafeSearch: search engines always get their strictest filter parameter,
// including image and video search. Returns a redirect URL, or null when the
// request already asks for it. DuckDuckGo's HTML and Lite versions post the
// query in the form body, so it is carried into the redirect URL.
const safeSearchRules = [
  { host: /^(?:(?:www|images|m|encrypted)\.)?google\.(?:com|[a-z]{2,3}|com?\.[a-z]{2})$/, path: /^\/search\/?$/, key: 'safe', value: 'active' },
  { host: /^(?:(?:www|m|cn)\.)?bing\.com$/, path: /^\/(?:images\/|videos\/)?search\/?$/, key: 'adlt', value: 'strict' },
  { host: /^(?:(?:www|start|html|lite)\.)?duckduckgo\.com$/, path: /^\/(?:html\/?|lite\/?)?$/, key: 'kp', value: '1', needsQuery: true },
  { host: /^search\.brave\.com$/, path: /^\/(?:search|images|videos|news)\/?$/, key: 'safesearch', value: 'strict' },
];
function safeSearchUrl(value, formData) {
  let url;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname.toLowerCase();
  const pathname = url.pathname.toLowerCase();
  const rule = safeSearchRules.find(candidate => candidate.host.test(host) && candidate.path.test(pathname));
  if (!rule) return null;
  if (rule.needsQuery && !url.searchParams.has('q')) {
    const postedQuery = formData?.q?.[0];
    if (typeof postedQuery !== 'string' || !postedQuery) return null;
    url.searchParams.set('q', postedQuery);
  } else {
    // Reject duplicate query parameters such as ?safe=active&safe=off where a
    // backend may honor the last value while .get() only inspects the first.
    const values = url.searchParams.getAll(rule.key);
    if (values.length === 1 && values[0] === rule.value) return null;
  }
  url.searchParams.set(rule.key, rule.value);
  return url.href;
}

function checkSiteBlockSync(details) {
  let hasBlocks = false;
  for (const _ in state.blocks) { hasBlocks = true; break; }
  if (!hasBlocks) return null;
  const host = hostFromUrl(details.url);
  if (!host) return null;
  const blk = findBlock(host);
  if (!blk) return null;
  if (details.type === 'sub_frame') return { cancel: true };
  return {
    redirectUrl: browser.runtime.getURL(
      `blocked.html?domain=${encodeURIComponent(blk.key)}&until=${blk.block.until}`
    ),
  };
}

function checkAdultAndSafeSearchSync(details) {
  const domain = adultSiteDomain(details.url);
  if (domain) return details.type === 'sub_frame' ? { cancel: true } : { redirectUrl: adultBlockedUrl(domain) };
  const safeSearch = state.adultSites.safeSearch && details.type === 'main_frame' ? safeSearchUrl(details.url, details.requestBody?.formData) : null;
  return safeSearch ? { redirectUrl: safeSearch } : {};
}

// Firefox holds navigation while the event page loads its bundled list. Do not
// enqueue this on stateQueue or wait for X tab restoration: once state (and,
// if enabled, the list) are in memory, return synchronously without allocating
// a Promise on every frame load.
const onNavigation = details => {
  // "x.com." is "x.com": load the canonical host so no protection is skipped.
  if (details.type === 'main_frame') {
    try {
      const url = new URL(details.url);
      if (url.hostname.endsWith('.')) {
        const stripped = url.hostname.replace(/\.+$/, '');
        if (stripped && stripped !== url.hostname) {
          url.hostname = stripped;
          return { redirectUrl: url.href };
        }
      }
    } catch {}
  }
  if (stateLoaded) {
    const siteBlocked = checkSiteBlockSync(details);
    if (siteBlocked) return siteBlocked;
    if (!state.adultSites.enabled) return {};
    if (adultList) return checkAdultAndSafeSearchSync(details);
  }
  return (async () => {
    if (stateReadyPromise) await stateReadyPromise;
    else if (bootPromise) await bootPromise;
    const siteBlocked = checkSiteBlockSync(details);
    if (siteBlocked) return siteBlocked;
    if (!state.adultSites.enabled) return {};
    if (adultList) return checkAdultAndSafeSearchSync(details);
    // A broken installed list must not silently disable an active locked policy.
    if (!await loadAdultList()) return details.type === 'sub_frame'
      ? { cancel: true } : { redirectUrl: adultBlockedUrl(hostFromUrl(details.url) || '') + '&unavailable=1' };
    return checkAdultAndSafeSearchSync(details);
  })();
};
if (!inChrome) {
  browser.webRequest.onBeforeRequest.addListener(onNavigation,
    { urls: ['http://*/*', 'https://*/*'], types: ['main_frame', 'sub_frame'] }, ['blocking', 'requestBody']);
}

function findBlock(host) {
  return activeBlockForHost(state.blocks, host, trustedNow());
}

// === Leaving pages ===
// A page with something half written asks "Leave page?". Firefox waits for the
// answer, all timers would wait with it, and "Stay" would get around a limit.
// The page still hears that it is left, so it can save a draft.
function leaveUnasked() {
  const own = window.onbeforeunload;
  if (own) window.onbeforeunload = event => { own.call(window, event); };
  addEventListener('beforeunload', event => {
    Object.defineProperties(event, { preventDefault: { value() {}, configurable: true }, returnValue: { value: '', writable: true, configurable: true } });
  }, true);
}

function within(ms, promise) {
  let timer;
  return Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms); })])
    .catch(() => {}).finally(() => clearTimeout(timer));
}

// Neither a page that hangs nor one that asks all the same holds up the rest.
async function leavePages(tabs, leave) {
  await Promise.all(tabs.filter(tab => !tab.discarded).map(tab => within(500, browser.scripting.executeScript({
    target: { tabId: tab.id, allFrames: true }, func: inChrome?.leaveUnasked ?? leaveUnasked, injectImmediately: true, world: 'MAIN',
  }))));
  await within(2000, leave());
}

const sendTab = (tab, url) => leavePages([tab], () => browser.tabs.update(tab.id, { url }));

// === Focus / active tab ===
// Firefox for Android has no windows to ask, and calls the tab selected last
// active whether it is on the screen or not: not under its home screen or its
// list of tabs, and not while another app is in front. A page that another app
// opened it never calls active at all. The pages themselves know, and from the
// first time they are asked, they tell when it changes. Add-ons that keep videos
// playing in the background hide that event from pages; the window hears it first.
function tellVisibility() {
  if (!globalThis.custosTellsVisibility) {
    globalThis.custosTellsVisibility = true;
    const tell = () => browser.runtime.sendMessage({ type: 'pageVisibility' }).catch(() => {});
    addEventListener('visibilitychange', tell, true);
    addEventListener('resize', tell, { once: true });
  }
  return { visible: document.visibilityState === 'visible', width: outerWidth };
}

async function isOnScreen(tab) {
  try {
    const [{ result }] = await browser.scripting.executeScript({ target: { tabId: tab.id }, func: tellVisibility, injectImmediately: true });
    // A page that has not been shown yet says it is visible, but has no size.
    return result.visible && (tab.active || result.width > 0);
  } catch {
    return tab.active; // one that cannot be asked, like Reader View
  }
}

async function getActiveTab() {
  try {
    if (browser.windows?.getLastFocused) {
      const win = await browser.windows.getLastFocused();
      if (!win || !win.focused) return null; // user not in any browser window
      const tabs = await browser.tabs.query({ active: true, windowId: win.id });
      return tabs[0] ?? null;
    }
    const tabs = (await browser.tabs.query({})).sort((a, b) => b.active - a.active);
    for (const tab of tabs) {
      const host = hostFromUrl(tab.url || '');
      if (host && (findRule(host) || findBlock(host) || adultSiteDomain(tab.url)) && await isOnScreen(tab)) return tab;
    }
    return null;
  } catch {
    return null;
  }
}

async function clearCloseTimer() {
  closeTimerGeneration += 1;
  if (closeTimer) {
    clearTimeout(closeTimer);
    closeTimer = null;
  }
  await Promise.all([
    browser.alarms.clear('autoclose').catch(() => {}),
    browser.alarms.clear('commit').catch(() => {}),
  ]);
}

async function scheduleClose(remainingSec) {
  await clearCloseTimer();
  const generation = closeTimerGeneration;
  const ms = Math.min(2147483647, Math.max(0, remainingSec * 1000));
  closeTimer = setTimeout(() => enqueueStateChange(() => {
    if (generation === closeTimerGeneration) return fireClose();
  }), ms);
  // Periodic safety commit only while a tracked site is actively focused so
  // idle sessions let the MV3 event page suspend cleanly.
  browser.alarms.create('commit', { periodInMinutes: 0.5 });
  // Always keep a backup alarm in case the MV3 event page unloads even when
  // remainingSec < 30 (Firefox MV3 enforces 0.5 min minimum delay).
  browser.alarms.create('autoclose', { delayInMinutes: Math.max(inChrome?.shortestAlarmMin ?? 0.5, remainingSec / 60) });
}

// While a site is counted, its time is saved every 30 seconds. A stretch much
// longer than that is time the computer slept, or a change of its clock, and
// not time somebody spent on the site. On a phone it is time that Firefox was
// not in front: a page that cannot be asked, like Reader View, does not tell.
const longestStretchSec = browser.windows ? 90 : 40;

function focusElapsedSec() {
  if (!state.focus.domain || state.focus.enteredAt == null) return 0;
  const mono = monotonic();
  const elapsedMs = state.focus.enteredMono != null && mono != null
    ? mono - state.focus.enteredMono : Date.now() - state.focus.enteredAt;
  return Math.min(longestStretchSec, Math.max(0, elapsedMs / 1000));
}

async function commitFocusElapsed() {
  if (state.focus.domain && state.focus.enteredAt != null) {
    const elapsed = focusElapsedSec();
    state.accumSec[state.focus.domain] =
      (state.accumSec[state.focus.domain] ?? 0) + elapsed;
    state.focus.enteredAt = Date.now();
    state.focus.enteredMono = monotonic();
    await mirrorSessionFocus();
    return elapsed > 0;
  }
  return false;
}

async function fireClose() {
  // A backup alarm may already be queued when the user resets or switches
  // sites. Recheck the live focus and remaining time before closing anything.
  await handleFocusChange();
}

async function triggerAutoClose(domainKey, shownTabId) {
  const rule = state.rules.find(r => r.enabled && normalizeRuleDomain(r.domain) === domainKey);
  if (!rule) {
    await persist();
    return;
  }
  if (rule.blockAfterClose) {
    state.blocks[domainKey] = { until: trustedDeadlineNow() + rule.blockDurationSec * 1000 };
  }
  state.accumSec[domainKey] = 0;
  await persist();

  // Close every tab whose host matches the rule (any window). On Android the
  // one in front shows the block page instead: closing the last tab freezes
  // Firefox there (bug 1814148).
  const tabs = (await browser.tabs.query({})).filter(tab => hostMatches(hostFromUrl(tab.url || ''), rule.domain));
  const kept = browser.windows ? [] : tabs.filter(tab => tab.active || tab.id === shownTabId);
  const closing = tabs.filter(tab => !kept.includes(tab));
  const ids = closing.map(tab => tab.id);
  if (ids.length) await leavePages(closing, () => browser.tabs.remove(ids));
  if (browser.windows) return;
  // Pages that other apps opened stay, though Firefox says it closed them.
  const left = (await browser.tabs.query({})).filter(tab => ids.includes(tab.id));
  const url = browser.runtime.getURL(`blocked.html?domain=${encodeURIComponent(domainKey)}&until=${state.blocks[domainKey]?.until ?? 0}`);
  await Promise.all([...kept, ...left].map(tab => sendTab(tab, url)));
}

// "Close this tab" on the block page. Firefox for Android gets an empty tab
// where that was the last one, and would freeze otherwise. It does not call a
// tab active whose page Android had ended meanwhile, so only what is left counts.
async function closeBlockedTab({ tab, url }) {
  if (!Number.isInteger(tab?.id) || url?.split(/[?#]/)[0] !== browser.runtime.getURL('blocked.html')) return;
  await browser.tabs.remove(tab.id).catch(() => {});
  if (browser.windows) return;
  await new Promise(resolve => { setTimeout(resolve, 1500); });
  const left = await browser.tabs.query({});
  if (!left.some(other => other.active || other.id === tab.id)) await browser.tabs.create({}).catch(() => {});
}

async function handleFocusChange() {
  const dirty = await commitFocusElapsed();
  state.focus = { tabId: null, domain: null, enteredAt: null, enteredMono: null };
  await clearCloseTimer();

  const tab = await getActiveTab();
  const host = tab?.url ? hostFromUrl(tab.url) : null;

  // If currently focused tab is a blocked host, redirect immediately.
  if (host && tab) {
    const adultDomain = adultSiteDomain(tab.url);
    if (adultDomain) {
      await sendTab(tab, adultBlockedUrl(adultDomain));
      state.focus = { tabId: null, domain: null, enteredAt: null, enteredMono: null };
      await mirrorSessionFocus();
      if (dirty) await persist();
      return;
    }
    const blk = findBlock(host);
    const onExtensionPage = tab.url?.startsWith(browser.runtime.getURL(''));
    if (blk && trustedNow() < blk.block.until && !onExtensionPage) {
      const url = browser.runtime.getURL(
        `blocked.html?domain=${encodeURIComponent(blk.key)}&until=${blk.block.until}`
      );
      await sendTab(tab, url);
      state.focus = { tabId: null, domain: null, enteredAt: null, enteredMono: null };
      await mirrorSessionFocus();
      if (dirty) await persist();
      return;
    }
  }

  const rule = host ? findRule(host) : null;
  if (rule && tab) {
    const key = normalizeRuleDomain(rule.domain);
    const accum = state.accumSec[key] ?? 0;
    const remaining = rule.closeAfterSec - accum;
    if (remaining <= 0) {
      state.focus = { tabId: null, domain: null, enteredAt: null, enteredMono: null };
      await mirrorSessionFocus();
      if (dirty) await persist();
      await triggerAutoClose(key, tab.id);
      // Closing the active tab can expose a different tracked site.
      await handleFocusChange();
      return;
    }
    state.focus = { tabId: tab.id, domain: key, enteredAt: Date.now(), enteredMono: monotonic() };
    await mirrorSessionFocus();
    await scheduleClose(remaining);
  } else {
    state.focus = { tabId: null, domain: null, enteredAt: null, enteredMono: null };
    await mirrorSessionFocus();
  }
  if (dirty) await persist();
}

// === Event listeners ===
browser.tabs.onActivated.addListener(() => enqueueStateChange(handleFocusChange));
browser.windows?.onFocusChanged?.addListener(() => enqueueStateChange(handleFocusChange));
const onTabUpdated = (tabId, changeInfo, tab) => {
  if (changeInfo.url && (tab.active || !browser.windows)) return enqueueStateChange(handleFocusChange);
};
try {
  browser.tabs.onUpdated.addListener(onTabUpdated, { properties: ['url'] });
} catch {
  browser.tabs.onUpdated.addListener(onTabUpdated);
}
browser.tabs.onRemoved.addListener(tabId => enqueueStateChange(async () => {
  if (state.focus.tabId === tabId) {
    await handleFocusChange();
  }
}));

browser.alarms.onAlarm.addListener(alarm => enqueueStateChange(async () => {
  if (alarm.name === 'autoclose') {
    await fireClose();
  } else if (alarm.name === 'siteRules') {
    await updateRules();
  } else if (alarm.name === 'xSafeMarks') {
    await notifyXControls();
    await scheduleSafeMarkAlarm();
  } else if (alarm.name === 'commit') {
    // Periodic safety commit so accumulated time isn't lost if event page unloads.
    if (state.focus.domain && state.focus.enteredAt != null) {
      // On a phone also in case the page could not tell that it left the screen.
      if (!browser.windows) return handleFocusChange();
      await commitFocusElapsed();
      await persist();
    }
  }
}));

// Block redirect on every navigation. In Chrome the rules come first, and this
// is for a page that opened all the same.
if (inChrome) browser.webNavigation.onBeforeNavigate.addListener(inChrome.noteAddress);
browser.webNavigation[inChrome ? 'onCommitted' : 'onBeforeNavigate'].addListener(details => enqueueStateChange(async () => {
  if (details.frameId !== 0) return; // only top-level
  const host = hostFromUrl(details.url);
  if (!host) return;
  const adultDomain = adultSiteDomain(details.url);
  if (adultDomain) {
    await browser.tabs.update(details.tabId, { url: adultBlockedUrl(adultDomain) }).catch(() => {});
    return;
  }
  const blk = findBlock(host);
  if (!blk) return;
  const url = browser.runtime.getURL(
    `blocked.html?domain=${encodeURIComponent(blk.key)}&until=${blk.block.until}`
  );
  try {
    await browser.tabs.update(details.tabId, { url });
  } catch {}
}));


// === X / Twitter sensitive-media metadata ===
const xMetadataDebugPrefix = '[Custos DEBUG metadata-v1]';

function focalTweetIdFromXGraphqlUrl(value) {
  try {
    const variables = JSON.parse(new URL(value).searchParams.get('variables') || '{}');
    const id = variables.focalTweetId || variables.tweetId || variables.restId;
    return id == null ? null : String(id);
  } catch {
    return null;
  }
}

function sendXMetadataDiagnostic(tabId, event, details = {}) {
  const diagnostic = { event, ...details };
  console.debug(xMetadataDebugPrefix, diagnostic);
  browser.tabs.sendMessage(tabId, {
    type: 'xSensitiveMediaDiagnostic',
    diagnostic,
  }).catch(() => {});
}

// Only operations that can carry tweet/media or account payloads are worth
// parsing; misses simply fall back to the poster classifier.
const xTweetOperationPattern = /Timeline|Tweet|Search|Bookmark|Media|Conversation|List|Detail|Likes|Explore|User|Follow|Retweeters|Favoriters|Community|Viewer|Post|Feed|Home|Notification|Thread|Profile|Quote|Repl|Hover|Card|Recommend|ForYou|Latest|Topic|Trend|Highlight|Spotlight/i;
const maxCapturedXGraphqlBytes = 8 * 1024 * 1024;

// How much X data each tab delivered and how many posts Custos recognized in
// it. A page that keeps receiving data with no recognizable posts means X
// changed its format; the live check (tools/live) reads these counts.
const xDataHealth = new Map();
function recordXDataHealth(tabId, source, payloads, tweets) {
  const entry = xDataHealth.get(tabId) || { graphql: 0, embedded: 0, payloads: 0, tweets: 0, lastAt: 0 };
  entry[source] += 1;
  entry.payloads += payloads;
  entry.tweets += tweets;
  entry.lastAt = Date.now();
  xDataHealth.set(tabId, entry);
  if (xDataHealth.size > 200) xDataHealth.delete(xDataHealth.keys().next().value);
}

// One pipeline for every X payload, whether it came from a GraphQL response
// or from data embedded in a server-rendered page. Returns the metadata for
// the page, or null when there is nothing to tell it.
function collectXPayloads(healthKey, payloads, { source, operation = null, focalTweetId = null, debug = false, capturedBytes = 0, tabId = null } = {}) {
  const labeledEnabled = state.xProtection.labeled.enabled;
  const profileActive = xProfileActive();
  if (!labeledEnabled && !profileActive) return null;
  const metadata = { urls: [], tweetIds: [], flaggedAuthorIds: [], mediaTweets: [], accounts: [], videoSourcesByTweetId: {}, videoSourcesByPoster: {} };
  const regionalTweetIds = [];
  let tweets = 0;
  for (const payload of payloads) {
    const bundle = TabCloserXMetadata.extractPayloadBundle(payload, {
      includeAccounts: profileActive,
      includeAgeVerification: debug,
    });
    if (labeledEnabled) {
      metadata.urls.push(...bundle.urls);
      metadata.tweetIds.push(...bundle.tweetIds);
      metadata.flaggedAuthorIds.push(...bundle.flaggedAuthorIds);
      metadata.mediaTweets.push(...bundle.mediaTweets);
      Object.assign(metadata.videoSourcesByTweetId, bundle.videoSources.byTweet);
      Object.assign(metadata.videoSourcesByPoster, bundle.videoSources.byPoster);
    }
    tweets += bundle.tweets;
    if (debug) regionalTweetIds.push(...bundle.ageVerificationTweetIds);
    // Account flags go only to this tab's page memory; nothing is stored.
    if (profileActive) {
      metadata.accounts.push(...bundle.accounts);
      metadata.viewerHandle ??= bundle.viewerHandle || undefined;
    }
  }
  metadata.urls = [...new Set(metadata.urls)];
  metadata.tweetIds = [...new Set(metadata.tweetIds)];
  metadata.flaggedAuthorIds = [...new Set(metadata.flaggedAuthorIds)];
  recordXDataHealth(healthKey, source, payloads.length, tweets);
  if (debug && Number.isInteger(tabId)) sendXMetadataDiagnostic(tabId, 'intercept-complete', {
    operation,
    focalTweetId,
    capturedBytes,
    extractedTweetIds: metadata.tweetIds,
    regionalTweetIds,
    deliveredTweetIds: metadata.tweetIds,
    extractedUrlCount: metadata.urls.length,
    directVideoSourceCount: Object.keys(metadata.videoSourcesByTweetId).length,
    signals: payloads[0] ? TabCloserXMetadata.summarizeSensitivitySignals(payloads[0], focalTweetId) : null,
  });
  const useful = metadata.urls.length || metadata.tweetIds.length || metadata.flaggedAuthorIds.length ||
    metadata.mediaTweets.length || metadata.accounts.length || metadata.viewerHandle ||
    Object.keys(metadata.videoSourcesByTweetId).length || Object.keys(metadata.videoSourcesByPoster).length;
  return useful ? { metadata, tweets } : { metadata: null, tweets };
}

// GraphQL responses go to the tab that asked for them. When Firefox names
// no tab (tabId -1) for a request an X page made, as for Zen's placeholder
// tab, every X tab gets the labels, which only ever add protection.
async function deliverXPayloads(tabId, payloads, options = {}) {
  const result = collectXPayloads(Number.isInteger(tabId) && tabId >= 0 ? tabId : 'worker', payloads, { ...options, tabId });
  if (!result?.metadata) return;
  const message = { type: 'xSensitiveMediaMetadata', metadata: result.metadata };
  if (Number.isInteger(tabId) && tabId >= 0) {
    await browser.tabs.sendMessage(tabId, message);
    return;
  }
  const tabs = await browser.tabs.query({ url: xTabUrlPatterns }).catch(() => []);
  await Promise.all(tabs.map(tab => browser.tabs.sendMessage(tab.id, message).catch(() => {})));
}

// Server-rendered data arrives while the page is still loading, when Firefox
// may not yet name the sender's tab; the metadata goes back in the reply.
async function handleXPagePayloads(msg, sender) {
  if (!isXPageUrl(sender?.url || sender?.tab?.url || '') || !Array.isArray(msg.scripts)) return { ok: false };
  const payloads = [];
  for (const text of msg.scripts.slice(0, 200)) {
    if (typeof text === 'string') payloads.push(...TabCloserXMetadata.extractEmbeddedPayloads(text));
  }
  if (!payloads.length) return { ok: true, payloads: 0, tweets: 0, metadata: null };
  const healthKey = Number.isInteger(sender?.tab?.id) ? sender.tab.id : 'page';
  const result = collectXPayloads(healthKey, payloads, { source: 'embedded' });
  return { ok: true, payloads: payloads.length, tweets: result?.tweets || 0, metadata: result?.metadata || null };
}

function observeXGraphqlResponse(details) {
  // A request without a tab still counts when an X page made it.
  if (details.method === 'OPTIONS') return; // api.x.com is cross-origin: skip CORS preflights
  if (details.tabId < 0 && !isXPageUrl(details.documentUrl || details.originUrl || '')) return;
  const path = new URL(details.url).pathname;
  // api.x.com/graphql/<id>/<Operation> (late-2026 client) and
  // x.com/i/api/graphql/<id>/<Operation> (earlier clients).
  if (!/\/graphql\//.test(path)) return;
  const operation = path.split('/').pop() || '';
  if (!xTweetOperationPattern.test(operation)) return;
  const focalTweetId = focalTweetIdFromXGraphqlUrl(details.url);
  const debug = /TweetDetail/i.test(operation);
  const profileActive = xProfileActive();
  // Before stored settings load, the defaults would say "off": read the
  // response anyway and decide once settings are known.
  if (stateLoaded && !state.xProtection.labeled.enabled && !profileActive) {
    if (debug) sendXMetadataDiagnostic(details.tabId, 'intercept-skipped', {
      operation,
      focalTweetId,
      reason: 'labeled-disabled',
      labeledEnabled: false,
      modelEnabled: state.xProtection.model.enabled,
    });
    return;
  }
  if (debug) sendXMetadataDiagnostic(details.tabId, 'intercept-start', { operation, focalTweetId });
  let filter;
  try {
    filter = browser.webRequest.filterResponseData(details.requestId);
  } catch (error) {
    if (debug) sendXMetadataDiagnostic(details.tabId, 'filter-error', {
      operation,
      focalTweetId,
      error: String(error?.message || error),
    });
    return;
  }
  const decoder = new TextDecoder();
  const responseChunks = [];
  let capturedBytes = 0;
  let captureEnabled = true;

  filter.ondata = event => {
    // Pass bytes through immediately; the pending overlay already prevents a
    // sensitive flash, so X must never wait on our parsing.
    filter.write(event.data);
    if (!captureEnabled) return;
    const byteLength = event.data?.byteLength || 0;
    if (capturedBytes + byteLength > maxCapturedXGraphqlBytes) {
      captureEnabled = false;
      responseChunks.length = 0;
      if (debug) sendXMetadataDiagnostic(details.tabId, 'capture-too-large', {
        operation,
        focalTweetId,
        capturedBytes: capturedBytes + byteLength,
        limit: maxCapturedXGraphqlBytes,
      });
      return;
    }
    capturedBytes += byteLength;
    responseChunks.push(decoder.decode(event.data, { stream: true }));
  };
  filter.onstop = async () => {
    filter.close();
    if (!captureEnabled) return;
    if (bootPromise) await bootPromise;
    if (!state.xProtection.labeled.enabled && !xProfileActive()) return;
    responseChunks.push(decoder.decode());
    try {
      const payloads = TabCloserXMetadata.parseGraphqlBody(responseChunks.join(''));
      if (!payloads.length) throw new Error('unreadable GraphQL response');
      await deliverXPayloads(details.tabId, payloads, { source: 'graphql', operation, focalTweetId, debug, capturedBytes });
    } catch (error) {
      if (debug) sendXMetadataDiagnostic(details.tabId, 'parse-error', {
        operation,
        focalTweetId,
        capturedBytes,
        error: String(error?.message || error),
      });
    }
  };
  filter.onerror = event => {
    // A failed stream is already disconnected by Firefox; calling disconnect again throws.
    if (debug) sendXMetadataDiagnostic(details.tabId, 'stream-error', {
      operation,
      focalTweetId,
      error: String(event?.error || 'response filter error'),
    });
  };
}

if (!inChrome) browser.webRequest.onBeforeRequest.addListener(
  observeXGraphqlResponse,
  {
    // Broad on purpose: X has moved its API between hosts and paths
    // (x.com/i/api/graphql, api.x.com/graphql). The listener returns at once
    // for anything that is not a GraphQL operation.
    urls: [
      '*://x.com/i/api/*',
      '*://*.x.com/i/api/*',
      '*://api.x.com/*',
      '*://twitter.com/i/api/*',
      '*://*.twitter.com/i/api/*',
      '*://api.twitter.com/*',
    ],
    types: ['xmlhttprequest'],
  },
  ['blocking']
);

// === Local X / Twitter mature-media classification ===
const xClassifierCache = new TabCloserXMediaUtils.LruCache(2000);
// Raw model scores keyed by MODEL_VERSION + normalized URL: independent of
// DOM fingerprint, image/poster tag, and sensitivity preset so remounts,
// quote cards, and preset changes never re-fetch or re-run inference.
const xClassifierScoreCache = new TabCloserXMediaUtils.LruCache(2000);
const xClassifierDiagnostics = { requests: 0, cacheHits: 0, safe: 0, protected: 0, errors: 0, timeouts: 0 };
const xClassifierQueue = [];
const maxConcurrentXInferences = 4;
let activeXInferences = 0;
const xClassifierInFlight = new Map();
const xClassifierUrlInFlight = new Map();
const xMediaLoadQueue = [];
const maxConcurrentXMediaLoads = 6;
let activeXMediaLoads = 0;
let classifierCanvas = null;
let classifierCanvasContext = null;

function isXPageUrl(value) {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com');
  } catch {
    return false;
  }
}

function drainXClassifierQueue() {
  while (activeXInferences < maxConcurrentXInferences && xClassifierQueue.length) {
    const task = xClassifierQueue.shift();
    activeXInferences += 1;
    Promise.resolve().then(task.work).then(task.resolve, task.reject).finally(() => {
      activeXInferences -= 1;
      drainXClassifierQueue();
    });
  }
}

function enqueueXClassification(work) {
  return new Promise((resolve, reject) => {
    xClassifierQueue.push({ work, resolve, reject });
    drainXClassifierQueue();
  });
}

function drainXMediaLoadQueue() {
  while (activeXMediaLoads < maxConcurrentXMediaLoads && xMediaLoadQueue.length) {
    const task = xMediaLoadQueue.shift();
    activeXMediaLoads += 1;
    Promise.resolve().then(task.work).then(task.resolve, task.reject).finally(() => {
      activeXMediaLoads -= 1;
      drainXMediaLoadQueue();
    });
  }
}

function enqueueXMediaLoad(work) {
  return new Promise((resolve, reject) => {
    xMediaLoadQueue.push({ work, resolve, reject });
    drainXMediaLoadQueue();
  });
}

// Empty every time: a see-through picture must not be laid over the one before.
function getClassifierCanvasContext(size) {
  if (!classifierCanvas || classifierCanvas.width !== size || classifierCanvas.height !== size) {
    classifierCanvas = document.createElement('canvas');
    classifierCanvas.width = size;
    classifierCanvas.height = size;
    classifierCanvasContext = classifierCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!classifierCanvasContext) throw new Error('canvas is unavailable');
  classifierCanvasContext.clearRect(0, 0, size, size);
  return classifierCanvasContext;
}

// X shows a see-through picture on its page's own color, white or black, and on
// black once opened. Some are drawn to look different on each, so both count.
function onPageColors(imageData) {
  const { data, width, height } = imageData;
  let opaque = true;
  for (let alpha = 3; alpha < data.length && opaque; alpha += 4) opaque = data[alpha] > 250;
  if (opaque) return [imageData];
  return [255, 0].map(shade => {
    const pixels = new Uint8ClampedArray(data.length);
    for (let at = 0; at < data.length; at += 4) {
      const alpha = data[at + 3] / 255;
      for (let channel = 0; channel < 3; channel += 1) pixels[at + channel] = data[at + channel] * alpha + shade * (1 - alpha);
      pixels[at + 3] = 255;
    }
    return new ImageData(pixels, width, height);
  });
}

function preferredXFetchUrl(value) {
  // The model only sees 224px; never download the full-resolution variant.
  // /media/ supports 360x360 (~4-10x smaller than medium/large/900x900);
  // other pbs.twimg.com paths safely downscale to small.
  try {
    const url = new URL(value);
    if (url.hostname === 'pbs.twimg.com') {
      const name = url.searchParams.get('name') || '';
      if (url.pathname.startsWith('/media/')) {
        if (!name || /^(?:large|medium|orig|4096x4096|900x900|small)$/i.test(name)) {
          url.searchParams.set('name', '360x360');
        }
      } else if (/^(?:large|medium|orig|4096x4096|900x900)$/i.test(name)) {
        url.searchParams.set('name', 'small');
      }
    }
    return url.href;
  } catch {
    return value;
  }
}

async function fetchXMediaBlob(fetchUrl, cache, signal) {
  const response = await fetch(fetchUrl, { cache, credentials: 'omit', redirect: 'follow', signal });
  if (!response.ok || !TabCloserXMediaUtils.isXMediaUrl(response.url)) throw new Error('media request rejected');
  const type = response.headers.get('content-type') || '';
  const declaredSize = Number(response.headers.get('content-length') || 0);
  if (!type.toLowerCase().startsWith('image/')) throw new Error('unsupported media type');
  if (declaredSize > 15 * 1024 * 1024) throw new Error('media is too large');
  const blob = await response.blob();
  if (blob.size > 15 * 1024 * 1024) throw new Error('media is too large');
  return blob;
}

// Firefox would keep what this page downloads in its cache on the disk, also
// where the picture is shown in a private window.
async function imageDataFromXUrl(value, inPrivate) {
  if (!TabCloserXMediaUtils.isXMediaUrl(value)) throw new Error('unapproved media URL');
  const size = TabCloserXVerdict.MODEL_INPUT_SIZE;
  const fetchUrl = preferredXFetchUrl(value);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    let bitmap;
    try {
      bitmap = await createImageBitmap(await fetchXMediaBlob(fetchUrl, inPrivate ? 'no-store' : 'force-cache', controller.signal));
    } catch (error) {
      if (controller.signal.aborted) throw error;
      // Retry bypassing cache, falling back to the original URL if the resized
      // variant was rejected by the CDN.
      const fallbackUrl = fetchUrl !== value ? value : fetchUrl;
      bitmap = await createImageBitmap(await fetchXMediaBlob(fallbackUrl, inPrivate ? 'no-store' : 'reload', controller.signal));
    }
    try {
      const look = (...area) => {
        const context = getClassifierCanvasContext(size);
        context.drawImage(bitmap, ...area, 0, 0, size, size);
        return onPageColors(context.getImageData(0, 0, size, size));
      };
      const whole = look();
      // Prepare an aspect-preserving center square when the image is notably
      // panoramic or tall so classifyXMedia can run a gated second pass on
      // suspicious non-square stills without re-fetching or distorting proportions.
      const width = Number(bitmap.width) || 0;
      const height = Number(bitmap.height) || 0;
      const side = Math.min(width, height);
      const center = side > 0 && Math.max(width, height) / side >= 1.4
        ? look((width - side) / 2, (height - side) / 2, side, side)
        : null;
      return { whole, center };
    } finally {
      bitmap.close();
    }
  } finally {
    clearTimeout(timeout);
  }
}

function imageDataFromFrameMessage(msg) {
  const size = TabCloserXVerdict.MODEL_INPUT_SIZE;
  if (msg.width !== size || msg.height !== size) throw new Error('invalid frame dimensions');
  let pixels;
  if (msg.pixels instanceof Uint8ClampedArray) pixels = msg.pixels;
  else if (ArrayBuffer.isView(msg.pixels)) pixels = new Uint8ClampedArray(msg.pixels.buffer);
  else if (msg.pixels instanceof ArrayBuffer) pixels = new Uint8ClampedArray(msg.pixels);
  else throw new Error('invalid frame pixels');
  if (pixels.length !== size * size * 4) throw new Error('invalid frame length');
  return new ImageData(new Uint8ClampedArray(pixels), size, size);
}

function decisionResultFromScores(scores, sensitivity) {
  const predictions = Object.entries(scores).map(([className, probability]) => ({ className, probability }));
  const decided = TabCloserXVerdict.decidePredictions(predictions, sensitivity);
  return {
    verdict: decided.verdict,
    reason: decided.reason,
    adultScore: Number.isFinite(decided.adultScore) ? decided.adultScore : null,
    scores: decided.scores,
    sensitivity,
    threshold: TabCloserXVerdict.presetValues(sensitivity).threshold,
    modelVersion: TabCloserXVerdict.MODEL_VERSION,
  };
}

function classifyPixels(imageData, sensitivity) {
  return enqueueXClassification(() => TabCloserClassifier.classifyImageData(imageData, sensitivity));
}

// The same picture on white and on black: the higher score counts.
async function classifyOnPageColors(pictures, sensitivity) {
  const results = await Promise.all(pictures.map(pixels => classifyPixels(pixels, sensitivity)));
  if (results.some(result => result?.reason !== 'visual')) throw new Error('picture could not be classified');
  return results.reduce((best, result) => (result.adultScore > best.adultScore ? result : best));
}

// What earlier looks at a picture say at this sensitivity; null when its center
// has to be looked at first. The scores of the whole and of its center are kept
// apart, as Lenient goes by the whole alone. `center` is null for a picture
// that is about square.
function resultFromLooks({ whole, center }, sensitivity) {
  const result = decisionResultFromScores(whole, sensitivity);
  if (center === null || !TabCloserXVerdict.needsCenterLook(result.adultScore, sensitivity)) return result;
  if (!center) return null;
  const closer = decisionResultFromScores(center, sensitivity);
  return closer.adultScore > result.adultScore ? closer : result;
}

async function classifyXMedia(msg, sender) {
  if (!state.xProtection.model.enabled || !isXPageUrl(sender?.tab?.url || sender?.url || '')) {
    return { verdict: 'protect', reason: 'invalid', modelVersion: TabCloserXVerdict.MODEL_VERSION };
  }
  const mediaKey = typeof msg.mediaKey === 'string' ? msg.mediaKey.slice(0, 2048) : '';
  if (!mediaKey) return { verdict: 'protect', reason: 'invalid', modelVersion: TabCloserXVerdict.MODEL_VERSION };
  const sensitivity = state.xProtection.model.sensitivity;
  const preset = TabCloserXVerdict.presetValues(sensitivity);
  const cacheKey = TabCloserXVerdict.MODEL_VERSION + '|' + sensitivity + '|' + mediaKey;
  const cached = xClassifierCache.get(cacheKey);
  if (cached) {
    xClassifierDiagnostics.cacheHits += 1;
    return cached;
  }
  const isFreshMark = mediaKey.startsWith('mark|');
  const normalizedUrl = msg.kind === 'url' && typeof msg.url === 'string'
    ? (TabCloserXMetadata.normalizeMediaUrl(msg.url) || msg.url)
    : null;
  const scoreKey = !isFreshMark && normalizedUrl ? TabCloserXVerdict.MODEL_VERSION + '|' + normalizedUrl : null;
  const remembered = () => {
    const looks = scoreKey ? xClassifierScoreCache.get(scoreKey) : null;
    const result = looks ? resultFromLooks(looks, sensitivity) : null;
    if (!result) return null;
    xClassifierCache.set(cacheKey, result);
    xClassifierDiagnostics.cacheHits += 1;
    return result;
  };
  const known = remembered();
  if (known) return known;
  const inFlight = xClassifierInFlight.get(cacheKey);
  if (inFlight) return inFlight;
  const sharedUrlJob = scoreKey ? xClassifierUrlInFlight.get(scoreKey) : null;
  if (sharedUrlJob) {
    const shared = await sharedUrlJob;
    if (shared.reason !== 'visual') return shared;
    const result = remembered();
    if (result) return result;
  }

  xClassifierDiagnostics.requests += 1;
  const job = (async () => {
    try {
      const loaded = msg.kind === 'url'
        ? await enqueueXMediaLoad(() => imageDataFromXUrl(msg.url, sender.tab?.incognito))
        : { whole: onPageColors(imageDataFromFrameMessage(msg)), center: null };
      let classified = await classifyOnPageColors(loaded.whole, sensitivity);
      const looks = { whole: classified.scores, center: loaded.center ? undefined : null };
      if (loaded.center && (isFreshMark || TabCloserXVerdict.needsCenterLook(classified.adultScore, sensitivity))) {
        const closer = await classifyOnPageColors(loaded.center, sensitivity);
        looks.center = closer.scores;
        if (closer.adultScore > classified.adultScore) classified = closer;
      }
      const result = {
        verdict: classified.verdict,
        reason: classified.reason,
        // Frame callers aggregate borderline scores across a video's frames;
        // a single-frame verdict alone under-detects adult videos.
        adultScore: Number.isFinite(classified.adultScore) ? classified.adultScore : null,
        scores: classified.scores,
        sensitivity,
        threshold: preset.threshold,
        modelVersion: TabCloserXVerdict.MODEL_VERSION,
      };
      xClassifierCache.set(cacheKey, result);
      if (scoreKey && looks.whole) xClassifierScoreCache.set(scoreKey, looks);
      if (result.verdict === 'safe') xClassifierDiagnostics.safe += 1;
      else xClassifierDiagnostics.protected += 1;
      return result;
    } catch (error) {
      const timedOut = /timeout|aborted/i.test(error?.message || error?.name || '');
      if (timedOut) xClassifierDiagnostics.timeouts += 1;
      else xClassifierDiagnostics.errors += 1;
      console.warn('[Custos] X media classification failed; protecting media', {
        kind: msg.kind,
        mediaKey: mediaKey.slice(0, 160),
        error: error?.message || String(error),
      });
      return { verdict: 'protect', reason: timedOut ? 'timeout' : 'error', modelVersion: TabCloserXVerdict.MODEL_VERSION };
    }
  })();
  xClassifierInFlight.set(cacheKey, job);
  if (scoreKey) xClassifierUrlInFlight.set(scoreKey, job);
  try {
    return await job;
  } finally {
    if (xClassifierInFlight.get(cacheKey) === job) xClassifierInFlight.delete(cacheKey);
    if (scoreKey && xClassifierUrlInFlight.get(scoreKey) === job) xClassifierUrlInFlight.delete(scoreKey);
  }
}

// === X videos ===
// The scores of a video's frames, by its address: a post seen again (its own
// page after its tile, another tab) is not fetched twice.
const xVideoLooks = new TabCloserXMediaUtils.LruCache(500);
const xVideoLooksInFlight = new Map();

// A part of a video file. A request that stalls is tried once more.
async function fetchXVideoPart(url, from, to, deadline) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { Range: 'bytes=' + from + '-' + (to - 1) },
        credentials: 'omit',
        signal: AbortSignal.any([deadline, AbortSignal.timeout(8000)]),
      });
      // Refused, or sent whole: X's own player may still get the file, so the
      // page has to try.
      if (response.status !== 206 || !TabCloserXMediaUtils.isXMediaUrl(response.url)) {
        response.body?.cancel().catch(() => {});
        throw new TabCloserXVideoFrames.UnsupportedVideo('part of the video refused: ' + response.status);
      }
      return new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      if (attempt > 1 || deadline.aborted || error instanceof TabCloserXVideoFrames.UnsupportedVideo) throw error;
    }
  }
}

async function lookIntoXVideo(url, thumbnail, sensitivity, deadline) {
  const video = await TabCloserXVideoFrames.openVideo((from, to) => fetchXVideoPart(url, from, to, deadline));
  const score = async pixels => {
    const result = await classifyPixels(pixels, sensitivity);
    if (result?.reason !== 'visual') throw new Error('frame could not be classified');
    return result.adultScore;
  };
  const lookAt = async fractions => {
    const shown = await video.frames(fractions.map(fraction => fraction * video.duration));
    let pictures;
    try {
      pictures = shown.map(({ time, frame }) => ({ time, whole: videoFramePixels(frame, false), center: videoFramePixels(frame, true) }));
    } finally {
      for (const { frame } of shown) frame.close();
    }
    return Promise.all(pictures.map(async ({ time, whole, center }) => {
      const look = { t: time, full: await score(whole), crop: null };
      if (center && TabCloserXVerdict.needsCenterLook(look.full, sensitivity)) look.crop = await score(center);
      return look;
    }));
  };
  const { base, extra } = TabCloserXVerdict.VIDEO_LOOKS;
  const frames = await lookAt(base);
  if (TabCloserXVerdict.decideVideo({ thumbnail, frames }, sensitivity).settled) return { frames, samplesChecked: base.length };
  return { frames: frames.concat(await lookAt(extra)), samplesChecked: base.length + extra.length };
}

// On a very slow connection a video stays covered a little longer rather than
// being shown unchecked. Whatever hangs, the page gets an answer in the end.
async function lookIntoXVideoInTime(url, thumbnail, sensitivity) {
  const deadline = new AbortController();
  let timer;
  const overdue = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('timed out'));
      deadline.abort();
    }, 20000);
  });
  try {
    return await Promise.race([lookIntoXVideo(url, thumbnail, sensitivity, deadline.signal), overdue]);
  } finally {
    clearTimeout(timer);
  }
}

// Firefox for Android has 100 places for videos that WebGL reads, shared by all
// websites, and gets them back only when it restarts. With none left, no video
// plays any more, anywhere. Custos stops long before that, even if an update of
// Custos clears the count midway, and judges further videos by their thumbnail.
// The second half is for those whose thumbnail looks suspicious or is missing.
// Firefox Nightly 164 tests a change after which no video needs WebGL there (bug
// 2103142 is about bringing it to regular Firefox).
const PHONE_VIDEO_READS = 40;
let videoReads = 0;
// `take` uses up a place. That is asked for only once there is a frame to read,
// so that a video which does not load costs none.
async function mayReadVideo(urgent, take = false) {
  if (browser.windows) return true;
  const { videoReads: saved = 0 } = await browser.storage.session.get('videoReads');
  videoReads = Math.max(videoReads, saved);
  if (videoReads >= (urgent ? PHONE_VIDEO_READS : PHONE_VIDEO_READS / 2)) return false;
  if (!take) return true;
  videoReads += 1;
  await browser.storage.session.set({ videoReads });
  return true;
}
const suspiciousThumbnail = score => !(score < TabCloserXVerdict.SUSPICIOUS_SCORE);

// What pages on a phone saw in the videos they read, by address, until Firefox
// restarts. They meet a video again after a reload, or when a setting has been
// changed, and then there may be no place left to read it anew.
const looksOfPages = browser.windows ? null
  : browser.storage.session.get('videoLooks').then(({ videoLooks }) => new Map(videoLooks), () => new Map());
async function keepVideoLooks({ url, frames, samplesChecked, centers }) {
  if (browser.windows) return;
  const kept = await looksOfPages;
  kept.set(TabCloserXMetadata.normalizeMediaUrl(url), { frames, samplesChecked, centers });
  if (kept.size > 100) kept.delete(kept.keys().next().value);
  await browser.storage.session.set({ videoLooks: [...kept] });
}

// Judges a video by a few frames read straight out of its file. 'unsupported'
// sends the page back to its own way of sampling the video, and `webgl` tells
// whether WebGL can still help it; a check that ran out of time is 'probe-unavailable'.
async function classifyXVideo(msg, sender) {
  const failed = (reason, error) => ({ verdict: 'safe', reason, probeError: String(error?.message || error).slice(0, 200), samplesChecked: 0 });
  if (!state.xProtection.model.enabled || !isXPageUrl(sender?.tab?.url || sender?.url || '')) return failed('probe-unavailable', 'not allowed');
  let url;
  try { url = new URL(msg.url); } catch {}
  if (url?.protocol !== 'https:' || url.hostname !== 'video.twimg.com') return failed('unsupported', 'not a video of X');
  const sensitivity = state.xProtection.model.sensitivity;
  const thumbnail = Number.isFinite(msg.thumbnail) ? msg.thumbnail : undefined;
  const address = TabCloserXMetadata.normalizeMediaUrl(url.href);
  const key = [TabCloserXVerdict.MODEL_VERSION, sensitivity, address].join('|');
  const decide = looks => TabCloserXVerdict.decideVideo({ thumbnail, frames: looks.frames }, sensitivity);
  const judged = looks => ({ ...decide(looks), reason: 'visual', probeError: null, frames: looks.frames, samplesChecked: looks.samplesChecked });
  const enough = looks => {
    if (!looks) return false;
    const { verdict, settled } = decide(looks);
    // Lenient leaves out the centers of the frames, which count at another level.
    if (verdict === 'safe' && looks.centers === false && sensitivity !== 'lenient') return false;
    // Looks taken next to a cleaner thumbnail may have stopped at three frames.
    return settled || looks.samplesChecked > TabCloserXVerdict.VIDEO_LOOKS.base.length;
  };
  const look = () => {
    const job = lookIntoXVideoInTime(url.href, thumbnail, sensitivity)
      .then(found => { xVideoLooks.set(key, found); return found; })
      .finally(() => { if (xVideoLooksInFlight.get(key) === job) xVideoLooksInFlight.delete(key); });
    xVideoLooksInFlight.set(key, job);
    return job;
  };
  const seenByPage = (await looksOfPages)?.get(address);
  try {
    let looks = xVideoLooks.get(key) || seenByPage;
    if (!enough(looks)) looks = await (xVideoLooksInFlight.get(key) || look());
    if (!enough(looks)) looks = await look();
    return judged(looks);
  } catch (error) {
    if (error instanceof TabCloserXVideoFrames.UnsupportedVideo) {
      const webgl = await mayReadVideo(suspiciousThumbnail(thumbnail));
      // Too few looks are better than none.
      return seenByPage && !webgl ? judged(seenByPage) : { ...failed('unsupported', error), webgl };
    }
    return failed('probe-unavailable', /^(?:Abort|Timeout)Error$/.test(error?.name) ? 'timed out' : error);
  }
}

// === Manual choices and reveal allowance (all writes use stateQueue) ===
function xControlsLocked() {
  return isLockActive(state.xProtection.labeled.lockUntil) || isLockActive(state.xProtection.model.lockUntil);
}

// When the reveal in progress began. Its length is measured on the one clock
// that nothing sets: by the time of day it would come out longer or shorter
// whenever the system clock and the servers' disagree.
let revealStartedMono = 0;

// The reveal allowance and "Not sensitive" marks share one rule: during an X
// lock or the allowance lock they can go down but not up.
function xAllowanceLocked() {
  return xControlsLocked() || isLockActive(state.xProtection.revealLockUntil);
}

function xControlSnapshot(postId) {
  const remaining = TabCloserXUserControls.remaining(xUserControls, state.xProtection.revealDailySec, postId, dayNow(),
    state.xProtection.revealPerPostSec * 1000);
  return {
    posts: Object.keys(xUserControls.posts), texts: Object.keys(xUserControls.texts), media: Object.keys(xUserControls.media),
    revealDailySec: state.xProtection.revealDailySec, revealPerPostSec: state.xProtection.revealPerPostSec,
    locked: xControlsLocked(), ...remaining, trustedNow: trustedNow(),
    safeMarks: TabCloserXUserControls.safeMarkList(xUserControls, lockNow()),
    safeMarksPerDay: state.xProtection.safeMarksPerDay,
    safeMarksLeft: TabCloserXUserControls.marksLeft(xUserControls, state.xProtection.safeMarksPerDay, dayNow()),
    allowanceLocked: xAllowanceLocked(),
    allowanceLockUntil: Math.max(0, ...[state.xProtection.labeled.lockUntil, state.xProtection.model.lockUntil, state.xProtection.revealLockUntil]
      .filter(isLockActive)) || null,
  };
}

// Wakes X tabs when the next pending mark takes effect. Alarms run on the
// device clock; one that fires early simply reschedules.
async function scheduleSafeMarkAlarm() {
  const next = TabCloserXUserControls.nextSafeActivation(xUserControls, trustedNow());
  if (next == null) {
    await browser.alarms.clear('xSafeMarks').catch(() => {});
    return;
  }
  browser.alarms.create('xSafeMarks', { when: Date.now() + Math.max(0, next - trustedNow()) + 1000 });
}

// When a website confirms the time or puts it right, marks that came due by
// that (since `heldAt`) take effect in the open X tabs too.
function releaseDueMarks(heldAt) {
  if (!Object.keys(xUserControls.safe).length) return;
  enqueueStateChange(async () => {
    const due = now => TabCloserXUserControls.safeMarkList(xUserControls, now).filter(mark => mark.active).length;
    if (due(lockNow()) !== due(heldAt)) await notifyXControls();
  }).catch(() => {});
}

// For a mark on a video or GIF the background samples the video file
// itself: six frames across the whole video, plus a center crop of each wide
// or tall frame. Pixels never come from the page.
const MARK_VIDEO_FRACTIONS = [...TabCloserXVerdict.VIDEO_LOOKS.base, ...TabCloserXVerdict.VIDEO_LOOKS.extra].sort((a, b) => a - b);

function waitForMediaEvent(target, name, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(new Error(name + ' timeout')), timeoutMs);
    const onEvent = () => done(null);
    const onError = () => done(new Error('video could not be loaded'));
    function done(error) {
      clearTimeout(timer);
      target.removeEventListener(name, onEvent);
      target.removeEventListener('error', onError);
      if (error) reject(error); else resolve();
    }
    target.addEventListener(name, onEvent);
    target.addEventListener('error', onError);
  });
}

// `video` is a <video>, a canvas holding one of its frames, or a VideoFrame.
function videoFramePixels(video, crop) {
  const width = video.videoWidth || video.displayWidth || video.width || 0;
  const height = video.videoHeight || video.displayHeight || video.height || 0;
  const side = Math.min(width, height);
  if (crop && (!side || Math.max(width, height) / side < 1.3)) return null;
  const size = TabCloserXVerdict.MODEL_INPUT_SIZE;
  const context = getClassifierCanvasContext(size);
  if (crop) context.drawImage(video, (width - side) / 2, (height - side) / 2, side, side, 0, 0, size, size);
  else context.drawImage(video, 0, 0, size, size);
  return context.getImageData(0, 0, size, size);
}

async function sampleVideoForMark(source) {
  TabCloserXMediaUtils.expectFrames(await mayReadVideo(true));
  const video = document.createElement('video');
  video.crossOrigin = 'anonymous';
  video.muted = true;
  video.preload = 'auto';
  const loaded = waitForMediaEvent(video, 'loadeddata', 10000);
  video.src = source;
  // Attached like the page's own probe; it is never shown or played.
  document.documentElement?.appendChild(video);
  try {
    await loaded;
    const webgl = await mayReadVideo(true, true);
    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('video duration unavailable');
    const latest = Math.max(0, duration - 0.1);
    const times = [...new Set(MARK_VIDEO_FRACTIONS.map(fraction => Math.round(Math.min(latest, duration * fraction) * 1000) / 1000))];
    const results = [];
    for (const time of times) {
      if (Math.abs(video.currentTime - time) > 0.01) {
        const seeked = waitForMediaEvent(video, 'seeked', 5000);
        video.currentTime = time;
        await seeked;
        await TabCloserXMediaUtils.frameArrived(video);
      }
      const shown = TabCloserXMediaUtils.readableFrame(video, webgl);
      const pictures = [videoFramePixels(shown, false), videoFramePixels(shown, true)].filter(Boolean);
      for (const pixels of pictures) results.push(await classifyPixels(pixels, state.xProtection.model.sensitivity));
    }
    return { results, expectedFrames: times.length };
  } finally {
    video.removeAttribute('src');
    video.load?.();
    video.remove?.();
  }
}

// A mark is accepted only for media the classifier hides with a borderline
// score. The background checks it itself, so the page cannot claim a low
// score: it re-scores an image, and for a video or GIF it re-scores the
// thumbnail and samples frames across the whole video.
async function verifySafeMark(msg, sender) {
  if (!Number.isInteger(sender?.tab?.id) || !isXPageUrl(sender?.tab?.url || sender?.url || '')) return { ok: false, error: 'Mark media on X.' };
  const key = TabCloserXUserControls.validMedia(msg.key) ? TabCloserXUserControls.canonicalMediaKey(msg.key) : msg.key;
  const noIdentity = { ok: false, error: 'This image or video has no stable identity.' };
  if (!TabCloserXUserControls.validMedia(key) || typeof msg.url !== 'string') return noIdentity;
  let url;
  try { url = new URL(msg.url); } catch { return noIdentity; }
  if (url.protocol !== 'https:' || url.hostname !== 'pbs.twimg.com' ||
      TabCloserXMetadata.normalizeMediaUrl(url.href) !== key.slice(key.indexOf('|') + 1)) return noIdentity;
  // A thumbnail its author chose has a photo's address, so the page says when
  // it stands for a video. Saying so only adds checks.
  const isVideo = msg.video === true || /\/(?:amplify|ext_tw|tweet)_video_thumb\//.test(url.pathname);
  let videoSource = null;
  if (isVideo) {
    try { videoSource = new URL(msg.videoSource); } catch {}
    if (videoSource?.protocol !== 'https:' || videoSource.hostname !== 'video.twimg.com') {
      return { ok: false, error: 'Custos could not find this video’s file to check it. Open the post and try again.' };
    }
  }
  if (!state.xProtection.model.enabled) return { ok: false, error: 'Marks apply to the on-device classifier, which is off.' };
  if (state.xProtection.safeMarksPerDay <= 0) return { ok: false, error: '“Not sensitive” marks are off. Set a daily number in Custos settings.' };
  const noun = isVideo ? 'video' : 'image';
  const result = await classifyXMedia({ kind: 'url', url: url.href, mediaKey: 'mark|' + key }, sender);
  if (result.reason !== 'visual') return { ok: false, error: 'Custos could not check this ' + noun + ' again. Try later.' };
  const tooConfident = { ok: false, error: 'This detection is too confident to mark as not sensitive.' };
  if (!isVideo) {
    if (result.verdict !== 'protect') return { ok: false, error: 'At your current sensitivity the classifier does not hide this image.' };
    return TabCloserXVerdict.markEligible(result.scores) ? { ok: true } : tooConfident;
  }
  // A video is hidden by its frames taken together, so every sampled frame
  // and the thumbnail must be borderline or safe.
  if (!TabCloserXVerdict.markEligible(result.scores)) return tooConfident;
  let sampled;
  try {
    sampled = await sampleVideoForMark(videoSource.href);
  } catch (error) {
    return { ok: false, error: error instanceof TabCloserXMediaUtils.UnreadableVideo
      ? 'Firefox on a phone lets only some videos be checked. Restart Firefox, then try again.'
      : 'Custos could not check this video again. Try later.' };
  }
  const checked = sampled.results.filter(frame => frame?.reason === 'visual');
  const minFrames = Math.min(3, Math.max(1, sampled.expectedFrames));
  if (checked.length < minFrames) return { ok: false, error: 'Custos could not check this video again. Try later.' };
  if (!checked.every(frame => TabCloserXVerdict.markEligible(frame.scores))) {
    return { ok: false, error: 'Part of this video is too confident a detection to mark as not sensitive.' };
  }
  return { ok: true, video: true };
}

async function notifyXControls() {
  const snapshot = xControlSnapshot();
  const tabs = await browser.tabs.query({ url: xTabUrlPatterns });
  await Promise.all(tabs.map(tab => browser.tabs.sendMessage(tab.id, { type: 'xControlsChanged', snapshot }).catch(() => {})));
}

async function handleXControlMessage(msg, sender, verified = null) {
  const fromX = Number.isInteger(sender?.tab?.id) && isXPageUrl(sender?.tab?.url || sender.url || '');
  const fromSettings = sender?.url?.split(/[?#]/)[0] === browser.runtime.getURL('options.html');
  if (!fromX && !fromSettings) return { ok: false, error: 'Unavailable outside X or Custos settings.' };
  // Keys saved or sent before 0.5.1 may still carry an image extension.
  if (TabCloserXUserControls.validMedia(msg.key)) msg = { ...msg, key: TabCloserXUserControls.canonicalMediaKey(msg.key) };
  if (msg.type === 'xControlGet') return { ok: true, ...xControlSnapshot(msg.postId) };
  if (msg.type === 'xControlHide' || msg.type === 'xControlRemove') {
    const valid = ['post', 'text'].includes(msg.scope) ? TabCloserXUserControls.validPost(msg.key) : msg.scope === 'media' && TabCloserXUserControls.validMedia(msg.key);
    if (!valid) return { ok: false, error: 'This item has no stable post or media identity.' };
    const entries = msg.scope === 'post' ? xUserControls.posts : msg.scope === 'text' ? xUserControls.texts : xUserControls.media;
    if (msg.type === 'xControlRemove') {
      if (xControlsLocked()) return { ok: false, error: 'Manual hides cannot be removed while X protection is locked.' };
      delete entries[msg.key];
    } else {
      if (!fromX) return { ok: false, error: 'Choose the item on X.' };
      if (Object.keys(entries).length >= 5000 && entries[msg.key] == null) return { ok: false, error: 'The manual hide list is full. Manage it in settings.' };
      entries[msg.key] = Date.now();
    }
    await browser.storage.local.set({ xUserControls });
    await notifyXControls();
    return { ok: true, ...xControlSnapshot() };
  }
  if (msg.type === 'xControlMarkSafe') {
    // Only reachable after verifySafeMark; the flag comes from the listener,
    // never from the message.
    if (!fromX || verified?.ok !== true) return { ok: false, error: 'Mark media on X.' };
    const result = TabCloserXUserControls.markSafe(xUserControls, {
      key: msg.key, video: verified.video === true, perDay: state.xProtection.safeMarksPerDay, now: trustedDeadlineNow(), today: dayNow(),
    });
    if (!result.ok) return { ...xControlSnapshot(), ...result };
    await browser.storage.local.set({ xUserControls });
    await scheduleSafeMarkAlarm();
    await notifyXControls();
    return { ...xControlSnapshot(), ...result };
  }
  if (msg.type === 'xControlUnmarkSafe') {
    // Removing a mark only makes protection stricter, so locks never block it.
    if (!TabCloserXUserControls.validMedia(msg.key)) return { ok: false, error: 'This image has no stable identity.' };
    delete xUserControls.safe[msg.key];
    await browser.storage.local.set({ xUserControls });
    await scheduleSafeMarkAlarm();
    await notifyXControls();
    return { ok: true, ...xControlSnapshot() };
  }
  if (msg.type === 'xControlRevealStart') {
    if (!fromX) return { ok: false, error: 'Reveal is available only on X.' };
    if (browser.windows?.getLastFocused) {
      const win = await browser.windows.getLastFocused();
      const [active] = await browser.tabs.query({ active: true, windowId: win.id });
      if (!win.focused || active?.id !== sender.tab.id) return { ok: false, error: 'Keep the X tab focused to reveal.' };
    }
    const result = TabCloserXUserControls.begin(xUserControls, {
      postId: msg.postId, tabId: sender.tab.id, limitSec: state.xProtection.revealDailySec,
      postLimitMs: state.xProtection.revealPerPostSec * 1000, now: dayNow(), token: uuid(),
    });
    if (result.ok) {
      await browser.storage.local.set({ xUserControls });
      revealStartedMono = performance.now();
    }
    return result.ok ? result : { ...xControlSnapshot(msg.postId), ...result };
  }
  if (msg.type === 'xControlRevealEnd') {
    if (fromX && TabCloserXUserControls.end(xUserControls, { token: msg.token, tabId: sender.tab.id, elapsedMs: performance.now() - revealStartedMono })) {
      await browser.storage.local.set({ xUserControls });
    }
    return { ok: true, ...xControlSnapshot(msg.postId) };
  }
  return { ok: false, error: 'Unknown control.' };
}

// A new installation starts with adult-site blocking and X protection on. An
// update never changes what somebody has chosen, nor does installing again over
// settings that are still there. Firefox tells of an installation only once, so
// the choice is saved first: should this start be cut short, the next one goes by it.
browser.runtime.onInstalled?.addListener(({ reason }) => reason === 'install' ? enqueueStateChange(async () => {
  const saved = await browser.storage.local.get(['adultSites', 'xProtection']);
  if (!saved.adultSites) state.adultSites.enabled = true;
  if (!saved.xProtection) state.xProtection.labeled.enabled = state.xProtection.model.enabled = true;
  await persist();
  // Without its list, adult-site blocking would hold back every page.
  if (!saved.adultSites && !await loadAdultList({ force: true })) {
    state.adultSites.enabled = false;
    await persist();
  }
  warmUpForVisibleXTab();
  await notifyXProtection();
  await enforceAdultSites();
  await handleFocusChange();
}) : undefined);

// Starts this page along with the browser, which then checks the tabs that were
// opened before Custos could answer for them.
browser.runtime.onStartup?.addListener(() => {});

// Menus persist across MV3 event-page restarts; create only on installation/update.
browser.runtime.onInstalled?.addListener(async () => {
  if (!browser.menus) return;
  await browser.menus.removeAll();
  browser.menus.create({ id: 'tabcloser-hide-text', title: 'Custos: hide this post’s text', contexts: ['all'], documentUrlPatterns: xTabUrlPatterns });
  browser.menus.create({ id: 'tabcloser-hide-media', title: 'Custos: hide this image / video', contexts: ['all'], documentUrlPatterns: xTabUrlPatterns });
});
// Each item only shows when it has something to do: the page reports
// whether the right-clicked media or post text is already hidden.
const MANUAL_MENU_IDS = ['tabcloser-hide-text', 'tabcloser-hide-media'];
browser.menus?.onShown?.addListener(async (info, tab) => {
  if (!info.menuIds?.some(id => MANUAL_MENU_IDS.includes(id)) || !Number.isInteger(tab?.id)) return;
  const available = await browser.tabs.sendMessage(tab.id, { type: 'xContextMenuState', targetElementId: info.targetElementId }, { frameId: info.frameId || 0 }).catch(() => null);
  if (!available) return;
  await Promise.all([
    browser.menus.update('tabcloser-hide-text', { visible: available.text !== false }),
    browser.menus.update('tabcloser-hide-media', { visible: available.media !== false }),
  ]).catch(() => {});
  browser.menus.refresh?.();
});
browser.menus?.onHidden?.addListener(() => {
  for (const id of MANUAL_MENU_IDS) browser.menus.update(id, { visible: true }).catch(() => {});
});
browser.menus?.onClicked.addListener((info, tab) => {
  if (!['tabcloser-hide-text', 'tabcloser-hide-media'].includes(info.menuItemId) || !Number.isInteger(tab?.id)) return;
  browser.tabs.sendMessage(tab.id, {
    type: 'xManualHideSelection', scope: info.menuItemId === 'tabcloser-hide-text' ? 'text' : 'media', targetElementId: info.targetElementId,
  }, { frameId: info.frameId || 0 }).catch(() => {});
});

// Settings-mutation messages must originate from Custos's own settings page,
// never from a web page's content script.
function isAllowedSettingsSender(sender) {
  if (!sender) return true;
  if (typeof sender.url === 'string') {
    return sender.url.split(/[?#]/)[0] === browser.runtime.getURL('options.html');
  }
  return !sender.tab;
}

// === Messages from popup / options ===
async function handleMessage(msg, sender) {
  if (msg.type.startsWith('xControl')) return handleXControlMessage(msg, sender);
  switch (msg.type) {
    case 'getState': {
      // include in-flight focus seconds so UI reads live time
      const pendingAccum = { ...state.accumSec };
      if (state.focus.domain && state.focus.enteredAt != null) {
        const elapsed = focusElapsedSec();
        pendingAccum[state.focus.domain] =
          (pendingAccum[state.focus.domain] ?? 0) + elapsed;
      }
      const response = {
        rules: state.rules,
        accumSec: pendingAccum,
        blocks: state.blocks,
        xProtection: state.xProtection,
        adultSites: { ...state.adultSites, listCount: adultList?.metadata.count || 0, listUpdatedAt: adultList?.metadata.retrievedAt || null, error: adultListError },
        focus: { tabId: state.focus.tabId, domain: state.focus.domain, enteredAt: state.focus.enteredAt },
        now: Date.now(),
        trustedNow: trustedNow(),
        lockNow: lockNow(),
      };
      if (msg.includeControls !== false) response.xUserControls = xControlSnapshot();
      if (inChrome) response.blockedSite = adultSiteDomain(inChrome.lastAddress(sender?.tab?.id));
      return response;
    }
    case 'saveAdultSites': {
      if (sender?.url?.split(/[?#]/)[0] !== browser.runtime.getURL('options.html')) return { ok: false, error: 'Open Custos settings to change this protection.' };
      if (typeof msg.enabled !== 'boolean' || (msg.safeSearch != null && typeof msg.safeSearch !== 'boolean')) return { ok: false, error: 'Invalid adult-site setting.' };
      if (!msg.enabled && isLockActive(state.adultSites.lockUntil)) return { ok: false, error: 'Adult-site protection is locked ' + lockedUntil(state.adultSites.lockUntil) + '.' };
      // The lock keeps the domain block on. SafeSearch only changes search
      // pages, so it stays editable during the lock.
      if (msg.enabled && !await loadAdultList({ force: true })) return { ok: false, error: adultListError };
      state.adultSites.enabled = msg.enabled;
      if (typeof msg.safeSearch === 'boolean') state.adultSites.safeSearch = msg.safeSearch;
      await persist();
      await enforceAdultSites();
      await handleFocusChange();
      return { ok: true };
    }
    case 'lockAdultSites': {
      if (sender?.url?.split(/[?#]/)[0] !== browser.runtime.getURL('options.html')) return { ok: false, error: 'Open Custos settings to lock this protection.' };
      const until = lockDeadline(msg.durationSec);
      if (!state.adultSites.enabled || !adultList || until == null) return { ok: false, error: 'Enable adult-site protection and choose at least one minute.' };
      if (isLockActive(state.adultSites.lockUntil) && until <= state.adultSites.lockUntil) return { ok: false, error: 'An adult-site lock cannot be shortened.' };
      state.adultSites.lockUntil = until;
      await persist();
      return { ok: true, until };
    }
    case 'saveRules': {
      if (!isAllowedSettingsSender(sender)) return { ok: false, error: 'Open Custos settings to change site rules.' };
      if (!Array.isArray(msg.rules)) return { ok: false, error: 'Invalid site rules.' };
      const cleaned = msg.rules
        .filter(r => r && typeof r.domain === 'string' && r.domain.trim().length > 0)
        .map(r => ({
          id: r.id || uuid(),
          domain: normalizeRuleDomain(r.domain),
          closeAfterSec: Math.min(MAX_RULE_DURATION_SEC, Math.max(1, Math.round(r.closeAfterSec))),
          blockAfterClose: !!r.blockAfterClose,
          blockDurationSec: Math.min(MAX_RULE_DURATION_SEC, Math.max(1, Math.round(r.blockDurationSec))),
          lockUnblock: !!r.lockUnblock,
          enabled: r.enabled !== false,
        }));
      const domains = new Set();
      const ids = new Set();
      for (const rule of cleaned) {
        if (!rule.domain || !Number.isFinite(rule.closeAfterSec) || !Number.isFinite(rule.blockDurationSec)) {
          return { ok: false, error: 'Each site needs a domain and valid timer durations.' };
        }
        if (domains.has(rule.domain)) return { ok: false, error: rule.domain + ' is already in the list. Delete one of the two; until then nothing is saved.' };
        if (ids.has(rule.id)) return { ok: false, error: 'Duplicate rule identifier.' };
        domains.add(rule.domain);
        ids.add(rule.id);
      }
      const existingById = new Map(state.rules.map(rule => [rule.id, rule]));
      for (const existing of state.rules) {
        if (!isLockActive(existing.disableLockedUntil)) continue;
        const replacement = cleaned.find(rule => rule.id === existing.id);
        // A locked rule may only get stricter: a shorter limit, a block added
        // or lengthened, early unblock locked. Its domain stays and it stays on.
        const stricter = replacement && replacement.enabled && replacement.domain === existing.domain &&
          replacement.closeAfterSec <= existing.closeAfterSec &&
          (existing.blockAfterClose ? replacement.blockAfterClose && replacement.blockDurationSec >= existing.blockDurationSec : true) &&
          (!existing.lockUnblock || replacement.lockUnblock);
        if (!stricter) {
          return { ok: false, error: 'Rule for ' + existing.domain + ' is locked ' + lockedUntil(existing.disableLockedUntil) + '; it can only get stricter.' };
        }
      }
      for (const candidate of cleaned.filter(rule => rule.enabled)) {
        const previous = findRule(candidate.domain);
        if (previous && isLockActive(previous.disableLockedUntil) &&
            ruleForHost(cleaned, candidate.domain)?.id !== previous.id) {
          return { ok: false, error: 'The rule for ' + previous.domain + ' is locked; a subdomain cannot override it.' };
        }
      }
      for (const rule of cleaned) rule.disableLockedUntil = existingById.get(rule.id)?.disableLockedUntil ?? null;
      await commitFocusElapsed();
      state.focus = { tabId: null, domain: null, enteredAt: null, enteredMono: null };
      await mirrorSessionFocus();
      await clearCloseTimer();
      state.rules = cleaned;
      // Prune orphan accum/blocks
      const keep = new Set(cleaned.map(r => r.domain));
      for (const k of Object.keys(state.accumSec)) if (!keep.has(k)) delete state.accumSec[k];
      for (const k of Object.keys(state.blocks)) if (!keep.has(k)) delete state.blocks[k];
      await persist();
      await handleFocusChange();
      return { ok: true };
    }
    case 'lockRule': {
      if (!isAllowedSettingsSender(sender)) return { ok: false, error: 'Open Custos settings to lock a site rule.' };
      const rule = state.rules.find(item => item.id === msg.id);
      const until = lockDeadline(msg.durationSec);
      if (!rule || !rule.enabled || until == null) return { ok: false, error: 'Choose an enabled rule and a lock duration of at least one minute.' };
      if (isLockActive(rule.disableLockedUntil) && until <= rule.disableLockedUntil) return { ok: false, error: 'A rule lock cannot be shortened.' };
      rule.disableLockedUntil = until;
      await persist();
      return { ok: true, until };
    }
    case 'saveXProtection': {
      if (!isAllowedSettingsSender(sender)) return { ok: false, error: 'Open Custos settings to change X protection.' };
      const current = state.xProtection;
      // model implies labeled: requesting the model tier turns labeled on too.
      // An omitted tier keeps its current value, so presentation-only saves
      // (sacred art) can never switch protection off as a side effect.
      const modelEnabled = typeof msg.model === 'boolean' ? msg.model : current.model.enabled;
      const labeledEnabled = (typeof msg.labeled === 'boolean' ? msg.labeled : current.labeled.enabled) || modelEnabled;
      if (msg.revealDailySec != null) {
        if (!Number.isInteger(msg.revealDailySec) || msg.revealDailySec < 0 || msg.revealDailySec > TabCloserXUserControls.MAX_DAILY_SEC) {
          return { ok: false, error: 'Choose a daily allowance from 0 to ' + TabCloserXUserControls.MAX_DAILY_SEC + ' seconds.' };
        }
        if ((xControlsLocked() || isLockActive(current.revealLockUntil)) && msg.revealDailySec > current.revealDailySec) {
          return { ok: false, error: 'The reveal allowance cannot increase while its allowance lock or X protection lock is active.' };
        }
      }
      if (msg.revealPerPostSec != null) {
        if (TabCloserXUserControls.postLimitSec(msg.revealPerPostSec) !== msg.revealPerPostSec) {
          return { ok: false, error: 'Choose 3 to ' + TabCloserXUserControls.MAX_POST_SEC + ' seconds per post.' };
        }
        if ((xControlsLocked() || isLockActive(current.revealLockUntil)) && msg.revealPerPostSec > current.revealPerPostSec) {
          return { ok: false, error: 'The time per post cannot increase while its allowance lock or X protection lock is active.' };
        }
      }
      if (msg.safeMarksPerDay != null) {
        if (TabCloserXUserControls.safeMarksPerDay(msg.safeMarksPerDay) !== msg.safeMarksPerDay) {
          return { ok: false, error: 'Choose 0 to ' + TabCloserXUserControls.MAX_SAFE_MARKS_PER_DAY + ' marks per day.' };
        }
        if (xAllowanceLocked() && msg.safeMarksPerDay > current.safeMarksPerDay) {
          return { ok: false, error: '“Not sensitive” marks cannot increase while the allowance lock or X protection lock is active.' };
        }
      }
      if (current.labeled.enabled && !labeledEnabled && isLockActive(current.labeled.lockUntil)) {
        return { ok: false, error: 'X-label protection is locked ' + lockedUntil(current.labeled.lockUntil) + '.' };
      }
      if (current.model.enabled && !modelEnabled && isLockActive(current.model.lockUntil)) {
        return { ok: false, error: 'The classifier tier is locked ' + lockedUntil(current.model.lockUntil) + '.' };
      }
      if (typeof msg.sensitivity === 'string') {
        if (!ownKey(SENSITIVITY_RANK, msg.sensitivity)) return { ok: false, error: 'Unknown sensitivity preset.' };
        const nextRank = SENSITIVITY_RANK[msg.sensitivity];
        if (nextRank < SENSITIVITY_RANK[current.model.sensitivity] && isLockActive(current.model.lockUntil)) {
          return { ok: false, error: 'Sensitivity cannot be lowered while the classifier tier is locked ' + lockedUntil(current.model.lockUntil) + '.' };
        }
        current.model.sensitivity = msg.sensitivity;
      }
      current.labeled.enabled = labeledEnabled;
      current.model.enabled = modelEnabled;
      if (msg.revealDailySec != null) current.revealDailySec = msg.revealDailySec;
      if (msg.revealPerPostSec != null) current.revealPerPostSec = msg.revealPerPostSec;
      if (msg.safeMarksPerDay != null) current.safeMarksPerDay = msg.safeMarksPerDay;
      // How hidden posts are handled (the painting cover, text replacement,
      // like blocking, hiding a post's other media) stays editable during
      // every lock: the lock keeps the media itself hidden.
      if (typeof msg.replaceText === 'boolean') current.replaceText = msg.replaceText;
      if (typeof msg.blockLike === 'boolean') current.blockLike = msg.blockLike;
      if (typeof msg.groupMedia === 'boolean') current.groupMedia = msg.groupMedia;
      if (typeof msg.sacredArt === 'boolean') current.sacredArt = msg.sacredArt;
      if (modelEnabled) TabCloserClassifier.warmUp();
      await persist();
      await notifyXProtection();
      await notifyXControls();
      return { ok: true };
    }
    case 'saveXProfile': {
      if (sender?.url?.split(/[?#]/)[0] !== browser.runtime.getURL('options.html')) return { ok: false, error: 'Open Custos settings to change profile protection.' };
      const current = state.xProtection.profile;
      const change = {};
      if (msg.images != null) {
        if (!ownKey(PROFILE_IMAGE_RANK, msg.images)) return { ok: false, error: 'Unknown profile image scope.' };
        change.images = msg.images;
      }
      for (const key of PROFILE_SWITCHES) {
        if (msg[key] == null) continue;
        if (typeof msg[key] !== 'boolean') return { ok: false, error: 'Invalid profile protection setting.' };
        change[key] = msg[key];
      }
      if (msg.alias != null) {
        if (!['plain', 'virtue'].includes(msg.alias)) return { ok: false, error: 'Unknown alias style.' };
        change.alias = msg.alias;
      }
      // Profile protection changes how accounts' pictures, names, and replies
      // are shown, not whether media is hidden, so an X lock leaves it editable.
      state.xProtection.profile = normalizeXProfile({ ...current, ...change });
      await persist();
      await notifyXProtection();
      return { ok: true };
    }
    case 'lockXReveal': {
      if (!isAllowedSettingsSender(sender)) return { ok: false, error: 'Open Custos settings to lock the reveal allowance.' };
      const until = lockDeadline(msg.durationSec);
      if (until == null) return { ok: false, error: 'Choose at least one minute.' };
      if (isLockActive(state.xProtection.revealLockUntil) && until <= state.xProtection.revealLockUntil) return { ok: false, error: 'An allowance lock cannot be shortened.' };
      state.xProtection.revealLockUntil = until;
      await persist();
      await notifyXControls();
      return { ok: true, until };
    }
    case 'lockXProtection': {
      if (!isAllowedSettingsSender(sender)) return { ok: false, error: 'Open Custos settings to lock X protection.' };
      const target = msg.target === 'model' ? 'model' : 'labeled';
      const tier = state.xProtection[target];
      const until = lockDeadline(msg.durationSec);
      if (!tier.enabled || until == null) return { ok: false, error: 'Enable that protection tier and choose at least one minute.' };
      if (isLockActive(tier.lockUntil) && until <= tier.lockUntil) return { ok: false, error: 'A protection lock cannot be shortened.' };
      tier.lockUntil = until;
      // Locking the classifier tier must also pin the labeled tier it implies.
      if (target === 'model') {
        state.xProtection.labeled.lockUntil = Math.max(state.xProtection.labeled.lockUntil ?? 0, until);
      }
      await persist();
      await notifyXProtection();
      return { ok: true, until };
    }
    case 'classifyXMedia':
      return classifyXMedia(msg, sender);
    case 'classifyXVideo':
      return classifyXVideo(msg, sender);
    case 'takeVideoPlace':
      return mayReadVideo(suspiciousThumbnail(msg.thumbnail), true);
    case 'keepVideoLooks':
      return keepVideoLooks(msg);
    case 'getXProtectionDiagnostics':
      return {
        ...xClassifierDiagnostics,
        backend: TabCloserClassifier.backend?.() || 'unknown',
        cacheSize: xClassifierCache.size,
        scoreCacheSize: xClassifierScoreCache.size,
        inFlightRequests: xClassifierInFlight.size,
        queuedMediaLoads: xMediaLoadQueue.length,
        activeMediaLoads: activeXMediaLoads,
        modelVersion: TabCloserXVerdict.MODEL_VERSION,
        xData: Number.isInteger(sender?.tab?.id) ? xDataHealth.get(sender.tab.id) || null : null,
      };
    case 'unblock': {
      if (!isAllowedSettingsSender(sender)) return { ok: false, error: 'Open Custos settings to end a cooldown early.' };
      const key = normalizeRuleDomain(msg.domain);
      const rule = state.rules.find(item =>
        (normalizeRuleDomain(item.domain) === key || hostMatches(key, item.domain)) &&
        item.lockUnblock && isLockActive(item.disableLockedUntil)
      );
      if (rule?.lockUnblock && isLockActive(rule.disableLockedUntil)) {
        return { ok: false, error: 'Early unblock for ' + key + ' is locked ' + lockedUntil(rule.disableLockedUntil) + '.' };
      }
      delete state.blocks[key];
      state.accumSec[key] = 0;
      if (state.focus.domain === key) {
        state.focus.enteredAt = Date.now();
        state.focus.enteredMono = monotonic();
        await handleFocusChange();
      }
      await persist();
      return { ok: true };
    }
    case 'resetAccum': {
      if (!isAllowedSettingsSender(sender)) return { ok: false, error: 'Open Custos settings to reset a timer.' };
      const key = normalizeRuleDomain(msg.domain);
      const lockedRule = state.rules.find(item =>
        (normalizeRuleDomain(item.domain) === key || hostMatches(key, item.domain)) &&
        isLockActive(item.disableLockedUntil)
      );
      if (lockedRule) return { ok: false, error: 'The timer for ' + key + ' is locked ' + lockedUntil(lockedRule.disableLockedUntil) + ', and cannot be reset until then.' };
      state.accumSec[key] = 0;
      if (state.focus.domain === key) {
        state.focus.enteredAt = Date.now();
        state.focus.enteredMono = monotonic();
        await handleFocusChange();
      }
      await persist();
      return { ok: true };
    }
  }
}

browser.runtime.onMessage.addListener(async (msg, sender) => {
  if (!msg?.type) return;
  if (['classifyXMedia', 'classifyXVideo', 'takeVideoPlace', 'keepVideoLooks', 'getXProtectionDiagnostics'].includes(msg.type)) {
    if (bootPromise) await bootPromise;
    return handleMessage(msg, sender);
  }
  if (msg.type === 'xPagePayloads') {
    if (bootPromise) await bootPromise;
    return handleXPagePayloads(msg, sender);
  }
  if (msg.type === 'xControlMarkSafe') {
    // Re-scoring can take a moment; it runs outside the state queue, and the
    // mark itself is committed (and re-validated) inside it.
    if (bootPromise) await bootPromise;
    const verified = await verifySafeMark(msg, sender);
    if (!verified.ok) return verified;
    return enqueueStateChange(() => handleXControlMessage(msg, sender, verified));
  }
  if (msg.type === 'pageVisibility') return enqueueStateChange(handleFocusChange);
  if (msg.type === 'closeBlockedTab') return closeBlockedTab(sender);
  return enqueueStateChange(() => handleMessage(msg, sender));
});

// === Boot ===
stateReadyPromise = (async () => {
  for (let attempt = 1; !stateLoaded; attempt += 1) {
    try {
      await loadState();
      stateLoaded = true;
    } catch (error) {
      if (attempt === 5) throw error;
      await new Promise(resolve => { setTimeout(resolve, attempt * 200); });
    }
  }
})();
bootPromise = (async () => {
  try {
    await stateReadyPromise;
    await updateRules();
    warmUpForVisibleXTab();
    if (state.adultSites.enabled) await loadAdultList();
    await ensureExistingXTabsProtected();
    await scheduleSafeMarkAlarm();
    await enforceAdultSites();
    await handleFocusChange();
  } catch (error) {
    console.warn('[Custos] Background startup error', error);
  }
})();
