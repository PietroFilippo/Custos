// Shared helpers, attached to global scope (loaded in background + popup + options + blocked).

function uuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function unwrapBrowserUrl(url) {
  let current = typeof url === 'string' ? url.trim() : '';
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (/^view-source:/i.test(current)) {
      current = current.slice('view-source:'.length).trim();
      continue;
    }
    if (/^(?:about:reader|moz-extension:\/\/[^/]+\/readerview\.html)\?/i.test(current)) {
      try {
        const inner = new URL(current).searchParams.get('url');
        if (inner) {
          current = inner.trim();
          continue;
        }
      } catch {}
    }
    break;
  }
  return current;
}

function hostFromUrl(url) {
  try {
    const parsed = new URL(unwrapBrowserUrl(url));
    // "x.com." is the same site as "x.com"; a trailing dot must not escape rules.
    return /^https?:$/.test(parsed.protocol) ? parsed.hostname.toLowerCase().replace(/\.+$/, '') : null;
  } catch {
    return null;
  }
}

function normalizeRuleDomain(d) {
  if (!d) return '';
  return d
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.+$/, '');
}

function hostMatches(host, ruleDomain) {
  if (!host || !ruleDomain) return false;
  const rd = normalizeRuleDomain(ruleDomain);
  if (!rd) return false;
  return host === rd || host.endsWith('.' + rd);
}

// Shared by enforcement and UI so overlapping domains have the same meaning.
function ruleForHost(rules, host) {
  return rules.reduce((best, rule) => {
    if (!rule.enabled || !hostMatches(host, rule.domain)) return best;
    return !best || normalizeRuleDomain(rule.domain).length > normalizeRuleDomain(best.domain).length
      ? rule : best;
  }, null);
}

function activeBlockForHost(blocks, host, now = Date.now()) {
  let match = null;
  for (const [key, block] of Object.entries(blocks)) {
    if (block.until <= now || !hostMatches(host, key)) continue;
    // A shorter child cooldown never cancels a longer parent cooldown.
    if (!match || block.until > match.block.until ||
        (block.until === match.block.until && key.length > match.key.length)) {
      match = { key, block };
    }
  }
  return match;
}

function formatDuration(totalSec) {
  totalSec = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// Locks go by the websites' time, but their dates are chosen and shown by this
// computer's clock, which may be hours off: "until 14:00" is when it says 14:00.
let clockOffsetMs = 0;

function setTrustedNow(ms) {
  if (Number.isFinite(ms)) clockOffsetMs = ms - Date.now();
}

function trustedNowMs() {
  return Date.now() + clockOffsetMs;
}

// To the nearest minute, because the websites' time is only known to a second or two.
const shownDate = until => new Date(Math.round((until - clockOffsetMs) / 60000) * 60000);

// Lock copy shared by settings, the popup, and the block page.
// Long locks show their year so "until 3 Nov" is never ambiguous.
const yearOf = date => (date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {});

function formatLockDate(until) {
  const date = shownDate(until);
  return date.toLocaleString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', ...yearOf(date),
  });
}

function formatShortDate(until) {
  const date = shownDate(until);
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...yearOf(date) });
}

// "4 d 11 h", "3 h 5 min", "12 min"; never rounds a live lock down to zero.
function formatTimeLeft(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60000));
  if (minutes < 60) return minutes + ' min';
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + ' h' + (minutes % 60 ? ' ' + (minutes % 60) + ' min' : '');
  const days = Math.floor(hours / 24);
  return days + ' d' + (hours % 24 ? ' ' + (hours % 24) + ' h' : '');
}

// A lock can outlast its date for a moment: the system clock alone does not end
// one, a website has to confirm the time first.
const confirmTime = 'open any website to confirm the time';

function lockTimeLeft(ms) {
  return ms > 0 ? formatTimeLeft(ms) + ' left' : confirmTime;
}

// "Locked " + this, where no time left is shown beside it.
function lockedUntilText(until) {
  return 'until ' + formatLockDate(until) + (until > trustedNowMs() ? '' : ' (' + confirmTime + ')');
}

// Single unit for compact chips: "6 d", "4 h", "12 min".
function formatTimeLeftShort(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60000));
  if (minutes < 60) return minutes + ' min';
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? hours + ' h' : Math.floor(hours / 24) + ' d';
}
