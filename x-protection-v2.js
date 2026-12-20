// X media coordinator. Modes: 'off'; 'labeled' hides only media X itself
// marks mature; 'full' additionally classifies images, video thumbnails, and
// three to six frames of a video, read from its file. The visible X player is
// never used, decoded, or seeked by Custos.
const xProtectionCoordinatorVersion = 'media-controls-v2';
let mode = 'off';
let settings = { replaceText: false, blockLike: false, sacredArt: false, groupMedia: false, sensitivity: 'balanced' };
let protectionKey = null;
let operationId = 0;
const sensitiveUrls = new Set();
// Remember how the post was first matched, so a separate account warning
// or a source post can be explained even after X remounts the player.
const sensitiveTweetIds = new Map();
// Page-memory-only X-flagged author IDs (possibly_sensitive or sensitive
// profile interstitial from UserByScreenName / timeline payloads) and pending
// media-tweet attribution maps. Cleared on tab reload; never stored on disk.
// Restores author-flag and re-shared-video label propagation when X's
// late-2026 timelines strip sensitivity fields from embedded user_results.
const flaggedAuthorIds = new Set();
const mediaTweetsByAuthorId = new Map();
const mediaTweetsBySourceStatusId = new Map();
const maxTrackedAuthorBuckets = 500;
const maxTweetsPerAuthorBucket = 150;
// Session-level visual verdicts: tweet IDs whose video the classifier hid.
// Remounted media (Media tab grid, re-rendered detail view) is protected from
// this set without checking the video again. Safe verdicts are never stored.
const visuallyProtectedTweetIds = new Set();
// Posts whose “Not sensitive” marks changed, and when, as an operation ID.
const marksChangedIn = new Map();
const directVideoSourcesByTweetId = new Map();
// Each video's file and post, by the normalized poster the page also renders.
const directVideosByPoster = new Map();
// Roots waiting for the IntersectionObserver; swept when X removes them.
const observedRoots = new Set();
const directVideoSourceWaitersByTweetId = new Map();
const directVideoVerdictCache = new Map();
const directVideoProbeInFlight = new Map();
const activeDetachedVideoProbes = new Set();
const sacredArtByRoot = new WeakMap();
const blockedPlaybackStateByMedia = new WeakMap();
// The player X started last, if it was stopped only because its media was not
// checked yet. X starts a player once and plays one at a time, so this one
// would stay stopped for good.
let interruptedPlayer = null;
const rootRecords = new WeakMap();
const rootDecisions = new WeakMap();
const videoDecisionsByTweetId = new Map();
// Media found safe in this page, with the score of its picture.
const verifiedSafeMedia = new Map();
const warningPattern = /(?:sensitive content|content warning|warning\s*:\s*(?:nudity|adult content)|may contain sensitive|potentially sensitive)/i;
const maxDirectVideoEntries = 500;
// X names a post's labels and video files once, long before some are scrolled to.
const maxSensitiveLabels = 5000;
const maxVideoAddresses = 5000;
// Media cells of X's earlier web client, found by their test IDs. Link-preview
// images are media cells too (never the whole card, whose text and link must
// stay untouched). The client X shipped in late 2026 has no test IDs; its
// media is found by the media files themselves (see genericMediaRootFor).
const mediaSelector = '[data-testid="tweetPhoto"], [data-testid="videoComponent"], [data-testid="videoPlayer"], ' +
  '[data-testid="card.layoutLarge.media"], [data-testid="card.layoutSmall.media"]';
const mediaElementSelector = 'img[src], video, source[src]';
// Post media by file: photos, video and GIF posters, and link-card images on
// X's image host, thumbnails of live broadcasts, plus every <video>. X has
// changed its markup several times; these addresses have stayed the same.
const postMediaPathPattern = /^\/(?:media|tweet_video_thumb|ext_tw_video_thumb|amplify_video_thumb|card_img)\//;
const broadcastServers = '.video.pscp.tv';
const postMediaCandidateSelector = 'img[src*="/media/"], img[src*="_video_thumb/"], img[src*="/card_img/"], img[src*="' + broadcastServers + '/"], video';
// Thumbnails X cuts from a video have paths of their own. One its author chose
// is stored under /media/, like any photo: see isVideoRoot.
const videoThumbnailPattern = /\/(?:amplify|ext_tw|tweet)_video_thumb\//;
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

// The address of a picture or video file without its size, or as given when it
// is no web address.
function mediaAddress(value) {
  return TabCloserXMetadata.normalizeMediaUrl(value) || value;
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
    const overlayLink = linkLaidOver(node);
    if (overlayLink) return statusIdFromHref(overlayLink.getAttribute('href'));
  }
  if (ownPlayer(node)) return null;
  // X's video viewer on phones goes on to other posts when it is swiped. The
  // address names the one on the screen only; X's data knows the others.
  return (/\/mediaviewer\b/.test(location.pathname) && directVideosByPoster.get(posterKeyFor(node))?.tweetId) ||
    statusIdFromHref(location.pathname);
}

// The address of the page tells the post of what nothing else does, as in X's
// viewer. That does not go for a player beside the open post that has neither a
// picture nor a file from X and shares its place with a text field: the user
// adds that one to a reply, or it is in a chat.
function ownPlayer(node) {
  if (!(node instanceof Element) || /\/(?:photo|video)\/\d/.test(location.pathname) ||
    node.closest('article, [role="article"], [role="dialog"], dialog, [aria-modal="true"]') ||
    !mediaElementsWithin(node, 'video').length || sourceValues(node).some(TabCloserXMediaUtils.isXMediaUrl)) return false;
  for (let place = node; place && !pageLevel(place) && !place.querySelector('article, [role="article"]'); place = place.parentElement) {
    if (place.querySelector('textarea, [contenteditable], [role="textbox"]')) return true;
  }
  return false;
}

// The empty photo or video link X's late-2026 client lays over a media item, as
// a sibling of the item's wrapper up to three levels out.
function linkLaidOver(node) {
  let current = node;
  for (let depth = 0; depth < 3; depth += 1, current = current.parentElement) {
    const parent = current.parentElement;
    if (!parent || parent.matches(mediaCellBoundarySelector)) return null;
    const link = [...parent.children].find(child =>
      child !== current &&
      child.matches(mediaLinkSelector) &&
      !child.querySelector('img, video') &&
      statusIdFromHref(child.getAttribute('href'))
    );
    if (link) return link;
  }
  return null;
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
      mediaSearchPage = /^\/(?:search|hashtag\/[^/]+)\/?$/i.test(page.pathname) && page.searchParams.get('f') === 'media';
      // The Media tab of an account, a community, or a list.
      mediaGridPage = mediaSearchPage || /^\/(?:[A-Za-z0-9_]{1,15}|i\/(?:communities|lists)\/\d+)\/media\/?$/i.test(page.pathname);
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

// The media under the pointer. That meets what X lays over it: the link to a
// photo, beside the photo's cell, or a button over a player.
function mediaRootAt(target) {
  const root = mediaRootFor(target);
  if (root) return root;
  for (let node = target.parentElement; node && !node.matches(mediaCellBoundarySelector); node = node.parentElement) {
    const media = postMediaWithin(node);
    if (!media.length) continue;
    const cell = new Set(media.map(mediaKeyFor)).size === 1 ? mediaRootFor(media[0]) : null;
    return cell?.contains(target) || target.closest(mediaLinkSelector) ? cell : null;
  }
  return null;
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
    return TabCloserXMediaUtils.isXMediaUrl(url.href) ? TabCloserXMetadata.normalizeMediaUrl(url.href) : null;
  } catch {
    return null;
  }
}

function isPostMediaElement(element) {
  if (element?.tagName === 'VIDEO') return !extensionOwnedElement(element);
  if (element?.tagName !== 'IMG' || decorativeImage(element)) return false;
  try {
    const url = new URL(element.getAttribute('src') || '', location.href);
    return url.hostname.endsWith(broadcastServers) || (url.hostname === 'pbs.twimg.com' && postMediaPathPattern.test(url.pathname));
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
  const ours = marked && !marked.matches(mediaSelector);
  if (ours && exclusiveTo(marked, key)) return marked;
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
  const cell = chain[chain.length - 1];
  // The marked one has come to hold more than this. It is given up, and its
  // other media gets a cell again as well. Not if it is this one's cell still:
  // a player's can hold another picture, and would be given up at every look.
  if (ours && marked !== cell && !marked.matches(statusLinkSelector)) {
    releaseRoot(marked);
    // With the level Off it was hidden by hand, and nothing is discovered.
    if (mode === 'off') queueMicrotask(() => discoverWithin(marked));
    else queueDiscovery(marked);
  }
  return cell;
}

// A cell that turned out to hold more than one media file (X added a second
// one later) loses its verdict; each file then gets a cell of its own.
function releaseRoot(root) {
  removeOverlay(root);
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
  try {
    const url = new URL(TabCloserXMediaUtils.addressOf(image));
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

// The addresses of the media in a cell. An avatar or emoji in it says nothing of
// the media, and the same one can be in several cells.
function sourceValues(root) {
  const values = [];
  for (const element of mediaElementsWithin(root, mediaElementSelector)) {
    if (element.tagName === 'IMG' && decorativeImage(element)) continue;
    for (const value of TabCloserXMediaUtils.preferredMediaSources(element)) {
      if (value && !values.includes(value)) values.push(value);
    }
  }
  return values;
}

// Names the media a root holds. A player that starts is no other media: X then
// takes away its own copy of the thumbnail, and gives the player a blob: address.
function rootFingerprint(root) {
  const videos = mediaElementsWithin(root, 'video');
  const named = videos.some(video => video.poster);
  const sources = sourceValues(root).filter(value => !named || !value.startsWith('blob:')).map(mediaAddress);
  return [statusIdFor(root) || 'none', 'videos=' + videos.length, ...new Set(sources)].join('|');
}

function stableMediaVerificationKey(root) {
  const tweetId = statusIdFor(root);
  if (!tweetId) return null;
  const poster = mediaElementsWithin(root, 'video')
    .map(video => video.poster)
    .find(Boolean);
  const stableSource = poster || sourceValues(root).find(value => value && !value.startsWith('blob:'));
  if (!stableSource) return null;
  const normalized = mediaAddress(stableSource);
  return tweetId + '|' + normalized;
}

// A picture found safe and a video found safe are remembered apart. A photo and
// a video's thumbnail can look the same from here, so a check of the picture
// alone never exempts an opened player from having its frames looked at.
function rememberVerifiedSafeMedia(root, fullVideoVerified = false) {
  const key = stableMediaVerificationKey(root);
  if (!key) return;
  const pictureScore = rootRecords.get(root)?.pictureScore;
  for (const entry of fullVideoVerified ? ['video|' + key, 'thumb|' + key] : ['thumb|' + key]) {
    verifiedSafeMedia.delete(entry);
    verifiedSafeMedia.set(entry, pictureScore);
  }
  trimOldestMapEntries(verifiedSafeMedia, 1000);
}

// What is remembered of this root's media, when that is enough to show it.
function recallVerifiedSafeMedia(root) {
  const key = stableMediaVerificationKey(root);
  if (!key || showsFormerPicture(root)) return null;
  const framesTried = verifiedSafeMedia.has('video|' + key);
  const entry = (framesTried ? 'video|' : 'thumb|') + key;
  if (!verifiedSafeMedia.has(entry)) return null;
  const pictureScore = verifiedSafeMedia.get(entry);
  if (!framesTried && (mediaElementsWithin(root, 'video').length > 0 ||
      (knownVideoSource(root) && framesWanted(root, pictureScore)))) return null;
  verifiedSafeMedia.delete(entry);
  verifiedSafeMedia.set(entry, pictureScore);
  return { framesTried, pictureScore };
}

// An <img> or a player given another picture goes on showing the former one until
// the new one has arrived and is decoded. Noted whenever its root is looked at.
const pictureGiven = new WeakMap();
const showingFormerPicture = new WeakSet();

function notePictures(root) {
  for (const element of mediaElementsWithin(root, 'img[src], video')) {
    const picture = mediaAddress(element.tagName === 'VIDEO' ? element.poster : element.src);
    if (!picture) continue;
    if (pictureGiven.has(element) && pictureGiven.get(element) !== picture) showingFormerPicture.add(element);
    pictureGiven.set(element, picture);
  }
}

function showsFormerPicture(root) {
  return mediaElementsWithin(root, 'img[src], video').some(element => showingFormerPicture.has(element));
}

async function formerPicturesGone(root, isActive) {
  const pause = ms => new Promise(resolve => { setTimeout(resolve, ms); });
  for (const element of mediaElementsWithin(root, 'img[src], video')) {
    while (showingFormerPicture.has(element)) {
      const { src, poster } = element;
      // A poster reports nothing, but a copy of it arrives along with it.
      const picture = poster ? Object.assign(new Image(), { src: poster }) : element;
      while (picture.complete === false) {
        await waitForEvent(picture, 'load', 'error', 10000).catch(() => {});
        ensureClassificationActive(isActive);
      }
      await Promise.race([picture.decode?.().catch(() => {}), pause(3000)]);
      if (poster) await pause(50);
      ensureClassificationActive(isActive);
      if (element.src === src && element.poster === poster) showingFormerPicture.delete(element);
    }
  }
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

// A mature verdict on a video holds for every place its post shows up.
function rememberVisuallyProtectedVideo(root, tweetId) {
  if (!tweetId) return;
  videoDecisionsByTweetId.set(tweetId, rootDecisions.get(root));
  trimOldestMapEntries(videoDecisionsByTweetId);
  rememberVisuallyProtectedTweet(tweetId);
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
  const link = root.matches?.(statusLinkSelector) ? root : root.closest?.(mediaLinkSelector);
  // X's late-2026 client marks the media's own wrapper inert and lays the
  // photo link over it as a sibling. A cover inside the inert wrapper could
  // not be clicked (every click would open X's viewer instead), so it goes on
  // the cell holding both, above the link, as long as that cell holds no
  // other media. A small picture in a quoted post has a link inside as well.
  const cell = link || root;
  const wrapper = link ? link.closest('[inert]') : root;
  const parent = wrapper?.parentElement;
  if (!parent || parent.matches(mediaCellBoundarySelector)) return cell;
  const linkLayer = [...parent.children].some(child => child !== wrapper && child.matches(mediaLinkSelector));
  if (!linkLayer && (link || !root.hasAttribute?.('inert'))) return cell;
  return postMediaWithin(parent).every(element => root.contains(element)) ? parent : cell;
}

// Where the cover of each cell was put. X can go on building a cell after that,
// and overlayHostFor() then gives another element.
const coverHosts = new WeakMap();

function overlayFor(root) {
  const host = coverHosts.get(root) || overlayHostFor(root);
  return [...host.children].find(child => child.classList?.contains('tabcloser-media-overlay')) || null;
}

// The cover beneath a finger. X's lists and viewers follow that finger, but would
// hear no more of it with the cover out of the page. So this one cover is only
// made invisible, and goes when the finger is lifted.
let touchedCover = null;

function trackTouchedCover(event) {
  if (event.type === 'touchstart') touchedCover = event.target.closest?.('.tabcloser-media-overlay') || null;
  else if (touchedCover && !event.touches.length) {
    const cover = touchedCover;
    touchedCover = null;
    if (!cover.className) setTimeout(() => cover.remove());
  }
}

for (const type of ['touchstart', 'touchend', 'touchcancel']) window.addEventListener(type, trackTouchedCover, { capture: true, passive: true });

function removeOverlay(root) {
  const overlay = overlayFor(root);
  if (overlay && overlay === touchedCover) {
    overlay.className = '';
    overlay.style.setProperty('display', 'none', 'important');
  } else overlay?.remove();
  clearOverlayHost(coverHosts.get(root) || overlayHostFor(root));
  coverHosts.delete(root);
}

// getComputedStyle forces a style recalculation of the page, so each host is
// measured once, when it first gets a cover, and together with the others that
// got one at the same time (a microtask runs before anything is painted).
const unmeasuredHosts = new Set();

function activateOverlayHost(host) {
  if (host.hasAttribute('data-tabcloser-overlay-host')) return;
  host.setAttribute('data-tabcloser-overlay-host', '');
  if (!unmeasuredHosts.size) queueMicrotask(measureOverlayHosts);
  unmeasuredHosts.add(host);
}

function measureOverlayHosts() {
  const unpositioned = [...unmeasuredHosts].filter(host => /^(?:static)?$/.test(getComputedStyle(host).position));
  unmeasuredHosts.clear();
  for (const host of unpositioned) {
    if (host.hasAttribute('data-tabcloser-overlay-host')) host.setAttribute('data-tabcloser-overlay-host', 'static');
  }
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
    .map(mediaAddress)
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

// Android's Back button closes what is on top, if the page says that something
// is. Returns what to call when it was closed another way.
function closeOnBack(close) {
  if (typeof CloseWatcher !== 'function') return () => {};
  const watcher = new CloseWatcher();
  watcher.addEventListener('close', close);
  return () => watcher.destroy();
}

// Clicking censored media opens our own viewer with the painting, never X's
// photo modal (which would show the real media).
let lightbox = null;
let lightboxOpener = null;
let forgetLightboxBack = null;

function closeLightbox() {
  if (!lightbox) return;
  lightbox.remove();
  lightbox = null;
  forgetLightboxBack();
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
  forgetLightboxBack = closeOnBack(closeLightbox);
  document.documentElement.appendChild(lightbox);
  close.focus({ preventScroll: true });
}

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && lightbox) {
    // Or Firefox would take the same press as one for what lies underneath.
    event.preventDefault();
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

// Media hidden by hand leaves the text of its post alone, unless it would be
// hidden anyway.
function replacesText(root) {
  const reason = root.dataset.tabcloserMediaReason;
  return reason === 'manual' ? mode !== 'off' && (metadataProtects(root) || visualVerdictProtects(root)) : verdictReason(reason);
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

// Reasons of a verdict, as opposed to a check that failed.
function verdictReason(reason) {
  return reason === 'visual' || reason === 'metadata' || reason === 'manual' || reason === 'group';
}

function blockMediaPlayback(player, unchecked = false) {
  if (!blockedPlaybackStateByMedia.has(player)) {
    blockedPlaybackStateByMedia.set(player, {
      muted: player.muted,
    });
  }
  if (unchecked && !player.paused) interruptedPlayer = player;
  if (!unchecked && interruptedPlayer === player) interruptedPlayer = null;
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

// Starts the interrupted player again once its media is shown, unless X would
// have stopped it since: for another one, or when less than about half of it
// is in view.
function resumeInterrupted(root) {
  const player = interruptedPlayer;
  if (!player || !root.contains(player)) return;
  interruptedPlayer = null;
  const { top, bottom } = player.getBoundingClientRect();
  const shown = Math.min(bottom, innerHeight) - Math.max(top, 0);
  if (shown <= 0 || shown < Math.min(bottom - top, innerHeight) / 2 || document.visibilityState !== 'visible') return;
  if ([...document.querySelectorAll('video')].some(other => !other.paused)) return;
  player.play()?.catch?.(() => {});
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
  // X's label is final. Invalidate the work token even for a check already
  // awaiting the video address, a frame result, or a scheduled retry. A stale
  // verdict must never replace the label or offer a classifier-only mark.
  if (reason === 'metadata') {
    rootRecords.delete(root);
    rootDecisions.delete(root);
    if (observedRoots.delete(root)) intersectionObserver.unobserve(root);
  }
  if (globalThis.TabCloserXInteractions?.manuallyHidden(root)) {
    state = 'protected';
    reason = 'manual';
  }
  root.dataset.tabcloserMediaState = state;
  root.dataset.tabcloserMediaReason = reason || '';
  cellsSinceChange?.add(root);
  const article = root.closest('article');
  if (state === 'safe') {
    restoreRootPlayback(root);
    untrackBlurSize(root);
    removeOverlay(root);
    resumeInterrupted(root);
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
  const existing = overlayFor(root);
  const host = overlayHostFor(root);
  if (coverHosts.has(root) && coverHosts.get(root) !== host) clearOverlayHost(coverHosts.get(root));
  coverHosts.set(root, host);
  activateOverlayHost(host);
  if (state === 'protected') trackBlurSize(root);
  else untrackBlurSize(root);
  const overlay = existing || document.createElement('div');
  // Pending media shows through heavily blurred behind a transparent click
  // shield. The notice (and the optional painting) is reserved for confirmed
  // verdicts; a failure verdict that will still be retried renders like the
  // pending state so a successful retry never pops a notice in and out.
  const mature = verdictReason(reason);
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
  // Not a group: X's video viewer takes those for its own controls, and is not
  // pulled shut by a finger that starts on one.
  overlay.setAttribute('role', 'figure');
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
  if (overlay.parentElement !== host) host.appendChild(overlay);
  if (state === 'protected' && replacesText(root)) applyQuoteFor(root);
  for (const player of mediaPlayersWithin(root)) blockMediaPlayback(player, !mature);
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

// The cells whose state was set since a setting last changed, once one has.
let cellsSinceChange = null;

// A post that X had out of the page when a setting changed comes back as it was
// left. What it shows is cleared then, to be found anew.
function clearFormerStates(container) {
  const cells = [...container.querySelectorAll('[data-tabcloser-media-state]')];
  if (container.hasAttribute('data-tabcloser-media-state')) cells.push(container);
  for (const root of cells) {
    if (cellsSinceChange.has(root)) continue;
    restoreRootPlayback(root);
    untrackBlurSize(root);
    removeOverlay(root);
    delete root.dataset.tabcloserMediaState;
    delete root.dataset.tabcloserMediaReason;
    const article = root.closest('article');
    if (article) restoreLayerText(article, tweetLayerFor(root, article));
    updateLikeBlock(article);
  }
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
  // Last, as the cell around `container` may just have been split.
  const around = mediaRootFor(container);
  if (around) roots.add(around);
  return [...roots];
}

let sharedFrameCanvas = null;
let sharedFrameContext = null;

// Empty every time: a see-through picture must not be laid over the one before.
function getSharedFrameContext(size) {
  if (!sharedFrameCanvas || sharedFrameCanvas.width !== size || sharedFrameCanvas.height !== size) {
    sharedFrameCanvas = document.createElement('canvas');
    sharedFrameCanvas.width = size;
    sharedFrameCanvas.height = size;
    sharedFrameContext = sharedFrameCanvas.getContext('2d', { willReadFrequently: true });
  }
  sharedFrameContext?.clearRect(0, 0, size, size);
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
  if (TabCloserXMediaUtils.isXMediaUrl(value)) {
    return browser.runtime.sendMessage({ type: 'classifyXMedia', kind: 'url', mediaKey, url: value });
  }
  throw new Error('external URL requires pixel classification');
}

async function classifyImage(image, keyPrefix) {
  const value = TabCloserXMediaUtils.addressOf(image);
  const normalized = TabCloserXMetadata.normalizeMediaUrl(value);
  if (TabCloserXMediaUtils.isXMediaUrl(value)) return classifyUrl(value, keyPrefix + '|image|' + normalized);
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
  if (!id || !TabCloserXMediaUtils.isXMediaUrl(source)) return false;
  directVideoSourcesByTweetId.delete(id);
  directVideoSourcesByTweetId.set(id, source);
  trimOldestMapEntries(directVideoSourcesByTweetId, maxVideoAddresses);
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

// The still that stands for a video: its player's poster, or the thumbnail the
// page shows in its place.
function posterKeyFor(root) {
  const poster = mediaElementsWithin(root, 'video').map(video => video.poster).find(Boolean);
  if (poster) return TabCloserXMetadata.normalizeMediaUrl(poster);
  return mediaElementsWithin(root, 'img[src]').map(image => TabCloserXMetadata.normalizeMediaUrl(TabCloserXMediaUtils.addressOf(image)))
    .find(isVideoStill) || null;
}

function isVideoStill(key) {
  return !!key && (videoThumbnailPattern.test(key) || directVideosByPoster.has(key));
}

// X's own link to a media item, ending in /photo/1 or /video/1: around it,
// inside its cell, or laid over it.
function mediaLinkFor(root) {
  return root.closest(mediaLinkSelector) || root.querySelector(mediaLinkSelector) || linkLaidOver(root);
}

// A player, or a still that stands for a video or GIF. The address of a
// thumbnail its author chose does not tell; X's data or the link does.
function isVideoRoot(root) {
  return mediaElementsWithin(root, 'video').length > 0 ||
    sourceValues(root).some(value => isVideoStill(TabCloserXMetadata.normalizeMediaUrl(value))) ||
    /\/video\/\d+/.test(mediaLinkFor(root)?.getAttribute('href') || '');
}

// The file of a root's video: from X's data, or, where that is missing, the one
// a GIF's player names itself. (Other players are given a blob: address.)
function knownVideoSource(root) {
  return directVideosByPoster.get(posterKeyFor(root))?.url || directVideoSourcesByTweetId.get(statusIdFor(root)) ||
    sourceValues(root).find(value => /^https:\/\/video\.twimg\.com\/[^?]+\.mp4/.test(value)) || null;
}

// Whether the frames of a video are to be looked at too, not just its
// thumbnail: it can play here, it is a tile of a Media tab, or its thumbnail
// looks suspicious.
function framesWanted(root, pictureScore) {
  return isVideoRoot(root) &&
    (mediaElementsWithin(root, 'video').length > 0 || isMediaGridPage() || pictureScore >= TabCloserXVerdict.SUSPICIOUS_SCORE);
}

// X's data can name a video, or say that a picture stands for one, at any
// moment: before its check, during it, while it waits for the rest of its post,
// or once it is shown. Its frames are owed until they have been tried.
function framesOwed(root) {
  const record = rootRecords.get(root);
  return !!record && !record.framesTried && !!knownVideoSource(root) && framesWanted(root, record.pictureScore) &&
    !globalThis.TabCloserXInteractions?.markedNotSensitive?.(root);
}

function recheckRoot(root) {
  const record = rootRecords.get(root);
  if (record) record.status = 'stale';
  discoverRoot(root);
}

async function directVideoSourceForRoot(root, waitForDetail) {
  const known = knownVideoSource(root);
  if (known) return known;
  const tweetId = statusIdFor(root);
  if (!tweetId) return null;
  const pageTweetId = statusIdFromHref(location.pathname);
  if (!waitForDetail || pageTweetId !== tweetId) return null;
  const waited = await waitForDirectVideoSource(tweetId);
  // Multi-video posts only arrive keyed by poster; look again after waking.
  return directVideosByPoster.get(posterKeyFor(root))?.url || waited;
}

function detachedVideoSampleTimes(duration, fractions) {
  if (!Number.isFinite(duration) || duration <= 0) return [];
  const latest = Math.max(0, duration - 0.1);
  const times = fractions.map(fraction => duration * fraction)
    .map(time => Math.min(latest, Math.max(0, time)))
    .map(time => Math.round(time * 1000) / 1000);
  return [...new Set(times)];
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
  await TabCloserXMediaUtils.frameArrived(probe);
}

// The fallback for a video the background cannot read frames from: looks at
// frames of a hidden copy of it until the verdict is clear.
// TabCloserXVerdict.decideVideo weighs the frames and the thumbnail together.
async function sampleDetachedVideoSource(source, control, thumbnail, webgl) {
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
    const baseTimes = detachedVideoSampleTimes(probe.duration, TabCloserXVerdict.VIDEO_LOOKS.base);
    if (!baseTimes.length) throw new Error('detached video duration unavailable');
    const mediaKey = mediaAddress(source);
    const frames = [];
    const pictures = [];
    let samplesChecked = 0;
    let incomplete = false;
    const decide = () => TabCloserXVerdict.decideVideo({ thumbnail, frames }, settings.sensitivity);

    const scoreOf = async (imageData, frameKey) => {
      ensureClassificationActive(control.needed);
      const result = await browser.runtime.sendMessage({
        type: 'classifyXMedia',
        kind: 'frame',
        mediaKey: frameKey,
        pixels: imageData.data,
        width: imageData.width,
        height: imageData.height,
      });
      if (result?.reason === 'visual' && Number.isFinite(result.adultScore)) return result.adultScore;
      incomplete = true;
      return 0;
    };

    const checkFrames = async times => {
      if (!times.length) return;
      if (!probe.isConnected) throw new Error('detached video probe canceled');
      await seekDetachedVideoProbe(probe, times[0]);
      ensureClassificationActive(control.needed);
      // Only now is there something to read: see mayReadVideo() in background.js.
      if (webgl && !samplesChecked) webgl = await browser.runtime.sendMessage({ type: 'takeVideoPlace', thumbnail });
      for (let index = 0; index < times.length; index += 1) {
        ensureClassificationActive(control.needed);
        if (!probe.isConnected) throw new Error('detached video probe canceled');
        const frameKey = 'direct-video|' + mediaKey + '|t=' + times[index];
        // Both pictures are copied (under 0.2 ms) before the seek to the next
        // frame, which then runs while this frame is being classified.
        const shown = TabCloserXMediaUtils.readableFrame(probe, webgl);
        const whole = pixelsFromDrawable(shown);
        const center = centerCropPixelsFromDrawable(shown);
        const nextSeek = index + 1 < times.length
          ? seekDetachedVideoProbe(probe, times[index + 1]).then(() => null, error => error)
          : null;
        samplesChecked += 1;
        // A clip of a few frames shows the same one at several of these times.
        // It counts once: one look must not back itself up.
        if (!pictures.some(picture => picture.every((value, at) => value === whole.data[at]))) {
          pictures.push(whole.data);
          const frame = { t: times[index], full: await scoreOf(whole, frameKey), crop: null };
          if (center && TabCloserXVerdict.needsCenterLook(frame.full, settings.sensitivity)) {
            frame.crop = await scoreOf(center, frameKey + '|crop');
          }
          frames.push(frame);
          if (decide().verdict !== 'safe') return;
        }
        const seekError = await nextSeek;
        if (seekError) throw seekError;
      }
    };

    await checkFrames(baseTimes);
    let decision = decide();
    if (!decision.settled) {
      control.extendDeadline?.(6000);
      await checkFrames(detachedVideoSampleTimes(probe.duration, TabCloserXVerdict.VIDEO_LOOKS.extra).filter(time => !baseTimes.includes(time)));
      decision = decide();
    }
    const unchecked = incomplete && decision.verdict === 'safe';
    return {
      ...decision,
      reason: unchecked ? 'probe-unavailable' : 'visual',
      probeError: unchecked ? 'Incomplete frame classification' : null,
      frames,
      samplesChecked,
    };
  } catch (error) {
    if (error instanceof TabCloserXMediaUtils.UnreadableVideo) throw error;
    throw new Error(probe.error?.message || error?.message || 'Video check failed');
  } finally {
    disposeDetachedVideoProbe(probe);
  }
}

// A line for slow work: `limit` at a time, the rest wait. `first` goes ahead
// of the others.
function createLine(limit) {
  const waiting = [];
  let active = 0;
  function next() {
    while (active < limit && waiting.length) {
      const { work, resolve, reject } = waiting.shift();
      active += 1;
      Promise.resolve().then(work).then(resolve, reject).finally(() => {
        active -= 1;
        next();
      });
    }
  }
  return (work, first = false) => new Promise((resolve, reject) => {
    waiting[first ? 'unshift' : 'push']({ work, resolve, reject });
    next();
  });
}
const inVideoLine = createLine(4);
// A hidden copy of a video streams megabytes, and decodes in this page.
const inProbeLine = createLine(2);

// `thumbnail` is the video's own thumbnail score, when it has been checked.
function classifyDirectVideoSource(source, thumbnail, isActive) {
  ensureClassificationActive(isActive);
  const normalized = mediaAddress(source);
  const cacheKey = settings.sensitivity + '|' + normalized;
  const cached = directVideoVerdictCache.get(cacheKey);
  if (cached) {
    directVideoVerdictCache.delete(cacheKey);
    directVideoVerdictCache.set(cacheKey, cached);
    if (cached.verdict !== 'safe') return Promise.resolve(cached);
    const decision = TabCloserXVerdict.decideVideo({ thumbnail, frames: cached.frames }, settings.sensitivity);
    // Three frames may have settled it next to a cleaner thumbnail than this one.
    if (decision.settled || cached.samplesChecked > TabCloserXVerdict.VIDEO_LOOKS.base.length) return Promise.resolve({ ...cached, ...decision });
  }
  const existing = directVideoProbeInFlight.get(cacheKey);
  // A label may have settled one post while another still needs the same
  // file. Only start or continue the page's fallback player if needed.
  if (existing) {
    existing.consumers.push(isActive);
    return existing.promise.then(result => result.reason === 'visual'
      ? classifyDirectVideoSource(source, thumbnail, isActive) : result);
  }
  const job = { consumers: [isActive] };
  job.promise = checkVideoFrames(source, thumbnail, () => job.consumers.some(active => active()))
    .catch(error => ({
      verdict: 'safe',
      reason: error instanceof TabCloserXMediaUtils.UnreadableVideo ? 'unsupported' : 'probe-unavailable',
      probeError: String(error?.message || error).slice(0, 200),
      samplesChecked: 0,
    }))
    .then(result => {
      // A check that could not finish is tried again by the next surface.
      if (result.reason !== 'visual') return result;
      directVideoVerdictCache.delete(cacheKey);
      directVideoVerdictCache.set(cacheKey, result);
      trimOldestMapEntries(directVideoVerdictCache);
      return result;
    })
    .finally(() => {
      if (directVideoProbeInFlight.get(cacheKey) === job) directVideoProbeInFlight.delete(cacheKey);
    });
  directVideoProbeInFlight.set(cacheKey, job);
  return job.promise;
}

// The background reads the few frames it needs straight out of the video's
// file. Where it cannot (a browser without a frame decoder, an unusual file),
// a hidden copy of the video is sampled in this page.
async function checkVideoFrames(source, thumbnail, needed) {
  const result = await browser.runtime.sendMessage({ type: 'classifyXVideo', url: source, thumbnail });
  if (!result) throw new Error('no answer');
  if (result.reason !== 'unsupported') return result;
  return inProbeLine(async () => {
    ensureClassificationActive(needed);
    TabCloserXMediaUtils.expectFrames(result.webgl);
    const centers = settings.sensitivity !== 'lenient';
    const seen = await probeVideoInPage(source, thumbnail, result.webgl, needed);
    if (seen.reason === 'visual') {
      // For the next page that shows it.
      browser.runtime.sendMessage({ type: 'keepVideoLooks', url: source, frames: seen.frames, samplesChecked: seen.samplesChecked, centers }).catch(() => {});
    }
    return seen;
  });
}

function probeVideoInPage(source, thumbnail, webgl, needed) {
  const control = { probe: null, needed };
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
    // A suspicious video has extra frames sampled; it earns a bounded one-time
    // deadline extension instead of raising the cap for every video.
    control.extendDeadline = extraMs => {
      if (timeout == null) return;
      clearTimeout(timeout);
      arm(extraMs);
    };
  });
  return Promise.race([sampleDetachedVideoSource(source, control, thumbnail, webgl), timedOut]).finally(() => {
    if (timeout != null) clearTimeout(timeout);
    disposeDetachedVideoProbe(control.probe);
  });
}

async function classifyVideoPoster(video, keyPrefix) {
  const poster = video.poster;
  const normalized = mediaAddress(poster);
  return classifyUrl(poster, keyPrefix + '|poster|' + normalized);
}

// A failed classification (image mid-load, cold classifier, fetch hiccup) must
// not censor forever: retry with backoff. Deterministic verdicts never retry.
const retryDelaysMs = [2000, 8000];
const retryableReason = /^(?:error|timeout)$/;
const ranOutOfTime = error => /timed out|timeout/i.test(error || '');

function retriesLeft(root) {
  return (rootRecords.get(root)?.retries || 0) < retryDelaysMs.length;
}

function scheduleRetry(root) {
  const record = rootRecords.get(root);
  if (!record) return;
  const attempt = record.retries || 0;
  if (attempt >= retryDelaysMs.length) return;
  record.retries = attempt + 1;
  record.retryDue = true;
  setTimeout(() => {
    if (mode === 'full' && rootRecords.get(root) === record) recheckRoot(root);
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

// Siblings still being checked, also after a failed check that is tried again
// (held siblings already passed their own check).
function siblingsUndecided(root) {
  return layerSiblings(root).some(sibling => {
    const state = sibling.dataset.tabcloserMediaState;
    const record = rootRecords.get(sibling);
    return (!state || state === 'pending' || record?.retryDue) && record?.status !== 'held';
  });
}

function spreadToSiblings(root, tweetId) {
  if (!settings.groupMedia || !tweetId || statusIdFor(root) !== tweetId) return;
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
function dropGroupTrigger(tweetId, key) {
  const triggers = groupTriggersByTweetId.get(tweetId);
  if (!triggers?.delete(key)) return;
  if (!triggers.size) groupTriggersByTweetId.delete(tweetId);
  document.querySelectorAll('[data-tabcloser-media-reason="group"]').forEach(other => {
    if (statusIdFor(other) !== tweetId || groupProtects(other)) return;
    recheckRoot(other);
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
  if (framesOwed(root)) {
    recheckRoot(root);
    return;
  }
  const record = rootRecords.get(root);
  if (settings.groupMedia && record && siblingsUndecided(root)) {
    record.status = 'held';
    record.release = { reason, remember, fullVideoVerified };
    // Remembered media gets here without a cover.
    if (root.dataset.tabcloserMediaState !== 'pending') setRootState(root, 'pending', 'pending');
    heldRoots.add(root);
    heldTimer ??= setInterval(settleHeldRoots, 500);
    return;
  }
  if (remember) rememberVerifiedSafeMedia(root, fullVideoVerified);
  dropGroupTrigger(statusIdFor(root), groupKeyFor(root));
  setRootState(root, 'safe', reason);
}

function settleHeldRoots() {
  for (const root of [...heldRoots]) {
    const record = rootRecords.get(root);
    if (record?.status !== 'held' || !root.isConnected || root.dataset.tabcloserMediaState !== 'pending') {
      heldRoots.delete(root);
      if (record?.status === 'held') record.status = 'stale';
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
    if (framesOwed(root)) {
      recheckRoot(root);
      continue;
    }
    record.status = 'safe';
    if (record.release?.remember) rememberVerifiedSafeMedia(root, record.release.fullVideoVerified === true);
    dropGroupTrigger(statusIdFor(root), groupKeyFor(root));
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

// `leaveLane` gives up the caller's place in the classification lane; the
// slow frame check of a video waits in a line of its own.
async function classifyRoot(root, fingerprint, token, leaveLane = () => {}) {
  const record = rootRecords.get(root);
  // In X's viewer only the page address names the post, and the user may have
  // gone on to the next one when the verdict comes.
  const tweetId = statusIdFor(root);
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
    const images = mediaElementsWithin(root, 'img[src]').filter(image => !decorativeImage(image));
    const videos = mediaElementsWithin(root, 'video');
    if (!images.length && !videos.length) throw new Error('no classifiable media');

    // GIFs are videos too: timeline quote cards show only their tweet_video_thumb
    // image, and a noisy thumbnail must be overrulable by the GIF's frames.
    const isVideo = isVideoRoot(root);
    let releasedByMark = isVideo && marked;
    let thumbnailVerdict = null;
    let highest = null;
    let fullVideoVerified = false;
    let framesOutOfReach = false;
    let videoUnavailableReason = '';
    let decisionRecorded = false;
    const recordDecision = (result, source) => {
      decisionRecorded = true;
      rootDecisions.set(root, {
        source, ...result, sensitivity: settings.sensitivity,
        threshold: TabCloserXVerdict.presetValues(settings.sensitivity).threshold,
      });
    };

    // The thumbnail of a video gets the first look: it takes one quick check,
    // and it is what the page shows. If that settles it, the video is hidden
    // without loading any of it. A thumbnail that is flagged but not sure
    // stays covered until the frames support or clear it. A marked video is
    // not looked at again: the background checked all of it for the mark.
    const stills = [
      ...images.map(image => ({ address: TabCloserXMediaUtils.addressOf(image), check: () => classifyImage(image, fingerprint) })),
      ...videos.filter(video => TabCloserXMediaUtils.isXMediaUrl(video.poster))
        .map(video => ({ address: video.poster, check: () => classifyVideoPoster(video, fingerprint) })),
    ];
    const seen = new Set();
    const uncheckedStills = [];
    let uncheckedReason = null;
    for (const { address, check } of releasedByMark ? [] : stills) {
      const still = mediaAddress(address);
      if (seen.has(still)) continue;
      seen.add(still);
      let result;
      try {
        result = await check();
      } catch (error) {
        if (!isVideo) throw error;
        result = { reason: 'error' };
      }
      ensureClassificationActive(isActive);
      // X's data has just told that this picture stands for a video.
      if (isVideoRoot(root) !== isVideo) {
        recheckRoot(root);
        return;
      }
      if (isVideo && result?.reason !== 'visual') {
        uncheckedStills.push(still);
        uncheckedReason = retryableReason.test(result?.reason) ? result.reason : 'error';
        continue;
      }
      if (Number.isFinite(result.adultScore) && !(highest?.adultScore >= result.adultScore)) highest = result;
      if (result.verdict === 'safe') continue;
      if (isVideo) {
        thumbnailVerdict = result;
      } else if (marked && result.reason === 'visual') {
        releasedByMark = true;
      } else {
        recordDecision(result, 'image');
        protectUnsafeResult(root, result.reason || 'visual');
        if ((result.reason || 'visual') === 'visual') spreadToSiblings(root, tweetId);
        return;
      }
    }
    if (metadataProtects(root)) {
      protectGroup(root, 'metadata');
      return;
    }
    record.pictureScore = highest?.adultScore;
    const thumbnail = isVideo ? highest?.adultScore : undefined;
    if (thumbnailVerdict && TabCloserXVerdict.decideVideo({ thumbnail, frames: [] }, settings.sensitivity).verdict !== 'safe') {
      recordDecision(thumbnailVerdict, 'video thumbnail');
      rememberVisuallyProtectedVideo(root, tweetId);
      protectUnsafeResult(root, 'visual');
      spreadToSiblings(root, tweetId);
      return;
    }

    const directVideoSource = !marked && framesWanted(root, thumbnail)
      ? await directVideoSourceForRoot(root, videos.length > 0 || !!thumbnailVerdict)
      : null;
    ensureClassificationActive(isActive);
    if (directVideoSource) {
      leaveLane();
      const checkFrames = () => classifyDirectVideoSource(directVideoSource, thumbnail, isActive);
      let result = await inVideoLine(checkFrames, isNearViewport(root.getBoundingClientRect()));
      // A slow connection is busiest while the page loads its own pictures:
      // one more try, after the other videos. This one stays covered meanwhile.
      if (ranOutOfTime(result.probeError) && !record.lastTry) result = await inVideoLine(checkFrames);
      ensureClassificationActive(isActive);
      record.framesTried = true;
      recordDecision({ ...result, thumbnailScore: thumbnail }, 'video frames');
      xMetadataDebug('direct-video-verdict', {
        diagnosticVersion: 'video-looks-v3',
        sensitivity: settings.sensitivity,
        threshold: TabCloserXVerdict.presetValues(settings.sensitivity).threshold,
        statusId: statusIdFor(root),
        verdict: result.verdict,
        reason: result.reason,
        probeError: result.probeError || null,
        samplesChecked: result.samplesChecked || 0,
        adultScore: result.adultScore ?? null,
        thumbnail: thumbnail ?? null,
        frames: result.frames || null,
      });
      if (result.verdict !== 'safe') {
        // Direct-video verdicts are tweet-level: remember the ID so remounted
        // media (Media tab thumbnail, re-rendered detail view) is protected
        // without a second probe, and protect the whole tweet layer so the
        // post text is replaced along with the media.
        if (result.reason === 'visual') {
          rememberVisuallyProtectedVideo(root, tweetId);
          protectGroup(root, 'visual');
        } else {
          protectUnsafeResult(root, result.reason || 'visual');
          if ((result.reason || 'visual') === 'visual') spreadToSiblings(root, tweetId);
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
        framesOutOfReach = result.reason === 'unsupported';
        // One that failed at once, with the connection gone for a moment or
        // the graphics reset, gets the two further tries of any failed check.
        // They are no use where the browser cannot read its frames.
        if (result.reason !== 'visual' && !framesOutOfReach && !ranOutOfTime(result.probeError) && retriesLeft(root)) {
          protectUnsafeResult(root, 'error');
          return;
        }
      }
    }
    if (thumbnailVerdict) {
      recordDecision({ ...thumbnailVerdict, fallback: directVideoSource ? 'Video check unavailable: ' + videoUnavailableReason : 'No direct video source available' }, 'video thumbnail');
      protectUnsafeResult(root, 'visual');
      spreadToSiblings(root, tweetId);
      return;
    }
    if (showsFormerPicture(root)) {
      leaveLane();
      await formerPicturesGone(root, isActive);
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
    // A thumbnail that could not be checked, or a post's player that has none.
    // The frames speak for a player, and for a thumbnail that X cut from the
    // video, not for one its author chose. Without them it gets the two further
    // tries of any failed check, covered meanwhile. After those a still stays
    // covered, as any picture would, but a player is shown: a check that keeps
    // failing must not hide a video for good.
    const unchecked = fullVideoVerified
      ? uncheckedStills.some(still => !videoThumbnailPattern.test(still))
      : uncheckedStills.length > 0 || (!stills.length && !releasedByMark && !!root.closest('article'));
    if (unchecked && (retriesLeft(root) || !videos.length)) {
      protectUnsafeResult(root, uncheckedReason || 'error');
      return;
    }
    // Shown although its check failed every time: see the 'playing' listener.
    record.unfinished = !record.lastTry && !releasedByMark &&
      (unchecked || (!!directVideoSource && !fullVideoVerified && !framesOutOfReach));
    if (highest && !decisionRecorded) recordDecision(highest, isVideo ? 'video thumbnail' : 'image');
    // A release by mark is never cached as verified safe: removing the mark
    // must bring the cover back. Nor is one that nothing was checked for.
    releaseSafe(root, releasedByMark ? 'marked' : 'visual', !releasedByMark && !unchecked, fullVideoVerified);
  } catch (error) {
    if (isActive()) protectUnsafeResult(root, /timeout/i.test(error?.message || '') ? 'timeout' : 'error');
    // X took it out of the page meanwhile: checked again if it is put back.
    else if (!root.isConnected) record.status = 'stale';
  }
}

// Every picture on the page, video thumbnails included, goes through one lane
// of quick checks. The frame checks of videos take longer, as parts of a file
// have to arrive first, and wait in a line of their own (inVideoLine).
const classificationQueue = [];
const maxConcurrentClassifications = 6;
let activeClassifications = 0;
let drainScheduled = false;

function scheduleDrainClassificationQueue() {
  if (drainScheduled) return;
  drainScheduled = true;
  queueMicrotask(() => {
    drainScheduled = false;
    drainClassificationQueue();
  });
}

function drainClassificationQueue() {
  while (mode === 'full' && activeClassifications < maxConcurrentClassifications && classificationQueue.length) {
    const task = classificationQueue.shift();
    const record = rootRecords.get(task.root);
    if (record?.token !== task.token || record.status !== 'pending') continue;
    if (!task.root.isConnected) {
      record.status = 'stale';
      continue;
    }
    record.status = 'classifying';
    activeClassifications += 1;
    let inLane = true;
    const leaveLane = () => {
      if (!inLane) return;
      inLane = false;
      activeClassifications -= 1;
      scheduleDrainClassificationQueue();
    };
    classifyRoot(task.root, task.fingerprint, task.token, leaveLane).finally(() => {
      leaveLane();
      if (heldRoots.size) settleHeldRoots();
    });
  }
}

function queueRootClassification(root, record, priority = false) {
  const task = { root, fingerprint: record.fingerprint, token: record.token };
  if (priority) classificationQueue.unshift(task);
  else classificationQueue.push(task);
  drainClassificationQueue();
}

function isNearViewport(rect) {
  if (!rect || (!rect.width && !rect.height)) return false;
  return rect.bottom >= -150 && rect.top <= (globalThis.innerHeight || 900) + 150;
}

// X shows a post's photos as a carousel that clips all but the first, so they
// never intersect until swiped to, and each would show the pending blur first.
// The post's other media is checked along with the one in view. One that comes
// later, or has to be looked at again, finds that one gone ahead and follows.
const intersectionObserver = new IntersectionObserver(entries => {
  if (mode !== 'full') return;
  for (const { target, isIntersecting, boundingClientRect } of entries) {
    const due = isIntersecting ? [target, ...layerSiblings(target).filter(sibling => observedRoots.has(sibling))]
      : postWentAhead(target) ? [target] : [];
    for (const root of due) {
      intersectionObserver.unobserve(root);
      observedRoots.delete(root);
      const record = rootRecords.get(root);
      if (record?.status === 'pending') queueRootClassification(root, record, isNearViewport(boundingClientRect));
    }
  }
}, { rootMargin: '900px 0px' });

function postWentAhead(root) {
  const article = root.closest('article');
  if (!article) return false;
  const layer = tweetLayerFor(root, article);
  const tweetId = statusIdFor(root);
  return [...article.querySelectorAll('[data-tabcloser-media-state]')].some(other => other !== root &&
    rootRecords.has(other) && !observedRoots.has(other) && tweetLayerFor(other, article) === layer && statusIdFor(other) === tweetId);
}

function watchUntilNear(root) {
  intersectionObserver.observe(root);
  observedRoots.add(root);
}

function discoverRoot(root) {
  if (pageLevel(root)) return;
  if (root?.isConnected) notePictures(root);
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
  // What is known of the media this root held before is void, also for when
  // that media comes back to it.
  if (rootRecords.get(root)?.fingerprint !== fingerprint) rootRecords.delete(root);
  // So is what was found before the marks in its post changed.
  const known = rootRecords.get(root);
  if (known && marksChangedIn.get(statusIdFor(root)) > (known.marksSeen ?? known.token)) known.status = 'stale';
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
  const recalled = recallVerifiedSafeMedia(root);
  if (recalled) {
    const token = ++operationId;
    rootRecords.set(root, { fingerprint, status: 'safe', token, retries: 0, ...recalled });
    // Needs no check itself, but the rest of its post may still.
    if (root.dataset.tabcloserMediaState !== 'safe') watchUntilNear(root);
    releaseSafe(root, 'visual', false);
    return;
  }
  const previous = rootRecords.get(root);
  const domState = root.dataset.tabcloserMediaState;
  if (previous && previous.status !== 'stale' && domState) {
    if (metadataProtects(root) && root.dataset.tabcloserMediaState !== 'protected') protectGroup(root, 'metadata');
    // React may rebuild the text node without touching the media; re-apply
    // the quote (idempotent) for confirmed-mature roots.
    const reason = root.dataset.tabcloserMediaReason;
    if (domState === 'protected' && (reason === 'visual' || reason === 'metadata' || reason === 'group')) applyQuoteFor(root);
    // X has gone on building the cell since it was covered.
    if (coverHosts.has(root) && coverHosts.get(root) !== overlayHostFor(root)) setRootState(root, domState, reason);
    // Its player may have been out of the page when X's data named the video.
    if (domState === 'safe' && framesOwed(root)) recheckRoot(root);
    return;
  }
  const token = ++operationId;
  // The retry budget carries across re-discoveries of the same media.
  rootRecords.set(root, { fingerprint, status: 'pending', token, retries: previous?.retries || 0, lastTry: previous?.lastTry });
  setRootState(root, 'pending', 'pending');
  if (metadataProtects(root)) protectGroup(root, 'metadata');
  else watchUntilNear(root);
}

function discoverWithin(container, roots = candidateRootsWithin(container)) {
  // One that is queued was split meanwhile: its media is looked at next.
  for (const root of roots) if (!discoveryQueue.has(root)) discoverRoot(root);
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
        tweetLayerFor(root, article) === layer && replacesText(root));
      if (hidden) applyQuoteFor(hidden);
      else if (text.nextElementSibling?.classList.contains('tabcloser-quote')) text.nextElementSibling.remove();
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
    const record = rootRecords.get(root);
    if (record) record.status = 'stale';
  }
}

const discoveryQueue = new Set();
let discoveryScheduled = false;
// Passes that followed each other before the page got a turn. A few are normal.
// Should one ever keep causing the next, the page must not stand still for it:
// from then on there is one a turn, until a turn goes by without.
const maxPassesInARow = 20;
let passesInARow = 0;
let turnAwaited = false;

// Calls back when the page has had its turn, right before it is painted again.
// The timer is for a page that is not: Firefox holds timers back during a load.
function afterTurn(work) {
  let done = false;
  const once = () => {
    if (!done) work();
    done = true;
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(once);
  setTimeout(once, 0);
}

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
  // All cells are found before the first is covered: finding them measures the
  // page, which after a cover would have to be laid out again.
  const found = containers.map(container => candidateRootsWithin(container));
  containers.forEach((container, index) => discoverWithin(container, found[index]));
  if (observedRoots.size) sweepObservedRoots();
}

function queueDiscovery(container) {
  if (mode === 'off' || !container?.isConnected || extensionOwnedElement(container)) return;
  discoveryQueue.add(container);
  if (discoveryScheduled) return;
  discoveryScheduled = true;
  if (!turnAwaited) {
    turnAwaited = true;
    afterTurn(() => {
      turnAwaited = false;
      passesInARow = passesInARow > maxPassesInARow ? maxPassesInARow - 1 : 0;
    });
  }
  passesInARow += 1;
  // Coalesce mutation bursts into one microtask so discovery runs BEFORE the
  // browser paints the frame (preventing recycled-cell flashes and 4ms clamps).
  if (passesInARow <= maxPassesInARow) queueMicrotask(flushDiscoveryQueue);
  else afterTurn(flushDiscoveryQueue);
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

// The stylesheet goes by these marks on <html>.
function markPage() {
  document.documentElement.dataset.tabcloserXProtection = mode;
  document.documentElement.toggleAttribute('data-tabcloser-block-like', settings.blockLike && mode !== 'off');
}

// X's client clears every attribute of <html> but its own when it takes over
// the page, about two seconds into loading. Without the mode, media that nothing
// covers would stay invisible with X labels only and with protection off.
new MutationObserver(() => {
  if (protectionKey !== null && !document.documentElement.hasAttribute('data-tabcloser-x-protection')) markPage();
}).observe(document.documentElement, { attributes: true, attributeFilter: ['data-tabcloser-x-protection'] });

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
  const first = protectionKey === null;
  protectionKey = key;
  settings = nextSettings;
  mode = nextMode;
  markPage();
  xMetadataDebug('protection-state', {
    diagnosticVersion: 'video-looks-v3',
    sensitivity: settings.sensitivity,
    mode,
    labeledEnabled,
    modelEnabled,
  });
  operationId += 1;
  intersectionObserver.disconnect();
  observedRoots.clear();
  classificationQueue.length = 0;
  discoveryQueue.clear();
  discoveryScheduled = false;
  verifiedSafeMedia.clear();
  cancelDetachedVideoProbes();
  directVideoVerdictCache.clear();
  // Settings changes (notably sensitivity) invalidate earlier visual verdicts.
  visuallyProtectedTweetIds.clear();
  videoDecisionsByTweetId.clear();
  groupTriggersByTweetId.clear();
  heldRoots.clear();
  if (first) takeOverPage();
  else cellsSinceChange = new WeakSet();
  clearAllStates();
  if (mode !== 'off') discoverWithin(document);
  globalThis.TabCloserXInteractions?.refresh();
}

// An update of Custos starts this script anew in X tabs that stay open. What
// the former one left in the page is still there, but not what it knew, and X
// does not send its labels again: they are read back from the covers, as is the
// verdict on a video, whose file can no longer be found. Its other leftovers
// would never be looked after, so they go.
function takeOverPage() {
  for (const root of document.querySelectorAll('[data-tabcloser-media-state="protected"]')) {
    const tweetId = statusIdFor(root);
    const reason = root.dataset.tabcloserMediaReason;
    if (reason === 'metadata') {
      if (tweetId) sensitiveTweetIds.set(tweetId, 'metadata');
      for (const value of sourceValues(root)) {
        const url = TabCloserXMetadata.normalizeMediaUrl(value);
        if (url) sensitiveUrls.add(url);
      }
    } else if (reason === 'visual' && isVideoRoot(root)) rememberVisuallyProtectedTweet(tweetId);
  }
  document.querySelectorAll('.tabcloser-lightbox, .tabcloser-control-panel, .tabcloser-manual-text-notice, .tabcloser-video-probe')
    .forEach(node => node.remove());
  const revealed = ['revealed', 'overlay-revealed', 'text-revealed', 'quote-revealed', 'collapse-revealed'].map(name => 'data-tabcloser-' + name);
  document.querySelectorAll(revealed.map(name => '[' + name + ']').join()).forEach(node => {
    for (const name of revealed) node.removeAttribute(name);
  });
}

// X's data can name a video after its cell got a verdict without it. Shown, or
// covered because a check failed: its frames are still owed. Hidden on its
// thumbnail alone, or taken for a photo: the frames may clear it.
function recheckNamedVideos(tweetIds) {
  if (mode !== 'full' || !tweetIds.size) return;
  const roots = new Set([...document.querySelectorAll('[data-tabcloser-media-state="safe"], [data-tabcloser-media-state="protected"]')]
    .map(node => mediaRootFor(node) || node));
  for (const root of roots) {
    if (!tweetIds.has(statusIdFor(root))) continue;
    const decision = rootDecisions.get(root);
    const judged = root.dataset.tabcloserMediaState === 'protected' && !retryableReason.test(root.dataset.tabcloserMediaReason);
    const recheck = judged
      ? !!decision?.fallback || (decision?.source === 'image' && isVideoRoot(root))
      : framesOwed(root);
    if (recheck) recheckRoot(root);
  }
}

function rememberBucketedMediaTweet(map, key, tweetId, urls) {
  let bucket = map.get(key);
  if (bucket) {
    map.delete(key);
  } else {
    bucket = new Map();
  }
  map.set(key, bucket);
  bucket.delete(tweetId);
  bucket.set(tweetId, urls);
  while (bucket.size > maxTweetsPerAuthorBucket) bucket.delete(bucket.keys().next().value);
  while (map.size > maxTrackedAuthorBuckets) map.delete(map.keys().next().value);
}

function addSensitiveMetadata(metadata) {
  const directVideoTweetIds = new Set();
  for (const [tweetId, source] of Object.entries(metadata?.videoSourcesByTweetId || {})) {
    if (rememberDirectVideoSource(tweetId, source) || directVideoSourcesByTweetId.has(String(tweetId))) {
      directVideoTweetIds.add(String(tweetId));
    }
  }
  for (const [rawPoster, entry] of Object.entries(metadata?.videoSourcesByPoster || {})) {
    if (!TabCloserXMediaUtils.isXMediaUrl(entry?.url) || !/^https:\/\//.test(rawPoster)) continue;
    const poster = mediaAddress(rawPoster);
    const tweetId = entry.tweetId == null ? null : String(entry.tweetId);
    directVideosByPoster.delete(poster);
    directVideosByPoster.set(poster, { url: entry.url, tweetId });
    trimOldestMapEntries(directVideosByPoster, maxVideoAddresses);
    if (tweetId) directVideoTweetIds.add(tweetId);
  }
  // Wake detail-page waiters once every poster of the batch is known.
  for (const entry of Object.values(metadata?.videoSourcesByPoster || {})) {
    if (entry?.tweetId != null) wakeDirectVideoWaiters(String(entry.tweetId), null);
  }
  let receivedSensitive = false;
  const promoteSensitiveTweet = (tweetId, urls = [], origin = 'metadata') => {
    const id = String(tweetId);
    const newlyAdded = !sensitiveTweetIds.has(id);
    if (newlyAdded) sensitiveTweetIds.set(id, origin);
    wakeDirectVideoWaiters(id, null);
    receivedSensitive = true;
    for (const raw of urls) {
      const normalized = TabCloserXMetadata.normalizeMediaUrl(raw);
      if (normalized) sensitiveUrls.add(normalized);
    }
    if (newlyAdded && mediaTweetsBySourceStatusId.has(id)) {
      const dependents = mediaTweetsBySourceStatusId.get(id);
      mediaTweetsBySourceStatusId.delete(id);
      for (const [depId, depUrls] of dependents) promoteSensitiveTweet(depId, depUrls, 'source');
    }
  };
  for (const url of metadata?.urls || []) {
    const normalized = TabCloserXMetadata.normalizeMediaUrl(url);
    if (normalized) {
      sensitiveUrls.add(normalized);
      receivedSensitive = true;
    }
  }
  for (const tweetId of metadata?.tweetIds || []) {
    promoteSensitiveTweet(tweetId);
  }
  for (const rawAuthorId of metadata?.flaggedAuthorIds || []) {
    const authorId = String(rawAuthorId);
    if (!authorId) continue;
    flaggedAuthorIds.delete(authorId);
    flaggedAuthorIds.add(authorId);
    if (mediaTweetsByAuthorId.has(authorId)) {
      const tweets = mediaTweetsByAuthorId.get(authorId);
      mediaTweetsByAuthorId.delete(authorId);
      for (const [tweetId, urls] of tweets) promoteSensitiveTweet(tweetId, urls, 'account');
    }
  }
  for (const entry of metadata?.mediaTweets || []) {
    const tweetId = entry?.id == null ? null : String(entry.id);
    if (!tweetId || sensitiveTweetIds.has(tweetId)) continue;
    const authors = Array.isArray(entry.authors) ? entry.authors.map(String).filter(Boolean) : [];
    const sources = Array.isArray(entry.sources) ? entry.sources.map(String).filter(Boolean) : [];
    const urls = Array.isArray(entry.urls) ? entry.urls : [];
    const flaggedAccount = authors.some(id => flaggedAuthorIds.has(id));
    if (flaggedAccount || sources.some(id => sensitiveTweetIds.has(id))) {
      promoteSensitiveTweet(tweetId, urls, flaggedAccount ? 'account' : 'source');
      continue;
    }
    for (const authorId of authors) rememberBucketedMediaTweet(mediaTweetsByAuthorId, authorId, tweetId, urls);
    for (const sourceId of sources) rememberBucketedMediaTweet(mediaTweetsBySourceStatusId, sourceId, tweetId, urls);
  }
  // Long sessions keep receiving labels; keep the newest few thousand.
  for (const labels of [sensitiveUrls, sensitiveTweetIds, flaggedAuthorIds]) {
    while (labels.size > maxSensitiveLabels) labels.delete(labels.keys().next().value);
  }
  recheckNamedVideos(directVideoTweetIds);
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
let viewerTouch = null;

// X's photo viewer on phones goes by the finger alone when it is swiped to the
// next photo. A tap there makes X's own buttons disappear, so for X it ends
// without having been one.
function letSwipesThrough(event) {
  const finger = event.changedTouches[0];
  const start = viewerTouch;
  viewerTouch = event.type === 'touchstart' && event.touches.length === 1 ? finger : null;
  if (event.type !== 'touchend' || !start || Math.hypot(finger.clientX - start.clientX, finger.clientY - start.clientY) > 10) return;
  event.stopImmediatePropagation();
  event.target.dispatchEvent(new TouchEvent('touchcancel', { bubbles: true }));
}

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
  if (event.type.startsWith('touch')) {
    if (event.target.closest('[role="dialog"], [aria-modal="true"]')) { letSwipesThrough(event); return; }
    // X refreshes a list that is pulled down, and closes its video viewer in the
    // same way. Their elements may hear of the finger. The post and its media
    // would learn of it on the document: it is stopped right below that.
    if (event.eventPhase === Event.CAPTURING_PHASE) return;
  }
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
for (const type of ['touchstart', 'touchend']) document.documentElement.addEventListener(type, blockPendingOrProtectedActivation, { passive: true });
// A finger held on a cover would open X's own menu for the photo beneath it.
window.addEventListener('contextmenu', event => {
  if (event.pointerType === 'touch') blockPendingOrProtectedActivation(event);
}, true);
document.addEventListener('keydown', event => {
  if (event.key === 'Enter' || event.key === ' ') blockPendingOrProtectedActivation(event);
  // X's "L" hotkey likes the focused tweet; block it for censored posts, but
  // never while the user is typing.
  if (settings.blockLike && (event.key === 'l' || event.key === 'L') &&
      !event.ctrlKey && !event.metaKey && !event.altKey) {
    const active = document.activeElement;
    // X's late-2026 client focuses an element around the post's <article>.
    const posts = active instanceof Element && !active.matches('input, textarea, [contenteditable="true"], [contenteditable=""], [role="textbox"]')
      ? [active.closest('article'), active.closest('[role="article"], [data-navigation-stop]')?.querySelector('article')] : [];
    if (posts.some(post => ownMediaProtected(post))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      event.stopPropagation();
    }
  }
}, true);
document.addEventListener('play', event => {
  if (!(event.target instanceof HTMLMediaElement)) return;
  if (interruptedPlayer !== event.target) interruptedPlayer = null;
  if (event.target.closest('[data-tabcloser-manual-post]')) { blockMediaPlayback(event.target); return; }
  const root = mediaRootFor(event.target);
  const rootState = root?.dataset.tabcloserMediaState;
  // Full mode is fail-closed (only verified-safe may play); labeled mode only
  // stops media that X's label explicitly protected.
  const blocked = mode === 'full' ? rootState !== 'safe' : rootState === 'pending' || rootState === 'protected';
  if (blocked) blockMediaPlayback(event.target, rootState !== 'protected' || !verdictReason(root.dataset.tabcloserMediaReason));
}, true);

// A player is shown in the end even if every check of it failed, which mostly
// means that the connection was gone. Once it plays, the connection is back: one
// more try, covered meanwhile.
document.addEventListener('playing', event => {
  const root = event.target instanceof HTMLMediaElement ? mediaRootFor(event.target) : null;
  const record = rootRecords.get(root);
  if (mode !== 'full' || !record?.unfinished || root.dataset.tabcloserMediaState !== 'safe') return;
  record.unfinished = false;
  record.lastTry = true;
  record.retries = retryDelaysMs.length;
  recheckRoot(root);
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
  queueDiscovery(root);
}

new MutationObserver(mutations => {
  if (cellsSinceChange) {
    for (const { addedNodes } of mutations) for (const node of addedNodes) if (node instanceof Element) clearFormerStates(node);
  }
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
        // X's link over a photo can come after the photo it belongs to.
        queueDiscovery(node.matches(mediaLinkSelector) ? node.parentElement : node);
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

// When a mark takes effect or is removed, its media is checked again. A video
// mark also lifts the verdict that video gave its whole post, so every media
// item of the post is checked again on its own. A post that is not on the page
// now may come back to it, and then goes by the marks as well.
function marksChanged(changes) { // media key → { active, video }
  const now = ++operationId;
  const videoPosts = new Set();
  for (const [key, { active, video }] of changes) {
    const tweetId = key.slice(0, key.indexOf('|'));
    marksChangedIn.set(tweetId, now);
    if (video) {
      videoPosts.add(tweetId);
      visuallyProtectedTweetIds.delete(tweetId);
      videoDecisionsByTweetId.delete(tweetId);
    }
    if (active) dropGroupTrigger(tweetId, key);
  }
  for (const root of document.querySelectorAll('[data-tabcloser-media-state]')) {
    const tweetId = statusIdFor(root);
    if (marksChangedIn.get(tweetId) !== now || globalThis.TabCloserXInteractions?.manuallyHidden(root)) continue;
    const record = rootRecords.get(root);
    if (videoPosts.has(tweetId) || changes.has(stableMediaVerificationKey(root))) recheckRoot(root);
    else if (record) record.marksSeen = now;
  }
}

globalThis.TabCloserXCoordinator = {
  decisionFor: root => rootDecisions.get(root),
  labelOriginFor: root => sensitiveTweetIds.get(statusIdFor(root)) || null,
  invalidate(root) { const record = rootRecords.get(root); if (record) record.status = 'stale'; },
  isVideoRoot,
  marksChanged,
};

browser.storage.local.get('xProtection')
  .then(data => setProtection(data.xProtection))
  .catch(error => {
    xMetadataDebug('protection-storage-error', { error: String(error?.message || error) });
    setProtection(null);
  });
