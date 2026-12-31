const params = new URLSearchParams(location.search);
let domain = params.get('domain') || '';
const parsedUntil = Number.parseInt(params.get('until') || '', 10);
let until = Number.isFinite(parsedUntil) ? parsedUntil : 0;
const adult = params.get('reason') === 'adult';
const unavailable = params.get('unavailable') === '1';

const $ = id => document.getElementById(id);
function nameSite() {
  $('domain').textContent = domain;
  document.title = `${domain || 'Site'} blocked · Custos`;
}
nameSite();
// Firefox for Android opens settings in one more tab every time, and unseen when
// this page is open inside another app. There they take this page's place.
const onAndroid = !browser.windows;
$('settings').addEventListener('click', () => (onAndroid ? location.assign('options.html') : browser.runtime.openOptionsPage()));
// The only exits are settings and leaving: nothing here shortens a block.
$('closeTab').addEventListener('click', () => {
  browser.runtime.sendMessage({ type: 'closeBlockedTab' }).catch(() => {});
  // A page inside another app cannot be closed from here.
  if (onAndroid) setTimeout(() => { $('leaveNote').hidden = false; }, 1000);
});

// "30 minutes" as a noun, "30-minute" before another noun.
function durationWords(sec, adjective = false) {
  const [amount, unit] = sec >= 3600 && sec % 3600 === 0 ? [sec / 3600, 'hour']
    : sec >= 60 ? [Math.round((sec / 60) * 100) / 100, 'minute'] : [sec, 'second'];
  return adjective ? amount + '-' + unit : amount + ' ' + unit + (amount === 1 ? '' : 's');
}

function show(id, text, className) {
  const node = $(id);
  node.hidden = !text;
  node.textContent = text || '';
  if (className != null) node.className = className;
}

// Set while locks wait for a website to confirm the time: the last time known.
let heldLockMs = null;
const isLocked = until => until > (heldLockMs ?? trustedNowMs());

async function fetchState() {
  const s = await browser.runtime.sendMessage({ type: 'getState', includeControls: false }).catch(() => null);
  setTrustedNow(s?.trustedNow);
  if (s) heldLockMs = s.lockNow < s.trustedNow ? s.lockNow : null;
  return s;
}

// Custos itself may still be starting: what is certain is shown at once.
function announceAdultBlock() {
  $('countdown').hidden = true;
  $('badge').textContent = 'Adult-site protection';
  $('title').textContent = 'This site is blocked';
}

async function renderAdultBlock() {
  const s = await fetchState();
  if (!s) return;
  // In Chrome the page opens without the name of the site.
  if (!domain && s.blockedSite) {
    domain = s.blockedSite;
    nameSite();
    history.replaceState(null, '', '?reason=adult&domain=' + encodeURIComponent(domain));
  }
  const config = s.adultSites || {};
  const recovered = unavailable && config.enabled && !config.error;
  $('card').classList.toggle('expired', !config.enabled || recovered);
  $('title').textContent = !config.enabled
    ? 'Protection is off'
    : config.error
      ? 'Navigation is paused'
      : recovered
        ? 'Navigation has resumed'
        : 'This site is blocked';
  show('statement', config.error || (recovered
    ? 'The adult-site domain list is available again. You can navigate back manually.'
    : config.enabled
      ? 'This domain is on the bundled list of known adult websites.'
      : 'Adult-site protection is off. You can navigate back manually.'),
  'statement' + (config.error ? ' warn' : !config.enabled || recovered ? ' ok' : ''));
  $('why').textContent = config.enabled && !recovered
    ? 'Matching happens on this device. If this is a mistake, the protection can be switched off in settings once it is no longer locked.'
    : '';
  show('lockNote', config.enabled && isLocked(config.lockUntil) ? 'Protection is locked ' + lockedUntilText(config.lockUntil) : '');
}

let rule = null;
let stateSynced = false;

async function syncTimerState() {
  const s = await fetchState();
  if (!s) return;
  stateSynced = true;
  const key = normalizeRuleDomain(domain);
  rule = key ? ruleForHost(s.rules || [], key) : null;
  const liveBlock = key ? activeBlockForHost(s.blocks || {}, key, trustedNowMs()) : null;
  until = liveBlock ? liveBlock.block.until : 0;
  renderTimer();
}

function renderTimer() {
  const now = trustedNowMs();
  const remaining = Number.isFinite(until) ? Math.max(0, (until - now) / 1000) : 0;
  if (remaining <= 0) {
    // A limit without a block closes the site's tabs; on a phone this page takes
    // the place of the one in front.
    const onlyLimit = rule && !rule.blockAfterClose;
    $('card').classList.add('expired');
    $('title').textContent = onlyLimit ? 'Your time is up' : 'Your break is over';
    $('countdown').hidden = true;
    show('statement', (onlyLimit ? 'You have used the ' + durationWords(rule.closeAfterSec) + ' of your timer.' : 'The block has ended.') +
      (rule ? ' ' + (onlyLimit ? 'It' : 'Your ' + durationWords(rule.closeAfterSec, true) + ' timer') + ' starts again when you go back.' : ''), 'statement ok');
    $('why').textContent = onlyLimit ? '' : 'You can navigate back to the site manually.';
    show('lockNote', '');
    return false;
  }
  $('card').classList.remove('expired');
  $('countdown').hidden = false;
  $('title').textContent = 'This site is blocked for now';
  show('statement', '');
  $('time').textContent = formatDuration(remaining);
  if (rule?.blockDurationSec) {
    const total = rule.blockDurationSec * 1000;
    $('progressBar').hidden = false;
    $('progress').style.width = Math.min(100, Math.max(0, (1 - (until - now) / total) * 100)) + '%';
  }
  $('why').textContent = rule
    ? 'Your tabs for this site closed after ' + durationWords(rule.closeAfterSec) + ' of active time. The ' +
      durationWords(rule.blockDurationSec, true) + ' block is part of the timer you set.'
    : 'The site timer for this domain is cooling down.';
  show('lockNote', rule?.lockUnblock && isLocked(rule.disableLockedUntil)
    ? 'Early unblock is locked ' + lockedUntilText(rule.disableLockedUntil) : '');
  return true;
}

if (adult) {
  announceAdultBlock();
  renderAdultBlock();
  setInterval(() => { if (document.visibilityState !== 'hidden') renderAdultBlock(); }, 1000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'hidden') renderAdultBlock(); });
} else {
  syncTimerState();
  if (renderTimer() || !stateSynced) {
    let ticks = 0;
    const id = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      ticks += 1;
      if (ticks % 4 === 0) syncTimerState();
      else if (!renderTimer() && stateSynced) clearInterval(id);
    }, 500);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'hidden') syncTimerState(); });
  }
}
