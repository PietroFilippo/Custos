// X media coordinator. Modes: 'off'; 'labeled' hides only media X itself
// marks mature; 'full' additionally classifies images, video posters, and up
// to three frames from a detached low-bandwidth video probe. The visible X
// player is never used, decoded, or seeked by Custos.
const xProtectionCoordinatorVersion = 'media-controls-v2';
let mode = 'off';
let settings = { replaceText: false, blockLike: false, sacredArt: false, groupMedia: false, sensitivity: 'balanced' };
let protectionKey = null;
let operationId = 0;
const sensitiveUrls = new Set();
const sensitiveTweetIds = new Set();
// Session-level visual verdicts: tweet IDs whose direct-video probe returned
// a confirmed mature verdict. Remounted media (Media tab grid, re-rendered
// detail view) is protected from this set without re-probing the video.
// Safe verdicts are never stored here; only 'protect' promotes.
const visuallyProtectedTweetIds = new Set();
const directVideoSourcesByTweetId = new Map();
// Per-video sources keyed by the normalized poster the page also renders.
const directVideoSourcesByPoster = new Map();
// Pending roots waiting for the IntersectionObserver; swept when X removes them.
const observedRoots = new Set();
const directVideoSourceWaitersByTweetId = new Map();
const directVideoVerdictCache = new Map();
const directVideoProbeInFlight = new Map();
const activeDetachedVideoProbes = new Set();
const sacredArtByRoot = new WeakMap();
const blockedPlaybackStateByMedia = new WeakMap();
const rootRecords = new WeakMap();
const rootDecisions = new WeakMap();
const videoDecisionsByTweetId = new Map();
const verifiedSafeMediaKeys = new Set();
const warningPattern = /(?:sensitive content|content warning|warning\s*:\s*(?:nudity|adult content)|may contain sensitive|potentially sensitive)/i;
const maxDirectVideoEntries = 500;
const maxSensitiveLabels = 5000;
// Media cells of X's earlier web client, found by their test IDs. Link-preview
// images are media cells too (never the whole card, whose text and link must
// stay untouched). The client X shipped in late 2026 has no test IDs; its
// media is found by the media files themselves (see genericMediaRootFor).
const mediaSelector = '[data-testid="tweetPhoto"], [data-testid="videoComponent"], [data-testid="videoPlayer"], ' +
  '[data-testid="card.layoutLarge.media"], [data-testid="card.layoutSmall.media"]';
const mediaElementSelector = 'img[src], video, source[src]';
// Post media by file: photos, video and GIF posters, and link-card images on
// X's image host, plus every <video>. X has changed its markup several times;
// these paths have stayed the same.
const postMediaPathPattern = /^\/(?:media|tweet_video_thumb|ext_tw_video_thumb|amplify_video_thumb|card_img)\//;
const postMediaCandidateSelector = 'img[src*="/media/"], img[src*="_video_thumb/"], img[src*="/card_img/"], video';
// Post text: the earlier client's test ID, or the language-tagged text block
// both clients render (X tags post text with its detected language). A var,
// so x-interactions.js and x-profile-protection.js share it.
var postTextSelector = '[data-testid="tweetText"], div[lang][dir]';
// Only Like is blocked; Unlike stays usable. X's 2026 client marks a liked
// post's button aria-pressed="true".
const likeButtonSelector = '[data-testid="like"], [data-engagement-action="like"] button:not([aria-pressed="true"])';
const statusPathPattern = /\/status\/(\d+)(?:\/(?:photo|video)\/\d+)?/;
const statusLinkSelector = 'a[href*="/status/"]';
// The late-2026 client names each post and quoted card on its wrapper.
const statusWrapperSelector = '[data-href*="/status/"]';
// The video probe is Custos's own hidden copy of a video, sampled for frames:
// never post media, wherever it sits.
const extensionUiSelector = '.tabcloser-media-overlay, .tabcloser-lightbox, .tabcloser-controls, .tabcloser-video-probe';

const xMetadataDebugPrefix = '[Custos DEBUG metadata-v1]';

function xMetadataDebug(event, details = {}) {
  console.debug(xMetadataDebugPrefix, JSON.stringify({ event, ...details }));
}

function waitForEvent(target, successEvent, errorEvent, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(false, new Error(successEvent + ' timeout')), timeoutMs);
    function finish(ok, value) {
      clearTimeout(timeout);
      target.removeEventListener(successEvent, onSuccess);
      if (errorEvent) target.removeEventListener(errorEvent, onError);
      ok ? resolve(value) : reject(value);
    }
    function onSuccess(event) { finish(true, event); }
    function onError() { finish(false, new Error(errorEvent || 'media error')); }
    target.addEventListener(successEvent, onSuccess, { once: true });
    if (errorEvent) target.addEventListener(errorEvent, onError, { once: true });
  });
}

function statusIdFromHref(href) {
  return href.match(statusPathPattern)?.[1] || null;
}

function statusIdFor(node) {
  const directLink = node.closest?.(statusLinkSelector);
  const directId = directLink ? statusIdFromHref(directLink.getAttribute('href') || '') : null;
  if (directId) return directId;
  const wrapper = node.closest?.(statusWrapperSelector);
  const wrapperId = wrapper ? statusIdFromHref(wrapper.getAttribute('data-href') || '') : null;
  if (wrapperId) return wrapperId;
  const article = node.closest?.('article');
  const layer = article ? tweetLayerFor(node, article) : null;
  const articleLink = layer && [...layer.querySelectorAll(statusLinkSelector)]
    .find(link => tweetLayerFor(link, article) === layer);
  if (articleLink) return statusIdFromHref(articleLink.getAttribute('href') || '');
  // X's late-2026 client places the photo/video link as a sibling of the
  // media's inert wrapper, and on Media-tab grids there is no enclosing
  // <article>. When genericMediaRootFor claims the outer cell, that link is
  // inside `node`; when `node` is the inner inert wrapper, it is a sibling
  // empty overlay anchor.
  if (node instanceof Element && !pageLevel(node) && !node.matches('article, [role="article"], [role="dialog"], dialog, [aria-modal="true"]')) {
    const innerIds = new Set();
    for (const link of node.querySelectorAll(statusLinkSelector)) {
      const id = statusIdFromHref(link.getAttribute('href') || '');
      if (id) innerIds.add(id);
      if (innerIds.size > 1) break;
    }
    if (innerIds.size === 1) return [...innerIds][0];
    let current = node;
    for (let depth = 0; current && depth < 3; depth += 1, current = current.parentElement) {
      const parent = current.parentElement;
      if (!parent || parent.matches?.(mediaCellBoundarySelector)) break;
      const siblingLink = [...parent.children].find(child =>
        child !== current &&
        child.matches?.(mediaLinkSelector) &&
        !child.querySelector('img, video')
      );
      const siblingId = siblingLink ? statusIdFromHref(siblingLink.getAttribute('href') || '') : null;
      if (siblingId) return siblingId;
    }
  }
  return statusIdFromHref(location.pathname);
}

// X's media-search grid can replace the entire preview with a native mature
// content warning. Those tiles contain no img/video/data-testid media root, so
// they need a deliberately narrow root: a real status link whose own rendered
// text contains one of X's warning phrases, or (in X's late-2026 sibling-link
// markup) the single-status tile wrapping an empty overlay status link and a
// short native warning phrase. This avoids restoring the old catch-all
// status/card discovery that classified avatars and emoji, and never claims
// whole posts that merely mention warning words in their text.
function nativeWarningRootFor(node) {
  if (!(node instanceof Element)) return null;
  if (node.closest('.tabcloser-media-overlay, .tabcloser-lightbox')) return null;
  const link = node.matches(statusLinkSelector) ? node : node.closest(statusLinkSelector);
  const linkId = link ? statusIdFromHref(link.getAttribute('href') || '') : null;
  if (!link || !linkId) return null;
  if (warningPattern.test(link.textContent || '')) return link;
  if ((link.textContent || '').trim() || link.querySelector('img, video')) return null;
  const parent = link.parentElement;
  if (!parent || parent.matches?.(mediaCellBoundarySelector) || parent.querySelector('article, [role="article"]')) return null;
  if (coversViewport(parent)) return null;
  const parentText = (parent.textContent || '').trim();
  if (!parentText || parentText.length > 140 || !warningPattern.test(parentText)) return null;
  for (const other of parent.querySelectorAll(statusLinkSelector)) {
    const otherId = statusIdFromHref(other.getAttribute('href') || '');
    if (otherId && otherId !== linkId) return null;
  }
  return parent;
}

// Checked for every status link during discovery; parse the URL once per page.
let mediaSearchHref = null;
let mediaSearchPage = false;
let mediaGridPage = false;
function refreshMediaPageFlags() {
  if (location.href !== mediaSearchHref) {
    mediaSearchHref = location.href;
    try {
      const page = new URL(location.href);
      mediaSearchPage = page.pathname === '/search' && page.searchParams.get('f') === 'media';
      mediaGridPage = mediaSearchPage || /^\/[A-Za-z0-9_]{1,15}\/media\/?$/i.test(page.pathname);
    } catch {
      mediaSearchPage = false;
      mediaGridPage = false;
    }
  }
}
function isMediaSearchPage() {
  refreshMediaPageFlags();
  return mediaSearchPage;
}
function isMediaGridPage() {
  refreshMediaPageFlags();
  return mediaGridPage;
}

function searchMediaRootFor(node) {
  if (!(node instanceof Element) || !isMediaSearchPage()) return null;
  if (node.closest('.tabcloser-media-overlay, .tabcloser-lightbox')) return null;
  const link = node.matches(statusLinkSelector) ? node : node.closest(statusLinkSelector);
  if (!link || !statusIdFromHref(link.getAttribute('href') || '')) return null;
  if (link.querySelector(mediaSelector)) return null;
  const hasVideo = !!link.querySelector('video, [data-testid="videoComponent"], [data-testid="videoPlayer"]');
  const hasMediaImage = [...link.querySelectorAll('img[src]')].some(image => !decorativeImage(image));
  return hasVideo || hasMediaImage ? link : null;
}

// The page itself is never a media cell. X places some media files directly
// under <html> or <body> (preloads, for one); a cell there would blur and
// shield the whole page. Such a file gets no cell, and the fail-closed rule
// keeps it out of sight.
const pageLevelSelector = 'html, head, body, main';
function pageLevel(element) {
  return element instanceof Element && element.matches(pageLevelSelector);
}

function mediaRootFor(node) {
  const root = findMediaRoot(node);
  return root && !pageLevel(root) ? root : null;
}

function findMediaRoot(node) {
  if (!(node instanceof Element)) return null;
  if (extensionOwnedElement(node)) return null;
  const warningRoot = nativeWarningRootFor(node);
  if (warningRoot) return warningRoot;
  const selected = node.closest(mediaSelector);
  if (selected) return selected;
  const searchMediaRoot = searchMediaRootFor(node);
  if (searchMediaRoot) return searchMediaRoot;
  const link = node.closest(statusLinkSelector);
  const href = link?.getAttribute('href') || '';
  if (/\/status\/\d+\/(?:photo|video)\/\d+/.test(href) && link.querySelector('img, video')) return link;
  // Markup-independent: a media file of X's own (never an emoji, avatar, or
  // other decorative image) gets the cell that holds only it.
  if (node.matches('img, video')) return genericMediaRootFor(node);
  const marked = node.closest('[data-tabcloser-media-state]');
  if (marked) return marked;
  // A layer drawn over the media (video controls, a context-menu target):
  // the one media file inside it.
  if (!node.matches('article, [role="article"], main, body') && !node.querySelector('article')) {
    const inner = [...node.querySelectorAll(postMediaCandidateSelector)].filter(element => mediaKeyFor(element));
    if (inner.length && new Set(inner.map(mediaKeyFor)).size === 1) return genericMediaRootFor(inner[0]);
  }
  return null;
}

// --- Media cells by file, for markup without known test IDs ---
// A media cell is the largest element around a media file that holds no
// other media file and no text beyond a badge ("GIF", "ALT", a duration).
// Images on other hosts, emoji, and avatars never count.
const uniqueVideoKeys = new WeakMap();
let uniqueVideoCounter = 0;

function mediaKeyFor(element) {
  if (!(element instanceof Element) || extensionOwnedElement(element)) return null;
  if (element.tagName === 'VIDEO') {
    const poster = element.getAttribute('poster');
    const key = poster ? TabCloserXMetadata.normalizeMediaUrl(poster) : null;
    if (key) return key;
    if (!uniqueVideoKeys.has(element)) uniqueVideoKeys.set(element, 'video#' + (++uniqueVideoCounter));
    return uniqueVideoKeys.get(element);
  }
  if (element.tagName !== 'IMG' || decorativeImage(element)) return null;
  const value = element.getAttribute('src') || '';
  try {
    const url = new URL(value, location.href);
    if (!url.hostname.endsWith('twimg.com')) return null;
    return TabCloserXMetadata.normalizeMediaUrl(url.href);
  } catch {
    return null;
  }
}

function isPostMediaElement(element) {
  if (element?.tagName === 'VIDEO') return !extensionOwnedElement(element);
  if (element?.tagName !== 'IMG' || decorativeImage(element)) return false;
  try {
    const url = new URL(element.getAttribute('src') || '', location.href);
    return url.hostname === 'pbs.twimg.com' && postMediaPathPattern.test(url.pathname);
  } catch {
    return false;
  }
}

function postMediaWithin(container) {
  const found = [];
  if (container instanceof Element && container.matches(postMediaCandidateSelector)) found.push(container);
  if (container.querySelectorAll) found.push(...container.querySelectorAll(postMediaCandidateSelector));
  return found.filter(isPostMediaElement);
}

function exclusiveTo(container, key) {
  for (const element of container.querySelectorAll('img, video')) {
    const other = mediaKeyFor(element);
    if (other && other !== key) return false;
  }
  return true;
}

// Incremental sibling-only check for genericMediaRootFor: avoids O(D^2)
// re-traversals of inner subtrees at each ancestor step.
function subtreeHasOtherMedia(node, key, skipChild) {
  if (!(node instanceof Element) || node === skipChild || extensionOwnedElement(node)) return false;
  if (node.tagName === 'IMG' || node.tagName === 'VIDEO') {
    const other = mediaKeyFor(node);
    if (other && other !== key) return true;
  }
  for (let child = node.firstElementChild; child; child = child.nextElementSibling) {
    if (child !== skipChild && subtreeHasOtherMedia(child, key, null)) return true;
  }
  return false;
}

const nonLetterPattern = /[\s\d\p{P}\p{S}]/gu;

function countBadgeLetters(node, skipChild, limit, state) {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child === skipChild) continue;
    if (child.nodeType === 3) {
      const data = child.data;
      if (data) {
        state.letters += data.replace(nonLetterPattern, '').length;
        if (state.letters > limit) return false;
      }
    } else if (child.nodeType === 1) {
      if (child.matches(extensionUiSelector)) continue;
      if (!countBadgeLetters(child, null, limit, state)) return false;
    }
  }
  return true;
}

const mediaCellBoundarySelector = 'article, [role="article"], [role="link"], [role="dialog"], dialog, [aria-modal="true"], main, body, html';

// A media cell is never a full-screen layer such as X's photo viewer:
// covering that would cover the viewer's own buttons, and the page with it.
function coversViewport(element) {
  const rect = element.getBoundingClientRect();
  return rect.width >= innerWidth * 0.9 && rect.height >= innerHeight * 0.9;
}

function genericMediaRootFor(element) {
  if (!isPostMediaElement(element)) return null;
  const key = mediaKeyFor(element);
  if (!key || !element.parentElement || pageLevel(element.parentElement)) return null;
  // Keep a cell that already carries a verdict while it still holds only
  // this media, so a re-render never moves the verdict to another element.
  const marked = element.parentElement.closest('[data-tabcloser-media-state]');
  if (marked && !marked.matches(mediaSelector) && exclusiveTo(marked, key)) return marked;
  if (marked && !marked.matches(mediaSelector) && !marked.matches(statusLinkSelector)) releaseRoot(marked);
  const start = element.parentElement;
  const chain = [start];
  const letterState = { letters: 0 };
  let textOk = countBadgeLetters(start, null, 6, letterState);
  for (let depth = 0; depth < 12; depth += 1) {
    const prev = chain[chain.length - 1];
    const parent = prev.parentElement;
    if (!parent || parent.matches(mediaCellBoundarySelector)) break;
    if (subtreeHasOtherMedia(parent, key, prev)) break;
    if (!textOk || !countBadgeLetters(parent, prev, 6, letterState)) {
      textOk = false;
      break;
    }
    chain.push(parent);
  }
  // Measured once for the candidate, not at every step: a layout read per
  // ancestor would slow discovery on a long timeline.
  while (chain.length > 1 && coversViewport(chain[chain.length - 1])) chain.pop();
  return chain[chain.length - 1];
}

// A cell that turned out to hold more than one media file (X added a second
// one later) loses its verdict; each file then gets a cell of its own.
function releaseRoot(root) {
  overlayFor(root)?.remove();
  clearOverlayHost(overlayHostFor(root));
  restoreRootPlayback(root);
  untrackBlurSize(root);
  intersectionObserver.unobserve(root);
  observedRoots.delete(root);
  rootRecords.delete(root);
  delete root.dataset.tabcloserMediaState;
  delete root.dataset.tabcloserMediaReason;
}

function decorativeImage(image) {
  if (extensionOwnedElement(image)) return true;
  const value = image.currentSrc || image.src || '';
  try {
    const url = new URL(value);
    return url.hostname === 'abs.twimg.com' ||
      url.pathname.startsWith('/emoji/') ||
      url.pathname.startsWith('/profile_images/') ||
      url.pathname.startsWith('/semantic_core_img/') ||
      url.pathname.startsWith('/hashflags/');
  } catch {
    return false;
  }
}

function extensionOwnedElement(element) {
  return !!element?.closest?.(extensionUiSelector);
}

function mediaElementsWithin(root, selector) {
  return [
    ...(root.matches?.(selector) ? [root] : []),
    ...root.querySelectorAll(selector),
  ].filter(element => !extensionOwnedElement(element));
}

function sourceValues(root) {
  const values = [];
  for (const element of mediaElementsWithin(root, mediaElementSelector)) {
    for (const value of TabCloserXMediaUtils.preferredMediaSources(element)) {
      if (value && !values.includes(value)) values.push(value);
    }
  }
  return values;
}

function rootFingerprint(root) {
  const shape = 'images=' + mediaElementsWithin(root, 'img[src]').length +
    ',videos=' + mediaElementsWithin(root, 'video').length;
  return [statusIdFor(root) || 'none', shape,
    ...sourceValues(root).map(value => TabCloserXMetadata.normalizeMediaUrl(value) || value)].join('|');
}

function stableMediaVerificationKey(root) {
  const tweetId = statusIdFor(root);
  if (!tweetId) return null;
  const poster = mediaElementsWithin(root, 'video')
    .map(video => video.poster)
    .find(Boolean);
  const stableSource = poster || sourceValues(root).find(value => value && !value.startsWith('blob:'));
  if (!stableSource) return null;
  const normalized = TabCloserXMetadata.normalizeMediaUrl(stableSource) || stableSource;
  return tweetId + '|' + normalized;
}

// Separate thumbnail-only safe keys from full video-probe safe keys so a
// poster-only Media-tab or quote-card tile can never exempt an opened <video>
// player from real MP4 frame probing.
function rememberVerifiedSafeMedia(root, fullVideoVerified = false) {
  const key = stableMediaVerificationKey(root);
  if (!key) return;
  const isVideo = isVideoRoot(root);
  const entries = !isVideo || fullVideoVerified
    ? ['video|' + key, 'thumb|' + key]
    : ['thumb|' + key];
  for (const entry of entries) {
    verifiedSafeMediaKeys.delete(entry);
    verifiedSafeMediaKeys.add(entry);
  }
  while (verifiedSafeMediaKeys.size > 1000) {
    verifiedSafeMediaKeys.delete(verifiedSafeMediaKeys.values().next().value);
  }
}

function hasVerifiedSafeMedia(root) {
  const key = stableMediaVerificationKey(root);
  if (!key) return false;
  const needsFullVideo = mediaElementsWithin(root, 'video').length > 0 ||
    (isMediaGridPage() && isVideoRoot(root) && !!(directVideoSourcesByPoster.get(posterKeyFor(root)) || directVideoSourcesByTweetId.get(statusIdFor(root))));
  const videoEntry = 'video|' + key;
  const thumbEntry = 'thumb|' + key;
  const matched = verifiedSafeMediaKeys.has(videoEntry)
    ? videoEntry
    : (!needsFullVideo && verifiedSafeMediaKeys.has(thumbEntry) ? thumbEntry : null);
  if (!matched) return false;
  verifiedSafeMediaKeys.delete(matched);
  verifiedSafeMediaKeys.add(matched);
  return true;
}

function mediaUrlIsSensitive(root) {
  return sourceValues(root).some(value => sensitiveUrls.has(TabCloserXMetadata.normalizeMediaUrl(value)));
}

// X's possibly_sensitive label hard-blocks: videos with innocent poster frames
// and borderline images can only be caught reliably through it, and that
// recall is worth the occasional author who over-labels harmless posts.
function metadataProtects(root) {
  const tweetId = statusIdFor(root);
  return warningPattern.test(root.textContent || '') ||
    mediaUrlIsSensitive(root) ||
    (!!tweetId && sensitiveTweetIds.has(tweetId));
}

function rememberVisuallyProtectedTweet(tweetId) {
  const id = tweetId == null ? null : String(tweetId);
  if (!id) return;
  visuallyProtectedTweetIds.delete(id);
  visuallyProtectedTweetIds.add(id);
  while (visuallyProtectedTweetIds.size > 500) {
    visuallyProtectedTweetIds.delete(visuallyProtectedTweetIds.values().next().value);
  }
}

function visualVerdictProtects(root) {
  const tweetId = statusIdFor(root);
  return !!tweetId && visuallyProtectedTweetIds.has(tweetId);
}

const mediaLinkSelector = 'a[href*="/status/"][href*="/photo/"], a[href*="/status/"][href*="/video/"]';

function overlayHostFor(root) {
  // X's clickable photo/video cell is usually an ancestor link that is taller
  // than the media root; the overlay must cover (and the blocker must guard)
  // that whole cell, not just the root. Only a photo or video link counts: a
  // link to the post itself could wrap its text too.
  if (root.matches?.(statusLinkSelector)) return root;
  const link = root.closest?.(mediaLinkSelector);
  if (link) return link;
  // X's late-2026 client marks the media's own wrapper inert and lays the
  // photo link over it as a sibling. A cover inside the inert wrapper could
  // not be clicked (every click would open X's viewer instead), so it goes on
  // the cell holding both, above the link, as long as that cell holds no
  // other media.
  const parent = root.parentElement;
  if (!parent || parent.matches(mediaCellBoundarySelector)) return root;
  const linkLayer = [...parent.children].some(child => child !== root && child.matches(mediaLinkSelector));
  if (!linkLayer && !root.hasAttribute?.('inert')) return root;
  return postMediaWithin(parent).every(element => root.contains(element)) ? parent : root;
}

function overlayFor(root) {
  return [...overlayHostFor(root).children].find(child => child.classList?.contains('tabcloser-media-overlay')) || null;
}

// getComputedStyle forces a style recalculation of the page, so each host is
// measured once when it first gets a cover, not on every redraw.
function activateOverlayHost(host) {
  if (host.hasAttribute('data-tabcloser-overlay-host')) return;
  host.setAttribute('data-tabcloser-overlay-host', '');
  const position = getComputedStyle(host).position;
  if (!position || position === 'static') host.setAttribute('data-tabcloser-overlay-host', 'static');
}

function clearOverlayHost(host) {
  host.removeAttribute('data-tabcloser-overlay-host');
}

// CSS blur radii are absolute: a radius that erases a timeline thumbnail
// leaves silhouettes readable in the full-screen viewer. The stylesheet
// scales the blur from each hidden cell's shorter side.
// Only protected media is tracked. X removes posts while scrolling; a
// removed element reports a final zero size and is released here, so the
// observer never keeps detached posts (and their images) alive.
const blurSizeObserver = typeof ResizeObserver === 'function'
  ? new ResizeObserver(entries => {
    for (const entry of entries) {
      if (!entry.target.isConnected) blurSizeObserver.unobserve(entry.target);
      else setBlurSize(entry.target, entry.contentRect);
    }
  })
  : null;

function setBlurSize(root, rect) {
  const side = Math.min(rect?.width || 0, rect?.height || 0);
  if (side > 0) root.style.setProperty('--tabcloser-media-side', Math.round(side) + 'px');
}

function trackBlurSize(root) {
  setBlurSize(root, root.getBoundingClientRect?.());
  blurSizeObserver?.observe(root);
}

function untrackBlurSize(root) {
  blurSizeObserver?.unobserve(root);
  root.style?.removeProperty('--tabcloser-media-side');
}

function hashString(value) {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  return hash;
}

function sacredArtKeyFor(root) {
  const link = root.closest?.(statusLinkSelector);
  const statusPath = (link?.getAttribute('href') || '').match(statusPathPattern)?.[0];
  if (statusPath) return statusPath;
  const tweetId = statusIdFor(root);
  if (tweetId) return '/status/' + tweetId;
  const stableSource = sourceValues(root)
    .map(value => TabCloserXMetadata.normalizeMediaUrl(value) || value)
    .find(value => value && !value.startsWith('blob:'));
  return stableSource || rootFingerprint(root);
}

// Applying an undecoded painting paints progressively (visible white bands
// while scrolling). Each painting is fetched and decoded off-thread once;
// the dark overlay backdrop covers the wait, then the image appears whole.
const decodedArtUrls = new Set();
const artDecodesInFlight = new Map();

function decodeArtUrl(url) {
  if (decodedArtUrls.has(url)) return null;
  let pending = artDecodesInFlight.get(url);
  if (!pending) {
    pending = new Promise(resolve => {
      const image = new Image();
      const finish = () => {
        artDecodesInFlight.delete(url);
        // Errors also settle as "decoded": applying anyway beats retry loops.
        decodedArtUrls.add(url);
        resolve();
      };
      image.addEventListener('load', () => {
        const decoded = typeof image.decode === 'function' ? image.decode() : Promise.resolve();
        Promise.resolve(decoded).catch(() => {}).then(finish);
      }, { once: true });
      image.addEventListener('error', finish, { once: true });
      image.src = url;
    });
    artDecodesInFlight.set(url, pending);
  }
  return pending;
}

function paintArtworkWhenReady(url, layers) {
  // Painting a detached layer is harmless (the node is simply discarded), so
  // no connectivity guard: the layers may be appended to the host after this
  // runs synchronously for an already-decoded painting.
  const apply = () => {
    for (const layer of layers) layer.style.backgroundImage = 'url("' + url + '")';
  };
  const pending = decodeArtUrl(url);
  if (!pending) apply();
  else pending.then(apply);
}

// Art entries are generated with their aspect ratio; plain strings (older
// lists, test fixtures) have an unknown aspect and match any cell shape.
function artEntryFile(entry) {
  return typeof entry === 'string' ? entry : entry?.file;
}

function artEntryAspect(entry) {
  const aspect = typeof entry === 'string' ? null : entry?.aspect;
  return Number.isFinite(aspect) && aspect > 0 ? aspect : null;
}

function aspectBucket(aspect) {
  if (aspect < 0.8) return 'tall';
  if (aspect > 1.25) return 'wide';
  return 'square';
}

// X's media cells come in a handful of shapes (16:9 timeline video, 9:16
// vertical video, square grid tiles). Matching the painting's orientation to
// the cell keeps the artwork large instead of a thin strip inside backdrop.
function cellAspectBucketFor(root) {
  const rect = overlayHostFor(root).getBoundingClientRect?.();
  if (!rect || !rect.width || !rect.height) return null;
  return aspectBucket(rect.width / rect.height);
}

// Each post keeps its painting for the session, even when X remounts it.
const sacredArtByKey = new Map();
// Active overlays carrying artwork, tracked in memory to avoid whole-document
// querySelectorAll sweeps on every newly protected media cell.
const activeArtOverlays = new Set();
let cachedArtIndex = null;

function getSacredArtIndex() {
  const artList = globalThis.TabCloserSacredArt || [];
  if (cachedArtIndex && cachedArtIndex.source === artList && cachedArtIndex.length === artList.length) {
    return cachedArtIndex;
  }
  const buckets = { tall: [], wide: [], square: [] };
  const byFile = new Map();
  for (let i = 0; i < artList.length; i += 1) {
    const entry = artList[i];
    const aspect = artEntryAspect(entry);
    if (aspect != null) buckets[aspectBucket(aspect)].push(entry);
    if (entry && typeof entry === 'object' && entry.file) byFile.set(entry.file, entry);
  }
  cachedArtIndex = { source: artList, length: artList.length, buckets, byFile };
  return cachedArtIndex;
}

// Paintings currently shown on the page, so two posts on screen never share one.
function paintingsInUse() {
  const used = new Set();
  for (const overlay of activeArtOverlays) {
    if (!overlay.isConnected || !overlay.dataset.tabcloserArt) {
      activeArtOverlays.delete(overlay);
      continue;
    }
    used.add(overlay.dataset.tabcloserArt);
  }
  return used;
}

// Stable per-post pick: the hash chooses a starting painting; if another post
// on the page already shows it, the next unused painting of the same shape is
// taken. Re-renders never shuffle the artwork.
function sacredArtUrlFor(root) {
  const artList = globalThis.TabCloserSacredArt || [];
  if (!artList.length) return null;
  const existing = sacredArtByRoot.get(root);
  if (existing) return existing;
  const key = sacredArtKeyFor(root);
  const remembered = sacredArtByKey.get(key);
  if (remembered) {
    sacredArtByRoot.set(root, remembered);
    return remembered;
  }
  const index = getSacredArtIndex();
  const bucket = cellAspectBucketFor(root);
  const fitting = bucket ? index.buckets[bucket] : [];
  const candidates = fitting.length ? fitting : artList;
  const start = hashString(key) % candidates.length;
  const inUse = paintingsInUse();
  const urlOf = entry => browser.runtime.getURL('assets/sacred-art/' + artEntryFile(entry));
  let url = urlOf(candidates[start]);
  for (let step = 0; step < candidates.length; step += 1) {
    const candidate = urlOf(candidates[(start + step) % candidates.length]);
    if (!inUse.has(candidate)) { url = candidate; break; }
  }
  sacredArtByRoot.set(root, url);
  sacredArtByKey.set(key, url);
  trimOldestMapEntries(sacredArtByKey, 2000);
  return url;
}

// The credit for a painting URL, from the generated art list.
function paintingCredit(url) {
  const file = decodeURIComponent(String(url).split('/').pop());
  return getSacredArtIndex().byFile.get(file) || null;
}

// Clicking censored media opens our own viewer with the painting, never X's
// photo modal (which would show the real media).
let lightbox = null;
let lightboxOpener = null;

function closeLightbox() {
  if (!lightbox) return;
  lightbox.remove();
  lightbox = null;
  const opener = lightboxOpener;
  lightboxOpener = null;
  if (opener?.isConnected && typeof opener.focus === 'function') {
    opener.focus({ preventScroll: true });
  }
}

function openLightbox(url) {
  closeLightbox();
  lightboxOpener = document.activeElement instanceof Element ? document.activeElement : null;
  lightbox = document.createElement('div');
  lightbox.className = 'tabcloser-lightbox';
  lightbox.setAttribute('role', 'dialog');
  lightbox.setAttribute('aria-modal', 'true');
  lightbox.setAttribute('aria-label', 'Painting shown in place of hidden media');
  const image = document.createElement('img');
  image.src = url;
  image.alt = 'Sacred art shown in place of hidden media';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'tabcloser-lightbox-close';
  close.textContent = 'Close';
  const figure = document.createElement('figure');
  figure.className = 'tabcloser-lightbox-figure';
  figure.appendChild(image);
  // Credit the work: title, artist, date, and the museum that shares it.
  const credit = paintingCredit(url);
  if (credit?.title) {
    image.alt = credit.title + (credit.artist ? ', ' + credit.artist : '');
    const caption = document.createElement('figcaption');
    caption.className = 'tabcloser-lightbox-caption';
    caption.addEventListener('click', event => event.stopPropagation());
    const title = document.createElement('strong');
    title.textContent = credit.title;
    caption.append(title, ' — ' + [credit.artist, credit.date].filter(Boolean).join(', ') + (credit.museum ? ' · ' : ''));
    if (credit.museum) {
      const link = document.createElement('a');
      link.href = credit.url || '#';
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = credit.museum;
      caption.appendChild(link);
    }
    figure.appendChild(caption);
  }
  lightbox.append(figure, close);
  lightbox.addEventListener('click', closeLightbox);
  document.documentElement.appendChild(lightbox);
  close.focus({ preventScroll: true });
}

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && lightbox) {
    event.stopImmediatePropagation();
    closeLightbox();
  }
}, true);

function quoteForKey(key) {
  const quotes = globalThis.TabCloserQuotes || [];
  if (!quotes.length) return null;
  return quotes[hashString(key) % quotes.length];
}

// A quoted tweet is a nested card inside the same <article>; text replacement
// must stay within the censored media's own layer (main tweet vs quoted card).
function tweetLayerFor(node, article) {
  let current = node;
  while (current && current !== article) {
    // A quoted post: a div[role=link] card, or (late-2026 client) a nested <article>.
    if (current instanceof Element && current.matches('div[role="link"], article')) return current;
    current = current.parentElement;
  }
  return article;
}

// The media viewer (photo/video detail overlay) can live outside the tweet's
// <article>; the matching article is then found by its own status link so the
// post text can still be replaced.
function articleForStatusId(statusId) {
  if (!statusId) return null;
  for (const link of document.querySelectorAll('article a[href*="/status/' + statusId + '"]')) {
    if (statusIdFromHref(link.getAttribute('href') || '') !== statusId) continue;
    const article = link.closest('article');
    if (article) return article;
  }
  return null;
}

function applyQuoteFor(root) {
  if (!settings.replaceText || !(root instanceof Element)) return;
  const statusId = statusIdFor(root);
  let article = root.closest('article');
  let layer = article ? tweetLayerFor(root, article) : null;
  if (!article) {
    article = articleForStatusId(statusId);
    layer = article;
  }
  if (!article) return;
  const text = [...article.querySelectorAll(postTextSelector)]
    .find(candidate => tweetLayerFor(candidate, article) === layer && !candidate.parentElement?.closest(postTextSelector));
  // X can redraw the text element alone, leaving the old quote behind.
  for (const orphan of article.querySelectorAll('.tabcloser-quote')) {
    if (tweetLayerFor(orphan, article) === layer && !orphan.previousElementSibling?.matches('[data-tabcloser-quoted="yes"]')) orphan.remove();
  }
  if (!text || text.dataset.tabcloserQuoted === 'yes') return;
  const quote = quoteForKey(statusId || text.textContent.slice(0, 40));
  if (!quote) return;
  // Read computed typography BEFORE setting data-tabcloser-hidden-text
  // (display: none) to avoid an extra forced style recalculation.
  const computed = getComputedStyle(text);
  const fontFamily = computed.fontFamily;
  const fontSize = computed.fontSize;
  text.dataset.tabcloserQuoted = 'yes';
  text.setAttribute('data-tabcloser-hidden-text', '');
  const block = document.createElement('div');
  block.className = 'tabcloser-quote';
  // X sets its font on the text element itself, not its container; without
  // this the quote falls back to the browser's default serif.
  block.style.fontFamily = fontFamily;
  block.style.fontSize = fontSize;
  block.textContent = '“' + quote.text + '”';
  const author = document.createElement('div');
  author.className = 'tabcloser-quote-author';
  author.textContent = '— ' + quote.author;
  block.appendChild(author);
  text.insertAdjacentElement('afterend', block);
}

// Restores the quote-replaced text of one tweet layer (the post itself, or a
// quoted card inside it), leaving other layers and manual text hides alone.
function restoreLayerText(article, layer) {
  for (const text of article.querySelectorAll('[data-tabcloser-quoted]')) {
    if (tweetLayerFor(text, article) !== layer) continue;
    delete text.dataset.tabcloserQuoted;
    if (!text.hasAttribute('data-tabcloser-manual-text')) text.removeAttribute('data-tabcloser-hidden-text');
    if (text.nextElementSibling?.classList.contains('tabcloser-quote')) text.nextElementSibling.remove();
  }
}

function restoreAllArticleText() {
  document.querySelectorAll('.tabcloser-quote').forEach(quote => quote.remove());
  document.querySelectorAll('[data-tabcloser-quoted]').forEach(text => {
    delete text.dataset.tabcloserQuoted;
    if (!text.hasAttribute('data-tabcloser-manual-text')) text.removeAttribute('data-tabcloser-hidden-text');
  });
}

function mediaPlayersWithin(root) {
  return [
    ...(root.matches?.('video, audio') ? [root] : []),
    ...root.querySelectorAll('video, audio'),
  ];
}

function blockMediaPlayback(player) {
  if (!blockedPlaybackStateByMedia.has(player)) {
    blockedPlaybackStateByMedia.set(player, {
      muted: player.muted,
    });
  }
  player.pause();
  player.muted = true;
}

function restoreMediaPlayback(player) {
  const state = blockedPlaybackStateByMedia.get(player);
  if (!state) return;
  blockedPlaybackStateByMedia.delete(player);
  player.muted = state.muted;
}

function restoreRootPlayback(root) {
  for (const player of mediaPlayersWithin(root)) restoreMediaPlayback(player);
}

// Like blocking follows the post's own media: a censored quoted card must not
// block liking the post that quotes it.
function ownMediaProtected(article) {
  return !!article && [...article.querySelectorAll('[data-tabcloser-media-state="protected"]')]
    .some(root => tweetLayerFor(root, article) === article);
}

function updateLikeBlock(article) {
  if (article instanceof Element) article.toggleAttribute('data-tabcloser-like-blocked', ownMediaProtected(article));
}

function setRootState(root, state, reason) {
  if (!root?.isConnected || pageLevel(root)) return;
  if (globalThis.TabCloserXInteractions?.manuallyHidden(root)) {
    state = 'protected';
    reason = 'manual';
  }
  root.dataset.tabcloserMediaState = state;
  root.dataset.tabcloserMediaReason = reason || '';
  const host = overlayHostFor(root);
  const existing = overlayFor(root);
  const article = root.closest('article');
  if (state === 'safe') {
    restoreRootPlayback(root);
    untrackBlurSize(root);
    existing?.remove();
    clearOverlayHost(host);
    // Text comes back per tweet layer: a released quoted card restores its own
    // text without touching the quoting post. The protected element can live
    // outside the article (media viewer), so a release must also respect the
    // tweet-level session verdict.
    if (article) {
      const layer = tweetLayerFor(root, article);
      const layerTweetId = statusIdFor(root);
      const stillProtected = (!!layerTweetId &&
        (visuallyProtectedTweetIds.has(layerTweetId) || sensitiveTweetIds.has(layerTweetId))) ||
        [...article.querySelectorAll('[data-tabcloser-media-state="protected"]')].some(other => tweetLayerFor(other, article) === layer);
      if (!stillProtected) restoreLayerText(article, layer);
    }
    updateLikeBlock(article);
    return;
  }
  activateOverlayHost(host);
  if (state === 'protected') trackBlurSize(root);
  else untrackBlurSize(root);
  const overlay = existing || document.createElement('div');
  // Pending media shows through heavily blurred behind a transparent click
  // shield. The notice (and the optional painting) is reserved for confirmed
  // verdicts; a failure verdict that will still be retried renders like the
  // pending state so a successful retry never pops a notice in and out.
  const mature = reason === 'visual' || reason === 'metadata' || reason === 'manual' || reason === 'group';
  const willRetry = state === 'protected' && !mature && retryableReason.test(reason || '') &&
    (rootRecords.get(root)?.retries || 0) < retryDelaysMs.length;
  const shieldOnly = state === 'pending' || willRetry;
  // Blur is the default cover. The painting is a presentation choice layered
  // over the same blurred, protected media.
  const artUrl = state === 'protected' && mature && settings.sacredArt ? sacredArtUrlFor(root) : null;
  delete overlay.dataset.tabcloserArt;
  activeArtOverlays.delete(overlay);
  overlay.className = 'tabcloser-media-overlay' +
    (shieldOnly ? ' tabcloser-media-overlay-pending' : '') +
    (artUrl ? ' tabcloser-media-overlay-art' : '') +
    (!shieldOnly && !artUrl ? ' tabcloser-media-overlay-blur' : '');
  overlay.style.backgroundImage = '';
  overlay.setAttribute('role', 'group');
  const hiddenLabel = reason === 'manual' ? 'Hidden by you' : mature ? 'Sensitive media hidden' : 'Could not check media';
  overlay.setAttribute('aria-label', shieldOnly ? 'Media is being checked by Custos' : hiddenLabel + ' by Custos');
  overlay.textContent = '';
  if (artUrl) {
    // Two layers, one image: a blurred cover backdrop fills the letterbox
    // bars and a contained artwork shows the painting whole. The overlay
    // itself never carries the image — an unblurred cover copy behind the
    // contained one reads as a duplicated painting.
    const backdrop = document.createElement('div');
    backdrop.className = 'tabcloser-overlay-backdrop';
    backdrop.setAttribute('aria-hidden', 'true');
    const artwork = document.createElement('div');
    artwork.className = 'tabcloser-overlay-artwork';
    artwork.setAttribute('aria-hidden', 'true');
    overlay.appendChild(backdrop);
    overlay.appendChild(artwork);
    paintArtworkWhenReady(artUrl, [backdrop, artwork]);
    overlay.dataset.tabcloserArt = artUrl;
    activeArtOverlays.add(overlay);
  }
  if (!shieldOnly) {
    const label = document.createElement('span');
    label.className = 'tabcloser-overlay-label';
    label.textContent = hiddenLabel;
    overlay.appendChild(label);
  }
  overlay.title = reason || '';
  if (!existing) host.appendChild(overlay);
  if (state === 'protected' && mature && reason !== 'manual') applyQuoteFor(root);
  for (const player of mediaPlayersWithin(root)) blockMediaPlayback(player);
  updateLikeBlock(article);
  globalThis.TabCloserXInteractions?.decorate(root, state, reason);
}

function clearAllStates() {
  closeLightbox();
  restoreAllArticleText();
  activeArtOverlays.clear();
  document.querySelectorAll('.tabcloser-media-overlay').forEach(overlay => overlay.remove());
  document.querySelectorAll('[data-tabcloser-overlay-host]').forEach(clearOverlayHost);
  document.querySelectorAll('[data-tabcloser-like-blocked]').forEach(article => article.removeAttribute('data-tabcloser-like-blocked'));
  document.querySelectorAll('[data-tabcloser-media-state]').forEach(root => {
    restoreRootPlayback(root);
    untrackBlurSize(root);
    delete root.dataset.tabcloserMediaState;
    delete root.dataset.tabcloserMediaReason;
  });
}

function protectGroup(root, reason) {
  const article = root.closest('article');
  if (!article) {
    setRootState(root, 'protected', reason);
    return;
  }
  const layer = tweetLayerFor(root, article);
  const layerRoots = candidateRootsWithin(layer).filter(candidate => tweetLayerFor(candidate, article) === layer);
  const roots = layerRoots.length ? layerRoots : [root];
  for (const candidate of roots) {
    if (rootDecisions.has(root)) rootDecisions.set(candidate, rootDecisions.get(root));
    setRootState(candidate, 'protected', reason);
  }
}

function candidateRootsWithin(container) {
  if (!(container instanceof Element || container instanceof Document)) return [];
  if (container instanceof Element && extensionOwnedElement(container)) return [];
  const roots = new Set();
  if (container instanceof Element) {
    const warningRoot = nativeWarningRootFor(container);
    if (warningRoot) roots.add(warningRoot);
    const direct = mediaRootFor(container);
    if (direct) roots.add(direct);
    if (container.matches(mediaSelector)) roots.add(container);
  }
  container.querySelectorAll?.(mediaSelector + ', a[href*="/status/"][href*="/photo/"] img, a[href*="/status/"][href*="/video/"] img, a[href*="/status/"][href*="/video/"] video').forEach(node => {
    const root = mediaRootFor(node);
    if (root) roots.add(root);
  });
  container.querySelectorAll?.(statusLinkSelector).forEach(link => {
    const specialRoot = nativeWarningRootFor(link) || searchMediaRootFor(link);
    if (specialRoot) roots.add(specialRoot);
  });
  // Media files themselves, for markup without known test IDs.
  for (const element of postMediaWithin(container)) {
    const root = mediaRootFor(element);
    if (root) roots.add(root);
  }
  return [...roots];
}

function approvedXMediaUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' &&
      (host === 'pbs.twimg.com' || host === 'video.twimg.com' || host === 'abs.twimg.com' || host.endsWith('.twimg.com'));
  } catch {
    return false;
  }
}

let sharedFrameCanvas = null;
let sharedFrameContext = null;

function getSharedFrameContext(size) {
  if (!sharedFrameCanvas || sharedFrameCanvas.width !== size || sharedFrameCanvas.height !== size) {
    sharedFrameCanvas = document.createElement('canvas');
    sharedFrameCanvas.width = size;
    sharedFrameCanvas.height = size;
    sharedFrameContext = sharedFrameCanvas.getContext('2d', { willReadFrequently: true });
  }
  return sharedFrameContext;
}

function pixelsFromDrawable(drawable) {
  const size = TabCloserXVerdict.MODEL_INPUT_SIZE;
  const context = getSharedFrameContext(size);
  if (!context) throw new Error('canvas unavailable');
  context.drawImage(drawable, 0, 0, size, size);
  return context.getImageData(0, 0, size, size);
}

// Squashing a wide or tall frame into the square model input shrinks and
// distorts the subject, which under-scores skin regions. A second, centered
// square crop restores the subject at model resolution. Square-ish frames
// skip it: their squash already matches the crop.
function centerCropPixelsFromDrawable(drawable) {
  const width = drawable.videoWidth || drawable.naturalWidth || drawable.width || 0;
  const height = drawable.videoHeight || drawable.naturalHeight || drawable.height || 0;
  if (!width || !height) return null;
  const crop = Math.min(width, height);
  if (Math.max(width, height) / crop < 1.3) return null;
  const size = TabCloserXVerdict.MODEL_INPUT_SIZE;
  const context = getSharedFrameContext(size);
  if (!context) return null;
  context.drawImage(drawable, (width - crop) / 2, (height - crop) / 2, crop, crop, 0, 0, size, size);
  return context.getImageData(0, 0, size, size);
}

async function classifyUrl(value, mediaKey) {
  if (approvedXMediaUrl(value)) {
    return browser.runtime.sendMessage({ type: 'classifyXMedia', kind: 'url', mediaKey, url: value });
  }
  throw new Error('external URL requires pixel classification');
}

async function classifyImage(image, keyPrefix) {
  const value = image.currentSrc || image.src;
  const normalized = TabCloserXMetadata.normalizeMediaUrl(value);
  if (value && approvedXMediaUrl(value)) return classifyUrl(value, keyPrefix + '|image|' + normalized);
  if (!image.complete) await waitForEvent(image, 'load', 'error', 10000);
  const imageData = pixelsFromDrawable(image);
  return browser.runtime.sendMessage({
    type: 'classifyXMedia',
    kind: 'frame',
    mediaKey: keyPrefix + '|image-pixels|' + (normalized || 'external'),
    pixels: imageData.data,
    width: imageData.width,
    height: imageData.height,
  });
}

function ensureClassificationActive(isActive) {
  if (!isActive()) throw new Error('classification canceled');
}

function trimOldestMapEntries(map, limit = maxDirectVideoEntries) {
  while (map.size > limit) map.delete(map.keys().next().value);
}

function rememberDirectVideoSource(tweetId, source) {
  const id = tweetId == null ? null : String(tweetId);
  if (!id || !approvedXMediaUrl(source)) return false;
  directVideoSourcesByTweetId.delete(id);
  directVideoSourcesByTweetId.set(id, source);
  trimOldestMapEntries(directVideoSourcesByTweetId);
  wakeDirectVideoWaiters(id, source);
  return true;
}

function wakeDirectVideoWaiters(tweetId, source) {
  const waiters = directVideoSourceWaitersByTweetId.get(tweetId);
  if (!waiters) return;
  directVideoSourceWaitersByTweetId.delete(tweetId);
  for (const resolve of waiters) resolve(source);
}

function waitForDirectVideoSource(tweetId, timeoutMs = 1500) {
  const existing = directVideoSourcesByTweetId.get(tweetId);
  if (existing) return Promise.resolve(existing);
  return new Promise(resolve => {
    let waiters = directVideoSourceWaitersByTweetId.get(tweetId);
    if (!waiters) {
      waiters = new Set();
      directVideoSourceWaitersByTweetId.set(tweetId, waiters);
    }
    let timer = null;
    const finish = value => {
      if (timer != null) clearTimeout(timer);
      waiters.delete(finish);
      if (!waiters.size) directVideoSourceWaitersByTweetId.delete(tweetId);
      resolve(value);
    };
    waiters.add(finish);
    timer = setTimeout(() => finish(null), timeoutMs);
  });
}

function posterKeyFor(root) {
  const poster = mediaElementsWithin(root, 'video').map(video => video.poster).find(Boolean) ||
    mediaElementsWithin(root, 'img[src]').map(image => image.currentSrc || image.src)
      .find(src => /\/(?:amplify|ext_tw|tweet)_video_thumb\//.test(src));
  return poster ? TabCloserXMetadata.normalizeMediaUrl(poster) : null;
}

async function directVideoSourceForRoot(root, waitForDetail) {
  const byPoster = directVideoSourcesByPoster.get(posterKeyFor(root));
  if (byPoster) return byPoster;
  const tweetId = statusIdFor(root);
  if (!tweetId) return null;
  const existing = directVideoSourcesByTweetId.get(tweetId);
  if (existing) return existing;
  const pageTweetId = statusIdFromHref(location.pathname);
  if (!waitForDetail || pageTweetId !== tweetId) return null;
  const waited = await waitForDirectVideoSource(tweetId);
  // Multi-video posts only arrive keyed by poster; look again after waking.
  return directVideoSourcesByPoster.get(posterKeyFor(root)) || waited;
}

function detachedVideoSampleTimes(duration, fractions) {
  if (!Number.isFinite(duration) || duration <= 0) return [];
  const latest = Math.max(0, duration - 0.1);
  const times = fractions.map(fraction => duration * fraction)
    .map(time => Math.min(latest, Math.max(0, time)))
    .map(time => Math.round(time * 1000) / 1000);
  return [...new Set(times)];
}

const baseSampleFractions = [0.15, 0.5, 0.85];
// Extra frames are only sampled when the base pass scored in the borderline
// band, so unremarkable videos keep the original three-frame cost.
const escalationSampleFractions = [0.3, 0.65, 0.95];
// Several frames each just under the single-frame threshold are strong
// evidence: protect when the mean crosses this fraction of the threshold.
const meanThresholdFraction = 0.7;
const escalationBandFraction = 0.5;
// The center-crop pass zooms the subject, which recovers adult frames the
// squashed pass under-scores — but on innocent vertical videos of people it
// over-scores skin/face closeups. Only frames whose squashed score already
// shows suspicion earn the crop pass.
const cropGateFraction = 0.25;
// A single frame at 2x the threshold protects on its own; a marginal frame
// (between 1x and 2x) is one noisy sample away from a false positive and
// needs a second frame in the escalation band to corroborate it.
const strongProtectFraction = 2;

function boundedDetachedVideoSampleTimes(duration) {
  return detachedVideoSampleTimes(duration, baseSampleFractions);
}

function disposeDetachedVideoProbe(probe) {
  if (!probe) return;
  activeDetachedVideoProbes.delete(probe);
  try {
    probe.removeAttribute('src');
    probe.load();
  } catch {}
  probe.remove();
}

function cancelDetachedVideoProbes() {
  for (const probe of [...activeDetachedVideoProbes]) disposeDetachedVideoProbe(probe);
  for (const waiters of directVideoSourceWaitersByTweetId.values()) {
    for (const resolve of waiters) resolve(null);
  }
  directVideoSourceWaitersByTweetId.clear();
  directVideoProbeInFlight.clear();
}

async function seekDetachedVideoProbe(probe, time) {
  if (Math.abs(probe.currentTime - time) < 0.02 && probe.readyState >= 2) return;
  const seeked = waitForEvent(probe, 'seeked', 'error', 4000);
  probe.currentTime = time;
  await seeked;
  if (probe.readyState < 2) await waitForEvent(probe, 'loadeddata', 'error', 3000);
}

async function sampleDetachedVideoSource(source, control) {
  const probe = document.createElement('video');
  control.probe = probe;
  probe.className = 'tabcloser-video-probe';
  probe.crossOrigin = 'anonymous';
  probe.muted = true;
  probe.preload = 'auto';
  probe.playsInline = true;
  probe.style.cssText = 'position:fixed;width:2px;height:2px;left:-10000px;top:-10000px;opacity:0;pointer-events:none';
  activeDetachedVideoProbes.add(probe);
  probe.src = source;
  document.documentElement.appendChild(probe);
  try {
    if (probe.readyState < 1) await waitForEvent(probe, 'loadedmetadata', 'error', 4000);
    const baseTimes = boundedDetachedVideoSampleTimes(probe.duration);
    if (!baseTimes.length) throw new Error('detached video duration unavailable');
    const mediaKey = TabCloserXMetadata.normalizeMediaUrl(source) || source;
    const threshold = TabCloserXVerdict.presetValues(settings.sensitivity).threshold;
    const meanThreshold = threshold * meanThresholdFraction;
    const escalationBand = threshold * escalationBandFraction;
    const cropGate = threshold * cropGateFraction;
    const strongThreshold = threshold * strongProtectFraction;
    // Lenient videos need two strong full-frame signals. A crop, one spike,
    // or several weak scores are not independent evidence of mature content.
    const lenientVideo = settings.sensitivity === 'lenient';
    const scores = [];
    const frameDetails = [];
    let incomplete = false;
    let marginalProtect = null;
    let strongFullFrames = 0;

    const round = value => Math.round(value * 1000) / 1000;
    const aggregates = () => ({
      maxAdultScore: round(scores.length ? Math.max(...scores) : 0),
      meanAdultScore: round(scores.length ? scores.reduce((sum, value) => sum + value, 0) / scores.length : 0),
    });

    const classifyPixels = (imageData, frameKey) => browser.runtime.sendMessage({
      type: 'classifyXMedia',
      kind: 'frame',
      mediaKey: frameKey,
      pixels: imageData.data,
      width: imageData.width,
      height: imageData.height,
    });
    const matureVerdict = result => result?.verdict === 'protect' && result.reason === 'visual';
    const scoreOf = result => (Number.isFinite(result?.adultScore) ? result.adultScore : 0);

    const classifyFrames = async times => {
      if (!times.length) return null;
      if (!probe.isConnected) throw new Error('detached video probe canceled');
      await seekDetachedVideoProbe(probe, times[0]);
      for (let index = 0; index < times.length; index += 1) {
        const time = times[index];
        if (!probe.isConnected) throw new Error('detached video probe canceled');
        const frameKey = 'direct-video|' + mediaKey + '|t=' + time;
        // Capture full frame (and optional center crop locally, <0.2 ms) BEFORE
        // overlapping the seek for times[index + 1] with remote inference.
        const squashData = pixelsFromDrawable(probe);
        const cropData = !lenientVideo ? centerCropPixelsFromDrawable(probe) : null;
        const resultPromise = classifyPixels(squashData, frameKey);
        const nextSeekPromise = index + 1 < times.length
          ? seekDetachedVideoProbe(probe, times[index + 1]).then(() => null, error => error)
          : null;
        let result = await resultPromise;
        if (result?.reason !== 'visual' || !Number.isFinite(result.adultScore)) incomplete = true;
        const squashScore = scoreOf(result);
        if (squashScore >= strongThreshold && matureVerdict(result)) strongFullFrames += 1;
        let frameScore = squashScore;
        let cropScore = null;
        if (!lenientVideo && !matureVerdict(result) && squashScore >= cropGate && cropData) {
          const cropResult = await classifyPixels(cropData, frameKey + '|crop');
          if (cropResult?.reason !== 'visual' || !Number.isFinite(cropResult.adultScore)) incomplete = true;
          cropScore = scoreOf(cropResult);
          frameScore = Math.max(frameScore, cropScore);
          if (matureVerdict(cropResult)) result = cropResult;
        }
        scores.push(frameScore);
        frameDetails.push({
          t: time,
          squash: round(squashScore),
          crop: cropScore == null ? null : round(cropScore),
        });
        const decided = fields => ({ samplesChecked: scores.length, promote: true, frames: frameDetails, ...aggregates(), ...fields });
        if (lenientVideo) {
          if (strongFullFrames >= 2) {
            return { ...result, verdict: 'protect', reason: 'visual', ...decided({ aggregate: 'strong-consensus' }) };
          }
        } else {
          if (matureVerdict(result)) {
            // A single strong frame is decisive; a marginal one waits for a
            // second suspicious frame before it may protect.
            if (frameScore >= strongThreshold) return { ...result, ...decided({ aggregate: 'max' }) };
            marginalProtect = marginalProtect || result;
          }
          if (marginalProtect && scores.filter(score => score >= escalationBand).length >= 2) {
            return { ...marginalProtect, ...decided({ aggregate: 'confirmed' }) };
          }
          const { meanAdultScore } = aggregates();
          if (scores.length >= 3 && meanAdultScore >= meanThreshold) {
            return { verdict: 'protect', reason: 'visual', ...decided({ aggregate: 'mean' }) };
          }
        }
        if (nextSeekPromise) {
          const seekError = await nextSeekPromise;
          if (seekError) throw seekError;
        }
      }
      return null;
    };

    const baseVerdict = await classifyFrames(baseTimes);
    if (baseVerdict) return baseVerdict;
    if (scores.length && Math.max(...scores) >= escalationBand) {
      control.extendDeadline?.(6000);
      const extraTimes = detachedVideoSampleTimes(probe.duration, escalationSampleFractions)
        .filter(time => !baseTimes.includes(time));
      const escalatedVerdict = await classifyFrames(extraTimes);
      if (escalatedVerdict) return escalatedVerdict;
    }
    if (marginalProtect && !lenientVideo) {
      // Every other frame stayed clean: likely one noisy sample. Censor the
      // mounted player (fail-closed) but do not promote the verdict to the
      // session set, so other surfaces of this tweet get a fresh look.
      return {
        ...marginalProtect,
        samplesChecked: scores.length,
        aggregate: 'max-unconfirmed',
        promote: false,
        frames: frameDetails,
        ...aggregates(),
      };
    }
    return { verdict: 'safe', reason: incomplete ? 'probe-unavailable' : 'visual', probeError: incomplete ? 'Incomplete frame classification' : null, samplesChecked: scores.length, frames: frameDetails, ...aggregates() };
  } catch (error) {
    throw new Error(probe.error?.message || error?.message || 'Video check failed');
  } finally {
    disposeDetachedVideoProbe(probe);
  }
}

function classifyDirectVideoSource(source) {
  const normalized = TabCloserXMetadata.normalizeMediaUrl(source) || source;
  const cacheKey = settings.sensitivity + '|' + normalized;
  const cached = directVideoVerdictCache.get(cacheKey);
  if (cached) {
    directVideoVerdictCache.delete(cacheKey);
    directVideoVerdictCache.set(cacheKey, cached);
    return Promise.resolve(cached);
  }
  const existing = directVideoProbeInFlight.get(cacheKey);
  if (existing) return existing;

  const control = { probe: null };
  let timeout = null;
  const timedOut = new Promise((_, reject) => {
    const arm = delayMs => {
      timeout = setTimeout(() => {
        timeout = null;
        disposeDetachedVideoProbe(control.probe);
        reject(new Error('detached video probe timeout'));
      }, delayMs);
    };
    arm(8000);
    // Borderline escalation samples extra frames; it earns a bounded one-time
    // deadline extension instead of raising the cap for every video.
    control.extendDeadline = extraMs => {
      if (timeout == null) return;
      clearTimeout(timeout);
      arm(extraMs);
    };
  });
  const job = Promise.race([sampleDetachedVideoSource(source, control), timedOut])
    .then(result => {
      directVideoVerdictCache.delete(cacheKey);
      directVideoVerdictCache.set(cacheKey, result);
      trimOldestMapEntries(directVideoVerdictCache);
      return result;
    })
    .catch(error => ({ verdict: 'safe', reason: 'probe-unavailable', probeError: String(error?.message || error).slice(0, 200), samplesChecked: 0 }))
    .finally(() => {
      if (timeout != null) clearTimeout(timeout);
      if (directVideoProbeInFlight.get(cacheKey) === job) directVideoProbeInFlight.delete(cacheKey);
      disposeDetachedVideoProbe(control.probe);
    });
  directVideoProbeInFlight.set(cacheKey, job);
  return job;
}

async function classifyVideoPoster(video, keyPrefix, isActive) {
  ensureClassificationActive(isActive);
  const poster = video.poster;
  if (!poster || !approvedXMediaUrl(poster)) return { verdict: 'safe', reason: 'visual' };
  const normalized = TabCloserXMetadata.normalizeMediaUrl(poster) || poster;
  let result;
  try {
    result = await classifyUrl(poster, keyPrefix + '|poster|' + normalized);
  } catch {
    ensureClassificationActive(isActive);
    return { verdict: 'safe', reason: 'visual' };
  }
  ensureClassificationActive(isActive);
  // Poster inference is a best-effort fallback behind X's post metadata. Only
  // a confirmed visual verdict may block a video; classifier failures must not
  // recreate a permanent "hidden until verified" state.
  return result?.verdict === 'protect' && result.reason === 'visual'
    ? result
    : { verdict: 'safe', reason: 'visual' };
}

// A failed classification (image mid-load, cold classifier, fetch hiccup) must
// not censor forever: retry with backoff. Deterministic verdicts never retry.
const retryDelaysMs = [2000, 8000];
const retryableReason = /^(?:error|timeout)$/;

function scheduleRetry(root) {
  const record = rootRecords.get(root);
  if (!record) return;
  const attempt = record.retries || 0;
  if (attempt >= retryDelaysMs.length) return;
  record.retries = attempt + 1;
  setTimeout(() => {
    if (mode !== 'full' || !root.isConnected || rootRecords.get(root) !== record) return;
    rootRecords.set(root, { ...record, status: 'stale' });
    discoverRoot(root);
  }, retryDelaysMs[attempt]);
}

// Classifier verdicts are per-image, so they only hide their own cell: every
// sibling is independently classified and stands on its own judgment, and a
// false positive must not censor innocent neighbors. Failure verdicts
// (couldn't check) are also root-scoped so a retry can release them. Only X's
// own tweet-level label ('metadata') hides every media cell in that tweet layer.
// "Hide all of a post's media when one is hidden": media keys hidden by a
// classifier verdict, per tweet. Any other media of that tweet is hidden too,
// with the reason 'group'. A quoted card is its own tweet, so it never hides
// the post that quotes it, or the reverse.
const groupTriggersByTweetId = new Map();
// Safe media waiting for the rest of its post to be checked.
const heldRoots = new Set();
let heldTimer = null;

function groupKeyFor(root) {
  return stableMediaVerificationKey(root) || rootFingerprint(root);
}

function groupProtects(root) {
  if (!settings.groupMedia) return false;
  const triggers = groupTriggersByTweetId.get(statusIdFor(root));
  if (!triggers) return false;
  const own = groupKeyFor(root);
  return [...triggers].some(key => key !== own);
}

function layerSiblings(root) {
  const article = root.closest('article');
  if (!article) return [];
  const layer = tweetLayerFor(root, article);
  const tweetId = statusIdFor(root);
  return candidateRootsWithin(layer).filter(candidate => candidate !== root && tweetLayerFor(candidate, article) === layer &&
    statusIdFor(candidate) === tweetId);
}

// Siblings still being checked (held siblings already passed their own check).
function siblingsUndecided(root) {
  return layerSiblings(root).some(sibling => {
    const state = sibling.dataset.tabcloserMediaState;
    return (!state || state === 'pending') && rootRecords.get(sibling)?.status !== 'held';
  });
}

function spreadToSiblings(root) {
  if (!settings.groupMedia) return;
  const tweetId = statusIdFor(root);
  if (!tweetId) return;
  const triggers = groupTriggersByTweetId.get(tweetId) || new Set();
  triggers.add(groupKeyFor(root));
  groupTriggersByTweetId.delete(tweetId);
  groupTriggersByTweetId.set(tweetId, triggers);
  trimOldestMapEntries(groupTriggersByTweetId, 500);
  for (const sibling of layerSiblings(root)) {
    const reason = sibling.dataset.tabcloserMediaReason;
    if (sibling.dataset.tabcloserMediaState === 'protected' && ['visual', 'metadata', 'manual', 'group'].includes(reason)) continue;
    if (groupProtects(sibling)) setRootState(sibling, 'protected', 'group');
  }
  settleHeldRoots();
}

// When the media that hid its post is released (for example by a "Not
// sensitive" mark), the media hidden only because of it is checked again.
function dropGroupTrigger(root) {
  const tweetId = statusIdFor(root);
  const triggers = groupTriggersByTweetId.get(tweetId);
  if (!triggers?.delete(groupKeyFor(root))) return;
  if (!triggers.size) groupTriggersByTweetId.delete(tweetId);
  document.querySelectorAll('[data-tabcloser-media-reason="group"]').forEach(other => {
    if (statusIdFor(other) !== tweetId || groupProtects(other)) return;
    const record = rootRecords.get(other);
    if (record) record.status = 'stale';
    discoverRoot(other);
  });
}

// With the option on, safe media waits (still covered) until every other
// media item of its post has a verdict, so one never shows before another
// hides it.
function releaseSafe(root, reason, remember, fullVideoVerified = false) {
  if (groupProtects(root)) {
    setRootState(root, 'protected', 'group');
    return;
  }
  const record = rootRecords.get(root);
  if (settings.groupMedia && record && siblingsUndecided(root)) {
    record.status = 'held';
    record.release = { reason, remember, fullVideoVerified };
    heldRoots.add(root);
    heldTimer ??= setInterval(settleHeldRoots, 500);
    return;
  }
  if (remember) rememberVerifiedSafeMedia(root, fullVideoVerified);
  dropGroupTrigger(root);
  setRootState(root, 'safe', reason);
}

function settleHeldRoots() {
  for (const root of [...heldRoots]) {
    const record = rootRecords.get(root);
    if (record?.status !== 'held' || !root.isConnected || root.dataset.tabcloserMediaState !== 'pending') {
      heldRoots.delete(root);
      continue;
    }
    if (groupProtects(root)) {
      heldRoots.delete(root);
      record.status = 'grouped';
      setRootState(root, 'protected', 'group');
      continue;
    }
    if (siblingsUndecided(root)) continue;
    heldRoots.delete(root);
    record.status = 'safe';
    if (record.release?.remember) rememberVerifiedSafeMedia(root, record.release.fullVideoVerified === true);
    dropGroupTrigger(root);
    setRootState(root, 'safe', record.release?.reason || 'visual');
  }
  if (!heldRoots.size && heldTimer != null) {
    clearInterval(heldTimer);
    heldTimer = null;
  }
}

function protectUnsafeResult(root, reason) {
  if (reason === 'metadata') {
    protectGroup(root, reason);
    return;
  }
  setRootState(root, 'protected', reason);
  if (retryableReason.test(reason)) scheduleRetry(root);
}

async function classifyRoot(root, fingerprint, token) {
  const isActive = () => mode === 'full' && root.isConnected && rootRecords.get(root)?.token === token &&
    !globalThis.TabCloserXInteractions?.manuallyHidden(root);
  try {
    ensureClassificationActive(isActive);
    if (metadataProtects(root)) {
      protectGroup(root, 'metadata');
      return;
    }
    // Media the user marked "Not sensitive" (once its day-long wait has
    // passed) is released despite a classifier verdict, including the verdict
    // a video gave its whole post. X labels and manual hides still win.
    const marked = !!globalThis.TabCloserXInteractions?.markedNotSensitive?.(root);
    if (!marked && visualVerdictProtects(root)) {
      protectGroup(root, 'visual');
      return;
    }
    const images = [...root.querySelectorAll('img[src]')].filter(image => !decorativeImage(image));
    const videos = [...root.querySelectorAll('video')];
    if (root.matches('img[src]') && !decorativeImage(root)) images.unshift(root);
    if (root.matches('video')) videos.unshift(root);
    if (!images.length && !videos.length) throw new Error('no classifiable media');

    // GIFs are videos too: timeline quote cards show only their tweet_video_thumb
    // image, and a noisy thumbnail must be overrulable by the GIF's frames.
    const isVideo = videos.length > 0 || images.some(image => /\/(?:amplify|ext_tw|tweet)_video_thumb\//.test(image.src));
    const markedSafe = !isVideo && marked;
    let releasedByMark = false;
    let thumbnailVerdict = null;
    let thumbnailMaxScore = 0;
    let fullVideoVerified = false;
    let videoUnavailableReason = '';
    const recordDecision = (result, source) => rootDecisions.set(root, {
      source, ...result, sensitivity: settings.sensitivity,
      threshold: TabCloserXVerdict.presetValues(settings.sensitivity).threshold,
    });
    const classifiedUrls = new Set();
    const classifyPostersAndImages = async imageList => {
      for (const image of imageList) {
        ensureClassificationActive(isActive);
        const rawUrl = image.currentSrc || image.src;
        const normalized = rawUrl ? TabCloserXMetadata.normalizeMediaUrl(rawUrl) : null;
        if (normalized && classifiedUrls.has(normalized)) continue;
        if (normalized) classifiedUrls.add(normalized);
        const result = await classifyImage(image, fingerprint);
        ensureClassificationActive(isActive);
        if (Number.isFinite(result.adultScore) && result.adultScore > thumbnailMaxScore) {
          thumbnailMaxScore = result.adultScore;
        }
        if (result.verdict !== 'safe') {
          if (isVideo && result.reason === 'visual') {
            thumbnailVerdict = result;
            continue;
          }
          if (markedSafe && result.reason === 'visual') {
            releasedByMark = true;
            continue;
          }
          recordDecision(result, 'image');
          protectUnsafeResult(root, result.reason || 'visual');
          if ((result.reason || 'visual') === 'visual') spreadToSiblings(root);
          return true;
        }
      }
      return false;
    };
    const classifyVideoPosters = async () => {
      for (const video of marked ? [] : videos) {
        const posterKey = video.poster ? TabCloserXMetadata.normalizeMediaUrl(video.poster) : null;
        if (posterKey && classifiedUrls.has(posterKey)) continue;
        if (posterKey) classifiedUrls.add(posterKey);
        const result = await classifyVideoPoster(video, fingerprint, isActive);
        ensureClassificationActive(isActive);
        if (result.verdict !== 'safe') {
          thumbnailVerdict = result;
        }
      }
    };

    // Fast path for videos whose direct MP4 source is already known: probe the
    // video frames immediately instead of downloading and classifying a poster
    // that a successful probe would discard anyway. Covers both real <video>
    // players and Media-tab video tiles (whose GraphQL response already gave us
    // their direct MP4 URL). If the probe fails or is incomplete, fall back to
    // classifying the thumbnail/poster lazily.
    const videoPosterKeys = new Set(videos.map(v => v.poster && TabCloserXMetadata.normalizeMediaUrl(v.poster)).filter(Boolean));
    const hasOnlyVideoImages = (videos.length > 0 || (isMediaGridPage() && isVideo)) && images.every(image => {
      const src = image.currentSrc || image.src || '';
      return /\/(?:amplify|ext_tw|tweet)_video_thumb\//.test(src) ||
        (src && videoPosterKeys.has(TabCloserXMetadata.normalizeMediaUrl(src)));
    });
    const immediateDirectVideo = !marked && hasOnlyVideoImages
      ? (directVideoSourcesByPoster.get(posterKeyFor(root)) || directVideoSourcesByTweetId.get(statusIdFor(root)) || null)
      : null;

    if (!immediateDirectVideo) {
      if (await classifyPostersAndImages(images)) return;
      if (metadataProtects(root)) {
        protectGroup(root, 'metadata');
        return;
      }
      // A marked video or GIF is not sampled again: the background already
      // checked its frames when the mark was made.
      await classifyVideoPosters();
    }

    const suspiciousThumbnail = isVideo && videos.length === 0 &&
      thumbnailMaxScore >= TabCloserXVerdict.presetValues(settings.sensitivity).threshold * 0.35;
    const directVideoSource = immediateDirectVideo || (!marked && isVideo && (videos.length > 0 || thumbnailVerdict || isMediaGridPage() || suspiciousThumbnail)
      ? await directVideoSourceForRoot(root, videos.length > 0 || !!thumbnailVerdict)
      : null);
    ensureClassificationActive(isActive);
    if (directVideoSource) {
      const result = await classifyDirectVideoSource(directVideoSource);
      ensureClassificationActive(isActive);
      if (immediateDirectVideo && result.verdict === 'safe' && !(result.reason === 'visual' && result.samplesChecked >= 3)) {
        // Direct probe failed/incomplete on fast path: lazily classify the
        // thumbnail/poster now so a flagged poster still protects the video.
        if (await classifyPostersAndImages(images)) return;
        await classifyVideoPosters();
      }
      recordDecision({ ...result, thumbnailScore: thumbnailVerdict?.adultScore }, 'video frames');
      xMetadataDebug('direct-video-verdict', {
        diagnosticVersion: 'video-consensus-v2',
        sensitivity: settings.sensitivity,
        threshold: TabCloserXVerdict.presetValues(settings.sensitivity).threshold,
        statusId: statusIdFor(root),
        verdict: result.verdict,
        reason: result.reason,
        probeError: result.probeError || null,
        samplesChecked: result.samplesChecked || 0,
        aggregate: result.aggregate || null,
        maxAdultScore: result.maxAdultScore ?? null,
        meanAdultScore: result.meanAdultScore ?? null,
        promoted: result.verdict !== 'safe' && result.promote !== false,
        frames: result.frames || null,
      });
      if (result.verdict !== 'safe') {
        // Direct-video verdicts are tweet-level: remember the ID so remounted
        // media (Media tab thumbnail, re-rendered detail view) is protected
        // without a second probe, and protect the whole tweet layer so the
        // post text is replaced along with the media. Unconfirmed marginal
        // verdicts stay local to this mount: they censor here but never enter
        // the session set.
        if (result.reason === 'visual') {
          videoDecisionsByTweetId.set(statusIdFor(root), rootDecisions.get(root));
          trimOldestMapEntries(videoDecisionsByTweetId);
          if (result.promote !== false) rememberVisuallyProtectedTweet(statusIdFor(root));
          protectGroup(root, 'visual');
        } else {
          protectUnsafeResult(root, result.reason || 'visual');
          if ((result.reason || 'visual') === 'visual') spreadToSiblings(root);
        }
        return;
      }
      // A successfully checked video can overrule a noisy thumbnail. Failed
      // or incomplete probes never count as evidence to dismiss that thumbnail.
      if (result.reason === 'visual' && result.samplesChecked >= 3) {
        thumbnailVerdict = null;
        fullVideoVerified = true;
      } else {
        videoUnavailableReason = result.probeError || 'Video check incomplete';
      }
    }
    if (isVideo && marked) {
      releasedByMark = true;
      thumbnailVerdict = null;
    }
    if (thumbnailVerdict) {
      recordDecision({ ...thumbnailVerdict, fallback: directVideoSource ? 'Video check unavailable: ' + videoUnavailableReason : 'No direct video source available' }, 'video thumbnail');
      protectUnsafeResult(root, 'visual');
      spreadToSiblings(root);
      return;
    }
    ensureClassificationActive(isActive);
    if (rootFingerprint(root) !== fingerprint) {
      discoverRoot(root);
      return;
    }
    if (!metadataProtects(root) && groupProtects(root)) {
      setRootState(root, 'protected', 'group');
      return;
    }
    if (metadataProtects(root) || (root.dataset.tabcloserMediaState === 'protected' && root.dataset.tabcloserMediaReason !== 'group')) {
      protectGroup(root, root.dataset.tabcloserMediaReason || 'metadata');
      return;
    }
    if (!marked && visualVerdictProtects(root)) {
      protectGroup(root, 'visual');
      return;
    }
    const pageStatusId = statusIdFromHref(location.pathname);
    if (pageStatusId) {
      const rootStatusId = statusIdFor(root);
      xMetadataDebug('root-release', {
        pageStatusId,
        rootStatusId,
        statusIdMatches: rootStatusId === pageStatusId,
        rootKind: root.getAttribute?.('data-testid') || root.tagName?.toLowerCase() || null,
        imageCount: images.length,
        videoCount: videos.length,
        knownSensitiveTweet: !!rootStatusId && sensitiveTweetIds.has(rootStatusId),
      });
    }
    // A release by mark is never cached as verified safe: removing the mark
    // must bring the cover back.
    releaseSafe(root, releasedByMark ? 'marked' : 'visual', !releasedByMark, fullVideoVerified);
  } catch (error) {
    if (isActive()) {
      protectUnsafeResult(root, /timeout/i.test(error?.message || '') ? 'timeout' : 'error');
    }
  }
}

// Separate concurrency lanes prevent slow MP4 video probes (1-8 s) from
// starving fast photo classifications (30-80 ms), while higher image concurrency
// feeds the worker's micro-batcher and background fetch pool.
const imageClassificationQueue = [];
const videoClassificationQueue = [];
const maxConcurrentImageClassifications = 6;
const maxConcurrentVideoClassifications = 2;
let activeImageClassifications = 0;
let activeVideoClassifications = 0;
let drainScheduled = false;

function scheduleDrainClassificationQueue() {
  if (drainScheduled) return;
  drainScheduled = true;
  queueMicrotask(() => {
    drainScheduled = false;
    drainClassificationQueue();
  });
}

function drainLane(queue, isVideo) {
  const max = isVideo ? maxConcurrentVideoClassifications : maxConcurrentImageClassifications;
  while (mode === 'full' && (isVideo ? activeVideoClassifications : activeImageClassifications) < max && queue.length) {
    const task = queue.shift();
    const record = rootRecords.get(task.root);
    if (!task.root.isConnected || record?.token !== task.token || record.status !== 'pending') continue;
    record.status = 'classifying';
    if (isVideo) activeVideoClassifications += 1;
    else activeImageClassifications += 1;
    classifyRoot(task.root, task.fingerprint, task.token).finally(() => {
      if (isVideo) activeVideoClassifications -= 1;
      else activeImageClassifications -= 1;
      if (heldRoots.size) settleHeldRoots();
      scheduleDrainClassificationQueue();
    });
  }
}

function drainClassificationQueue() {
  drainLane(imageClassificationQueue, false);
  drainLane(videoClassificationQueue, true);
}

function queueRootClassification(root, record, priority = false) {
  const queue = isVideoRoot(root) ? videoClassificationQueue : imageClassificationQueue;
  const task = { root, fingerprint: record.fingerprint, token: record.token };
  if (priority) queue.unshift(task);
  else queue.push(task);
  drainClassificationQueue();
}

function isNearViewport(entry) {
  const rect = entry?.boundingClientRect;
  if (!rect || (!rect.width && !rect.height)) return false;
  return rect.bottom >= -150 && rect.top <= (globalThis.innerHeight || 900) + 150;
}

const intersectionObserver = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting || mode !== 'full') continue;
    const priority = isNearViewport(entry);
    // X shows a post's photos as a carousel that clips all but the first, so
    // they never intersect until swiped to, and each would show the pending
    // blur first. The post's other media is checked along with the one in view.
    const waiting = layerSiblings(entry.target).filter(sibling => observedRoots.has(sibling));
    for (const root of [entry.target, ...waiting]) {
      intersectionObserver.unobserve(root);
      observedRoots.delete(root);
      const record = rootRecords.get(root);
      if (record?.status === 'pending') queueRootClassification(root, record, priority);
    }
  }
}, { rootMargin: '900px 0px' });

function discoverRoot(root) {
  if (pageLevel(root)) return;
  if (root?.isConnected && globalThis.TabCloserXInteractions?.manuallyHidden(root)) {
    setRootState(root, 'protected', 'manual');
    return;
  }
  if (mode === 'off' || !root?.isConnected) return;
  if (mode === 'labeled') {
    // Labeled tier: only X's own mature label hides media; nothing is queued
    // for classification and unflagged media stays untouched.
    if (metadataProtects(root)) protectGroup(root, 'metadata');
    return;
  }
  const fingerprint = rootFingerprint(root);
  if (!fingerprint || fingerprint === 'none') return;
  if (metadataProtects(root)) {
    protectGroup(root, 'metadata');
    return;
  }
  if (visualVerdictProtects(root) && !globalThis.TabCloserXInteractions?.markedNotSensitive?.(root)) {
    if (videoDecisionsByTweetId.has(statusIdFor(root))) rootDecisions.set(root, videoDecisionsByTweetId.get(statusIdFor(root)));
    if (root.dataset.tabcloserMediaState !== 'protected') {
      xMetadataDebug('session-verdict-applied', { statusId: statusIdFor(root) });
    }
    protectGroup(root, 'visual');
    return;
  }
  if (groupProtects(root)) {
    const token = ++operationId;
    rootRecords.set(root, { fingerprint, status: 'grouped', token, retries: 0 });
    setRootState(root, 'protected', 'group');
    return;
  }
  if (hasVerifiedSafeMedia(root)) {
    const token = ++operationId;
    rootRecords.set(root, { fingerprint, status: 'safe', token, retries: 0 });
    releaseSafe(root, 'visual', false);
    return;
  }
  const previous = rootRecords.get(root);
  const domState = root.dataset.tabcloserMediaState;
  if (previous?.fingerprint === fingerprint && previous.status !== 'stale' && domState) {
    if (metadataProtects(root) && root.dataset.tabcloserMediaState !== 'protected') protectGroup(root, 'metadata');
    // React may rebuild the text node without touching the media; re-apply
    // the quote (idempotent) for confirmed-mature roots.
    const reason = root.dataset.tabcloserMediaReason;
    if (domState === 'protected' && (reason === 'visual' || reason === 'metadata' || reason === 'group')) applyQuoteFor(root);
    return;
  }
  const token = ++operationId;
  // Retry budget carries across re-discoveries of the same media; new media
  // (fingerprint change) starts fresh.
  const retries = previous?.fingerprint === fingerprint ? previous.retries || 0 : 0;
  rootRecords.set(root, { fingerprint, status: 'pending', token, retries });
  setRootState(root, 'pending', 'pending');
  if (metadataProtects(root)) protectGroup(root, 'metadata');
  else {
    intersectionObserver.observe(root);
    observedRoots.add(root);
  }
}

function discoverWithin(container) {
  for (const root of candidateRootsWithin(container)) discoverRoot(root);
  // X can redraw a post's text without touching its media: put the quote
  // back for a layer whose media is already hidden.
  if (settings.replaceText && container instanceof Element) {
    const texts = [...container.querySelectorAll(postTextSelector)];
    const own = container.closest(postTextSelector);
    if (own) texts.push(own);
    for (const text of texts) {
      const article = text.closest('article');
      if (!article || text.dataset.tabcloserQuoted === 'yes') continue;
      const layer = tweetLayerFor(text, article);
      const hidden = [...article.querySelectorAll('[data-tabcloser-media-state="protected"]')].find(root =>
        tweetLayerFor(root, article) === layer && /^(?:visual|metadata)$/.test(root.dataset.tabcloserMediaReason || ''));
      if (hidden) applyQuoteFor(hidden);
    }
  }
}

// X virtualizes timelines: pending media removed before it was ever near the
// viewport must not stay registered with the observer.
function sweepObservedRoots() {
  for (const root of observedRoots) {
    if (root.isConnected) continue;
    intersectionObserver.unobserve(root);
    observedRoots.delete(root);
  }
}

const discoveryQueue = new Set();
let discoveryScheduled = false;

function flushDiscoveryQueue() {
  if (!discoveryScheduled) return;
  discoveryScheduled = false;
  if (mode === 'off') {
    discoveryQueue.clear();
    return;
  }
  const containers = [];
  for (const container of discoveryQueue) {
    if (!container?.isConnected || extensionOwnedElement(container)) continue;
    if (containers.some(parent => parent.contains?.(container))) continue;
    for (let index = containers.length - 1; index >= 0; index -= 1) {
      if (container.contains?.(containers[index])) containers.splice(index, 1);
    }
    containers.push(container);
  }
  discoveryQueue.clear();
  for (const container of containers) discoverWithin(container);
  if (observedRoots.size) sweepObservedRoots();
}

function queueDiscovery(container) {
  if (mode === 'off' || !container?.isConnected || extensionOwnedElement(container)) return;
  discoveryQueue.add(container);
  if (!discoveryScheduled) {
    discoveryScheduled = true;
    // Coalesce mutation bursts into one microtask so discovery runs BEFORE the
    // browser paints the frame (preventing recycled-cell flashes and 4ms clamps).
    queueMicrotask(flushDiscoveryQueue);
  }
}

function scanKnownRootsForMetadata() {
  const roots = new Set();
  const matchedRoots = [];
  const nodes = [...document.querySelectorAll('[data-tabcloser-media-state], ' + mediaSelector), ...postMediaWithin(document)];
  // Media-search tiles carry no media test id; in labels-only mode they are
  // never marked before a label arrives, so they are looked up directly.
  if (isMediaSearchPage()) {
    for (const link of document.querySelectorAll(statusLinkSelector)) {
      const tile = searchMediaRootFor(link);
      if (tile) nodes.push(tile);
    }
  }
  nodes.forEach(node => {
    const root = mediaRootFor(node) || node;
    if (roots.has(root)) return;
    roots.add(root);
    if (mode !== 'off' && metadataProtects(root)) {
      matchedRoots.push({
        statusId: statusIdFor(root),
        rootKind: root.getAttribute?.('data-testid') || root.tagName?.toLowerCase() || null,
      });
      protectGroup(root, 'metadata');
    }
  });
  return { rootsScanned: roots.size, matchedRoots: matchedRoots.slice(0, 20) };
}

// Redraws covers after a presentation-only change (sacred art on/off) without
// discarding any verdict, so no media is classified or probed again.
function refreshProtectedPresentation() {
  closeLightbox();
  document.querySelectorAll('[data-tabcloser-media-state="protected"]').forEach(root => {
    setRootState(root, 'protected', root.dataset.tabcloserMediaReason);
  });
}

function setProtection(config) {
  globalThis.TabCloserXInteractions?.stopReveal();
  const modelEnabled = config?.model?.enabled === true;
  const labeledEnabled = modelEnabled || config?.labeled?.enabled === true || config?.enabled === true;
  const nextSettings = {
    replaceText: config?.replaceText === true,
    blockLike: config?.blockLike === true,
    sacredArt: config?.sacredArt === true,
    groupMedia: config?.groupMedia === true,
    sensitivity: config?.model?.sensitivity || 'balanced',
  };
  const nextMode = modelEnabled ? 'full' : labeledEnabled ? 'labeled' : 'off';
  document.documentElement.toggleAttribute('data-tabcloser-block-like', nextSettings.blockLike && nextMode !== 'off');
  const key = JSON.stringify([nextMode, nextSettings.sensitivity, nextSettings.replaceText, nextSettings.blockLike, nextSettings.groupMedia]);
  // Before the early return: profile protection needs page data even when
  // media protection is unchanged.
  setPagePayloadsWanted(config, nextMode);
  if (key === protectionKey) {
    // Presentation (sacred art) and profile settings never invalidate verdicts.
    const artChanged = settings.sacredArt !== nextSettings.sacredArt;
    settings = nextSettings;
    if (artChanged) refreshProtectedPresentation();
    return;
  }
  protectionKey = key;
  settings = nextSettings;
  mode = nextMode;
  document.documentElement.dataset.tabcloserXProtection = mode;
  xMetadataDebug('protection-state', {
    diagnosticVersion: 'video-consensus-v2',
    sensitivity: settings.sensitivity,
    mode,
    labeledEnabled,
    modelEnabled,
  });
  operationId += 1;
  intersectionObserver.disconnect();
  observedRoots.clear();
  imageClassificationQueue.length = 0;
  videoClassificationQueue.length = 0;
  discoveryQueue.clear();
  discoveryScheduled = false;
  verifiedSafeMediaKeys.clear();
  cancelDetachedVideoProbes();
  directVideoVerdictCache.clear();
  // Settings changes (notably sensitivity) invalidate earlier visual verdicts.
  visuallyProtectedTweetIds.clear();
  videoDecisionsByTweetId.clear();
  groupTriggersByTweetId.clear();
  heldRoots.clear();
  clearAllStates();
  if (mode !== 'off') discoverWithin(document);
  globalThis.TabCloserXInteractions?.refresh();
}


function requeueSafeRootsForDirectVideoSources(tweetIds) {
  if (mode !== 'full' || !tweetIds.size) return;
  const roots = new Set();
  document.querySelectorAll('[data-tabcloser-media-state="safe"], [data-tabcloser-media-state="protected"]').forEach(node => {
    roots.add(mediaRootFor(node) || node);
  });
  for (const root of roots) {
    const tweetId = statusIdFor(root);
    if (!mediaElementsWithin(root, 'video').length && rootDecisions.get(root)?.source !== 'video thumbnail') continue;
    if (!tweetId || !tweetIds.has(tweetId)) continue;
    const verificationKey = stableMediaVerificationKey(root);
    // Already verified by a complete MP4 frame probe: no need to re-probe.
    if (verificationKey && verifiedSafeMediaKeys.has('video|' + verificationKey)) continue;
    const record = rootRecords.get(root);
    if (root.dataset.tabcloserMediaState !== 'safe' && record?.status !== 'safe' && rootDecisions.get(root)?.source !== 'video thumbnail') continue;
    if (verificationKey) {
      verifiedSafeMediaKeys.delete('thumb|' + verificationKey);
      verifiedSafeMediaKeys.delete('video|' + verificationKey);
    }
    if (record) rootRecords.set(root, { ...record, status: 'stale' });
    discoverRoot(root);
  }
}
function addSensitiveMetadata(metadata) {
  const directVideoTweetIds = new Set();
  for (const [tweetId, source] of Object.entries(metadata?.videoSourcesByTweetId || {})) {
    if (rememberDirectVideoSource(tweetId, source) || directVideoSourcesByTweetId.has(String(tweetId))) {
      directVideoTweetIds.add(String(tweetId));
    }
  }
  for (const [rawPoster, entry] of Object.entries(metadata?.videoSourcesByPoster || {})) {
    if (!approvedXMediaUrl(entry?.url) || !/^https:\/\//.test(rawPoster)) continue;
    const poster = TabCloserXMetadata.normalizeMediaUrl(rawPoster) || rawPoster;
    directVideoSourcesByPoster.delete(poster);
    directVideoSourcesByPoster.set(poster, entry.url);
    trimOldestMapEntries(directVideoSourcesByPoster);
    if (entry.tweetId != null) directVideoTweetIds.add(String(entry.tweetId));
  }
  // Wake detail-page waiters once every poster of the batch is known.
  for (const entry of Object.values(metadata?.videoSourcesByPoster || {})) {
    if (entry?.tweetId != null) wakeDirectVideoWaiters(String(entry.tweetId), null);
  }
  let receivedSensitive = false;
  for (const url of metadata?.urls || []) {
    const normalized = TabCloserXMetadata.normalizeMediaUrl(url);
    if (normalized) {
      sensitiveUrls.add(normalized);
      receivedSensitive = true;
    }
  }
  for (const tweetId of metadata?.tweetIds || []) {
    sensitiveTweetIds.add(String(tweetId));
    receivedSensitive = true;
  }
  // Long sessions keep receiving labels; keep the newest few thousand.
  for (const labels of [sensitiveUrls, sensitiveTweetIds]) {
    while (labels.size > maxSensitiveLabels) labels.delete(labels.values().next().value);
  }
  requeueSafeRootsForDirectVideoSources(directVideoTweetIds);
  // Skip expensive whole-document rescans when a response carried zero
  // sensitive labels (the common case on timelines).
  const scan = mode !== 'off' && receivedSensitive
    ? scanKnownRootsForMetadata()
    : { rootsScanned: 0, matchedRoots: [] };
  const pageStatusId = statusIdFromHref(location.pathname);
  if (pageStatusId) {
    xMetadataDebug('metadata-applied', {
      pageStatusId,
      receivedTweetIds: [...(metadata?.tweetIds || [])].map(String).slice(0, 20),
      receivedUrlCount: metadata?.urls?.length || 0,
      receivedDirectVideoSourceCount: directVideoTweetIds.size,
      pageTweetKnownSensitive: sensitiveTweetIds.has(pageStatusId),
      ...scan,
    });
  }
}

// X's late-2026 client acts when the pointer goes down, not on the click: a
// press on a photo opens X's viewer before any click arrives. A covered cell
// keeps the whole gesture to itself. Presses are only stopped, never
// cancelled, so scrolling and focus behave as before.
const pressEventTypes = new Set(['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend']);

function blockPendingOrProtectedActivation(event) {
  if (!(event.target instanceof Element) || event.target.closest('.tabcloser-controls')) return;
  const press = pressEventTypes.has(event.type);
  // Liking a censored post would endorse content the user never saw.
  if (settings.blockLike) {
    const likeButton = event.target.closest(likeButtonSelector);
    if (likeButton && ownMediaProtected(likeButton.closest('article'))) {
      if (!press) event.preventDefault();
      event.stopImmediatePropagation();
      event.stopPropagation();
      return;
    }
  }
  // [data-tabcloser-overlay-host] guards the full clickable cell, which extends
  // beyond the media root that carries the state attribute.
  const root = event.target.closest('[data-tabcloser-media-state="pending"], [data-tabcloser-media-state="protected"], [data-tabcloser-overlay-host]');
  if (!root) return;
  if (!press) event.preventDefault();
  event.stopImmediatePropagation();
  event.stopPropagation();
  // A plain click on censored media opens the painting large when sacred art
  // is on, as if the artwork were the post's own image. With the default blur
  // it explains instead: "Why hidden?" never enlarges the blurred original.
  if (event.type !== 'click' || event.button !== 0) return;
  const stateRoot = root.matches('[data-tabcloser-media-state]')
    ? root
    : root.querySelector('[data-tabcloser-media-state="protected"]');
  if (stateRoot?.dataset.tabcloserMediaState !== 'protected') return;
  const reason = stateRoot.dataset.tabcloserMediaReason;
  if (settings.sacredArt && (reason === 'visual' || reason === 'metadata' || reason === 'manual' || reason === 'group')) {
    const url = sacredArtUrlFor(stateRoot);
    if (url) openLightbox(url);
    return;
  }
  globalThis.TabCloserXInteractions?.openPanel?.(stateRoot);
}

window.addEventListener('click', blockPendingOrProtectedActivation, true);
window.addEventListener('auxclick', blockPendingOrProtectedActivation, true);
for (const type of pressEventTypes) window.addEventListener(type, blockPendingOrProtectedActivation, { capture: true, passive: true });
document.addEventListener('keydown', event => {
  if (event.key === 'Enter' || event.key === ' ') blockPendingOrProtectedActivation(event);
  // X's "L" hotkey likes the focused tweet; block it for censored posts, but
  // never while the user is typing.
  if (settings.blockLike && (event.key === 'l' || event.key === 'L') &&
      !event.ctrlKey && !event.metaKey && !event.altKey) {
    const active = document.activeElement;
    if (active instanceof Element &&
        !active.matches('input, textarea, [contenteditable="true"], [contenteditable=""], [role="textbox"]') &&
        ownMediaProtected(active.closest('article'))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      event.stopPropagation();
    }
  }
}, true);
document.addEventListener('play', event => {
  if (!(event.target instanceof HTMLMediaElement)) return;
  if (event.target.closest('[data-tabcloser-manual-post]')) { blockMediaPlayback(event.target); return; }
  const root = mediaRootFor(event.target);
  const rootState = root?.dataset.tabcloserMediaState;
  // Full mode is fail-closed (only verified-safe may play); labeled mode only
  // stops media that X's label explicitly protected.
  const blocked = mode === 'full' ? rootState !== 'safe' : rootState === 'pending' || rootState === 'protected';
  if (blocked) blockMediaPlayback(event.target);
}, true);

browser.runtime.onMessage.addListener(message => {
  if (message?.type === 'tabCloserProtectionPing') {
    return Promise.resolve({ version: xProtectionCoordinatorVersion });
  }
  if (message?.type === 'xProtectionChanged') setProtection(message.xProtection);
  if (message?.type === 'xSensitiveMediaMetadata') addSensitiveMetadata(message.metadata);
  if (message?.type === 'xSensitiveMediaDiagnostic') {
    console.debug(xMetadataDebugPrefix, JSON.stringify(message.diagnostic));
  }
});

// Synchronously fail-closed inside the MutationObserver microtask if React
// reuses a previously-safe cell for a different image/video, so the new media
// can never paint unblurred before discovery runs.
function guardRecycledSafeRoot(root) {
  if (mode !== 'full' || root?.dataset?.tabcloserMediaState !== 'safe') return;
  const previous = rootRecords.get(root);
  if (!previous || rootFingerprint(root) === previous.fingerprint) return;
  root.dataset.tabcloserMediaState = 'pending';
  root.dataset.tabcloserMediaReason = 'pending';
}

new MutationObserver(mutations => {
  if (mode === 'off') return;
  for (const mutation of mutations) {
    if (mutation.type === 'attributes') {
      const root = mediaRootFor(mutation.target);
      guardRecycledSafeRoot(root);
      queueDiscovery(root);
    } else {
      for (const node of mutation.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (mode === 'full' && !extensionOwnedElement(node)) {
          const safeAncestor = node.closest('[data-tabcloser-media-state="safe"]');
          if (safeAncestor) guardRecycledSafeRoot(safeAncestor);
        }
        queueDiscovery(node);
      }
    }
  }
}).observe(document.documentElement, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ['src', 'srcset', 'poster', 'href'],
});

// Metadata that arrives as a reply rather than as a message also reaches the
// other content scripts (profile protection) through this list.
var TabCloserXMetadataSinks = globalThis.TabCloserXMetadataSinks || [];
function applyMetadataEverywhere(metadata) {
  addSensitiveMetadata(metadata);
  for (const sink of TabCloserXMetadataSinks) {
    try { sink(metadata); } catch (error) { console.debug(xMetadataDebugPrefix, 'metadata sink failed', error); }
  }
}

// X's server-rendered pages (the late-2026 client) carry the first screen of
// posts inside inline scripts that run and remove themselves while the page
// streams in, so no GraphQL response is ever seen for them. Their text goes
// to the background, which reads it exactly like a GraphQL response. Later
// navigation within X uses GraphQL again.
const pageScripts = new Set();
let pageScriptTimer = null;
let pageScriptBytes = 0;
let pagePayloadsWanted = null; // unknown until settings load
const maxPageScriptBytes = 16 * 1024 * 1024;

function flushPageScripts() {
  pageScriptTimer = null;
  if (pagePayloadsWanted === null) return;
  const ready = [];
  for (const script of pageScripts) {
    // Finished once it ran and removed itself, or the parser moved past it.
    if (script.isConnected && !script.nextSibling && document.readyState === 'loading') continue;
    pageScripts.delete(script);
    const text = script.textContent || '';
    if (!pagePayloadsWanted || text.length < 200 || pageScriptBytes + text.length > maxPageScriptBytes) continue;
    if (!text.includes('\\"data\\":') && !text.includes('"data":')) continue;
    pageScriptBytes += text.length;
    ready.push(text);
  }
  if (ready.length) {
    browser.runtime.sendMessage({ type: 'xPagePayloads', scripts: ready })
      .then(reply => { if (reply?.metadata) applyMetadataEverywhere(reply.metadata); })
      .catch(() => {});
  }
  if (pageScripts.size) pageScriptTimer = setTimeout(flushPageScripts, 16);
}

function setPagePayloadsWanted(config, nextMode) {
  const profile = config?.profile;
  const profileActive = !!profile && ((profile.images && profile.images !== 'off') || profile.names === true || profile.collapse === true);
  pagePayloadsWanted = nextMode !== 'off' || profileActive;
  if (pageScripts.size && pageScriptTimer == null) pageScriptTimer = setTimeout(flushPageScripts, 0);
}

const pageScriptObserver = new MutationObserver(mutations => {
  for (const mutation of mutations) {
    for (const node of mutation.addedNodes) {
      if (node.nodeName === 'SCRIPT' && !node.src) pageScripts.add(node);
    }
  }
  if (pageScripts.size && pageScriptTimer == null) pageScriptTimer = setTimeout(flushPageScripts, 0);
});
pageScriptObserver.observe(document.documentElement, { childList: true, subtree: true });
// The stream ends with the document; afterwards there is nothing to catch.
window.addEventListener('load', () => setTimeout(() => {
  pageScriptObserver.disconnect();
  if (pageScripts.size) flushPageScripts();
}, 5000), { once: true });

function isVideoRoot(root) {
  return mediaElementsWithin(root, 'video').length > 0 || sourceValues(root).some(value => /\/(?:amplify|ext_tw|tweet)_video_thumb\//.test(value || ''));
}

// When a mark takes effect or is removed, its media is checked again. A video
// mark also lifts the verdict that video gave its whole post, so every media
// item of the post is checked again on its own.
function recheckForMark(root) {
  const tweetId = statusIdFor(root);
  const video = isVideoRoot(root);
  if (video && tweetId) {
    visuallyProtectedTweetIds.delete(tweetId);
    videoDecisionsByTweetId.delete(tweetId);
  }
  const roots = video && tweetId
    ? [...document.querySelectorAll('[data-tabcloser-media-state]')].filter(other => statusIdFor(other) === tweetId)
    : [root];
  for (const other of roots) {
    if (globalThis.TabCloserXInteractions?.manuallyHidden(other)) continue;
    const record = rootRecords.get(other);
    if (record) record.status = 'stale';
    discoverRoot(other);
  }
}

globalThis.TabCloserXCoordinator = {
  decisionFor: root => rootDecisions.get(root),
  invalidate(root) { const record = rootRecords.get(root); if (record) record.status = 'stale'; },
  isVideoRoot,
  recheckForMark,
};

browser.storage.local.get('xProtection')
  .then(data => setProtection(data.xProtection))
  .catch(error => {
    xMetadataDebug('protection-storage-error', { error: String(error?.message || error) });
    setProtection(null);
  });
