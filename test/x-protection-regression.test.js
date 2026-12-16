const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const coordinator = readFileSync(path.join(root, 'x-protection-v2.js'), 'utf8');
const stylesheet = readFileSync(path.join(root, 'x-protection-v3.css'), 'utf8');
const classifier = readFileSync(path.join(root, 'classifier-entry.js'), 'utf8');

test('candidate discovery stays narrow while claiming native warning status tiles', () => {
  assert.doesNotMatch(coordinator, /card\.wrapper/);
  assert.doesNotMatch(coordinator, /a\[href\*="\/status\/"\] img/);
  assert.doesNotMatch(stylesheet, /card\.wrapper/);
  assert.match(coordinator, /function nativeWarningRootFor/);
  assert.match(coordinator, /warningPattern\.test\(link\.textContent/);
});

test('verdict roots override the fail-closed hiding rule', () => {
  const hideIndex = stylesheet.indexOf(':not([data-tabcloser-x-protection="off"])');
  const anchorIndex = stylesheet.search(/\[data-tabcloser-media-state\] \{[^}]*visibility: visible !important/);
  assert.ok(hideIndex >= 0);
  assert.ok(anchorIndex > hideIndex, 'the verdict re-anchor must follow the hide rule');
  assert.match(stylesheet, /:where\(html/, 'the hide rule must stay at zero specificity so nested verdict roots win');
  for (const address of ['^="https://pbs.twimg.com/media/', '^="https://pbs.twimg.com/card_img/', '*=".video.pscp.tv/']) {
    assert.ok(stylesheet.includes('img[src' + address + '"]'), 'hidden by its address until it has a cell: ' + address);
  }
  assert.match(stylesheet, /:where\(:not\(\[data-tabcloser-media-state\]\)\) > \*/, 'hiding applies to direct children only');
});

test('inference runs in a worker: webgl first, then a local WebAssembly fallback, then cpu', () => {
  const worker = readFileSync(path.join(root, 'classifier-worker-entry.js'), 'utf8');
  const build = readFileSync(path.join(root, 'scripts', 'build.mjs'), 'utf8');
  assert.match(classifier, /new Worker\(/);
  assert.doesNotMatch(classifier, /setBackend/);
  const order = ["useBackend('webgl')", "useBackend('wasm')", "useBackend('cpu')"].map(step => worker.indexOf(step));
  assert.ok(order.every(index => index >= 0) && order[0] < order[1] && order[1] < order[2], 'backends must be tried in speed order');
  assert.match(worker, /if \(!\(await tf\.setBackend\(name\)\)\) throw/, 'a backend that fails to initialize must not be reported as active');
  assert.match(worker, /setWasmPaths\(new URL\('wasm\/', self\.location\.href\)\.href\)/, 'WebAssembly binaries load from the extension, never remotely');
  assert.match(build, /tfjs-backend-wasm-simd\.wasm/);
});

test('graphql response bytes stream through before metadata parsing', () => {
  const background = readFileSync(path.join(root, 'background.js'), 'utf8');
  const onData = background.indexOf('filter.ondata');
  const write = background.indexOf('filter.write(event.data)');
  const onStop = background.indexOf('filter.onstop');
  assert.ok(onData >= 0 && write > onData && write < onStop, 'filter must forward each chunk inside ondata');
});

test('VPN-stable author sensitivity is applied directly without persisted learning', () => {
  const background = readFileSync(path.join(root, 'background.js'), 'utf8');
  const metadata = readFileSync(path.join(root, 'x-metadata.js'), 'utf8');
  assert.match(metadata, /authorHasSensitivityMarker\(node\)/);
  assert.match(metadata, /const tweetNode = isTweetNode\(node, media, pairedTweet\)/);
  assert.match(background, /storage\.local\.remove\(\['xSensitiveTweetCache', 'xRestrictedAuthorCache'\]\)/);
  assert.doesNotMatch(background, /state\.x(?:SensitiveTweet|RestrictedAuthor)Cache/);
  assert.doesNotMatch(background, /storage\.local\.set\(\{\s*x(?:SensitiveTweet|RestrictedAuthor)Cache/);
  assert.doesNotMatch(metadata, /rememberSensitiveTweetIds|sensitiveTweetIdsFromCache/);
});

test('obsolete learning-cache cleanup cannot prevent protection settings from loading', () => {
  const background = readFileSync(path.join(root, 'background.js'), 'utf8');
  const protectionAssignment = background.indexOf('state.xProtection = {');
  const cacheCleanup = background.indexOf("browser.storage.local.remove(['xSensitiveTweetCache', 'xRestrictedAuthorCache'])");
  assert.ok(protectionAssignment >= 0 && cacheCleanup > protectionAssignment,
    'optional cache deletion must happen only after protection settings are restored');
  assert.match(background, /storage\.local\.remove\([^;]+\)\.catch\(\(\) => \{\}\)/,
    'optional cache deletion must not abort background startup');
});

test('background restores X protection in already-open tabs after an extension reload', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  const background = readFileSync(path.join(root, 'background.js'), 'utf8');
  const contentScript = manifest.content_scripts[0];

  assert.ok(manifest.permissions.includes('scripting'),
    'restoring an existing tab requires the scripting permission');
  assert.match(coordinator, /message\?\.type === 'tabCloserProtectionPing'/,
    'the coordinator must answer a versioned liveness probe');
  assert.match(coordinator, /const xProtectionCoordinatorVersion = 'media-controls-v2'/);
  assert.match(coordinator, /version: xProtectionCoordinatorVersion/);
  assert.match(background, /browser\.tabs\.sendMessage\(tab\.id, \{ type: 'tabCloserProtectionPing' \}\)/,
    'healthy tabs must be detected before any injection is attempted');
  assert.match(background, /if \(response\?\.version === xContentScriptVersion\) return;/,
    'a healthy coordinator must prevent duplicate injection');
  const pingIndex = background.indexOf("browser.tabs.sendMessage(tab.id, { type: 'tabCloserProtectionPing' })");
  const cssIndex = background.indexOf('browser.scripting.insertCSS');
  const scriptIndex = background.indexOf('browser.scripting.executeScript');
  assert.ok(pingIndex >= 0 && cssIndex > pingIndex && scriptIndex > cssIndex,
    'ping, CSS restoration, and script restoration must remain in safe order');

  assert.match(background, /browser\.scripting\.insertCSS/);
  assert.match(background, /browser\.scripting\.executeScript/);

  let previousIndex = -1;
  for (const file of contentScript.js) {
    const index = background.indexOf(`'${file}'`);
    assert.ok(index > previousIndex, `${file} must be reinjected in manifest order`);
    previousIndex = index;
  }
  for (const file of contentScript.css) {
    assert.ok(background.includes(`'${file}'`), `${file} must be restored with the coordinator`);
  }
  for (const pattern of contentScript.matches) {
    assert.ok(background.includes("'" + pattern + "'"), 'existing-tab query must include ' + pattern);
  }

  const loadState = background.lastIndexOf('await loadState();');
  const restoreTabs = background.lastIndexOf('await ensureExistingXTabsProtected();');
  assert.ok(loadState >= 0 && restoreTabs > loadState,
    'existing-tab restoration must run after protection settings load');
});

test('blur is the default cover, scales with the cell, and keeps a fixed-radius fallback', () => {
  const background = readFileSync(path.join(root, 'background.js'), 'utf8');
  assert.match(background, /sacredArt: raw\.sacredArt === true/, 'sacred art is opt-in');
  assert.match(coordinator, /tabcloser-media-overlay-blur/);
  for (const state of ['protected']) {
    const selector = '[data-tabcloser-media-state="' + state + '"] > :not(.tabcloser-media-overlay) {';
    const from = stylesheet.indexOf(selector);
    const rule = from < 0 ? '' : stylesheet.slice(from, stylesheet.indexOf('}', from));
    const filters = rule.match(/filter:[^;]*/g) || [];
    assert.equal(filters.length, 2, state + ' needs a fixed fallback followed by the scaled blur');
    assert.match(filters[0], /blur\(\d+px\)/, state + ' fallback must be a plain radius');
    assert.match(filters[1], /blur\(max\(\d+px, calc\(var\(--tabcloser-media-side/, state + ' blur must scale with the cell');
  }
  assert.match(stylesheet, /\.tabcloser-media-overlay-blur \{[^}]*cursor: pointer/);
});

test('pending and protected media show blurred previews while staying unplayable and unclickable', () => {
  // Blur targets the root's children (not bare img/video selectors) because X
  // renders photos as background-image divs the img selector misses.
  assert.match(stylesheet, /\[data-tabcloser-media-state="pending"\] > :not\(\.tabcloser-media-overlay\) \{[^}]*blur\(/);
  assert.match(stylesheet, /\[data-tabcloser-media-state="protected"\] > :not\(\.tabcloser-media-overlay\) \{[^}]*blur\(/);
  assert.match(stylesheet, /\[data-tabcloser-media-state="pending"\] :fullscreen,\s*\[data-tabcloser-media-state="protected"\] :fullscreen \{[^}]*blur\(/,
    'full screen takes a player out of its blurred cell');
  assert.match(stylesheet, /\.tabcloser-media-overlay-pending \{[^}]*background-color: transparent !important/);
  assert.match(stylesheet, /\.tabcloser-media-overlay \{[^}]*rgba\(/, 'protected overlay must be translucent over the blur');
  assert.match(coordinator, /tabcloser-media-overlay-pending/);
});

test('with sacred art on, protected media is covered by a deterministic painting with a corner notice', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.ok(manifest.web_accessible_resources.some(entry => entry.resources.includes('assets/sacred-art/*')),
    'paintings must be web-accessible on X pages');
  assert.ok(manifest.content_scripts[0].js.includes('sacred-art-list.js'), 'the generated art list must load before the coordinator');
  assert.match(coordinator, /const key = sacredArtKeyFor\(root\);[\s\S]{0,900}hashString\(key\)/, 'artwork choice must use a stable post/media identity');
  assert.match(coordinator, /sacredArtByRoot\.get\(root\)/, 'a mounted media root must retain its painting through source churn');
  assert.match(coordinator, /state === 'protected' && mature && settings\.sacredArt \? sacredArtUrlFor\(root\) : null/,
    'only confirmed mature verdicts may show a painting, and only when sacred art is on');
  assert.match(coordinator, /willRetry = state === 'protected' && !mature && retryableReason\.test/,
    'failure verdicts awaiting retry must render like the pending state');
  assert.doesNotMatch(stylesheet, /\.tabcloser-media-overlay-art \{[^}]*background-size/,
    'the overlay itself must not carry the painting: an unblurred cover copy duplicates the artwork');
  assert.match(stylesheet, /\.tabcloser-overlay-backdrop \{[^}]*background-size: cover !important/,
    'the backdrop must fill the whole media cell');
  assert.match(stylesheet, /\.tabcloser-overlay-backdrop \{[^}]*filter: blur/,
    'the backdrop must be blurred so it never reads as a second copy of the painting');
  assert.match(stylesheet, /\.tabcloser-overlay-artwork \{[^}]*background-size: contain !important/,
    'the foreground artwork must remain fully visible instead of being cropped');
  assert.match(coordinator, /function paintArtworkWhenReady/,
    'paintings must be decode-gated so progressive JPEG bands never flash');
  assert.doesNotMatch(stylesheet, /object-fit\s*:/, 'the extension must not contribute Firefox object-fit parse warnings');
  assert.match(stylesheet, /\.tabcloser-media-overlay \{[^}]*background-color:/, 'the base overlay must not use the background shorthand, which would reset the painting');
  assert.doesNotMatch(stylesheet, /\.tabcloser-media-overlay \{[^}]*background: rgba/);
});

test('clicking censored media opens the painting viewer instead of X\'s photo modal', () => {
  const clickIndex = coordinator.indexOf('event.preventDefault');
  const lightboxIndex = coordinator.indexOf('if (url) openLightbox(url);');
  assert.ok(clickIndex >= 0 && lightboxIndex > clickIndex, 'the viewer must open only after X\'s activation is blocked');
  assert.match(coordinator, /reason === 'visual' \|\| reason === 'metadata'/, 'the viewer opens only for confirmed mature verdicts');
  assert.match(stylesheet, /\.tabcloser-lightbox \{[^}]*position: fixed !important/);
});

test('quote replacement and like blocking are opt-in and reversible', () => {
  const background = readFileSync(path.join(root, 'background.js'), 'utf8');
  const quotes = readFileSync(path.join(root, 'catholic-quotes.js'), 'utf8');
  assert.match(background, /replaceText: raw\.replaceText === true/, 'toggles default off');
  assert.match(background, /blockLike: raw\.blockLike === true/);
  assert.match(coordinator, /settings\.replaceText/, 'quote swap must respect its toggle');
  assert.match(coordinator, /settings\.blockLike/, 'like blocking must respect its toggle');
  assert.match(coordinator, /restoreLayerText\(article, layer\)/, 'released media must restore the original text of its own layer');
  assert.match(coordinator, /likeButtonSelector = '\[data-testid="like"\], \[data-engagement-action="like"\] button:not\(\[aria-pressed="true"\]\)'/,
    'only the like button is blocked, not unlike');
  assert.match(coordinator, /closest\(likeButtonSelector\)/);
  assert.ok(JSON.stringify(quotes.match(/text:/g).length) > 10, 'quote collection present');
});

test('labeled mode hides only X-labelled media; full mode stays fail-closed', () => {
  const background = readFileSync(path.join(root, 'background.js'), 'utf8');
  assert.match(coordinator, /if \(mode === 'labeled'\) \{[\s\S]{0,220}metadataProtects\(root\)[\s\S]{0,80}return;/);
  assert.match(stylesheet, /:not\(\[data-tabcloser-x-protection="labeled"\]\)/, 'default hiding must not apply in labeled mode');
  assert.match(background, /state\.xProtection\.labeled\.enabled/, 'metadata observer keyed to the labeled tier');
  assert.match(background, /state\.xProtection\.model\.enabled/, 'classifier keyed to the model tier');
  assert.match(background, /legacyEnabled/, 'legacy single-toggle settings must migrate');
});

test('transient classification failures retry with backoff instead of censoring forever', () => {
  assert.match(coordinator, /scheduleRetry\(root\)/);
  assert.match(coordinator, /\^\(\?:error\|timeout\)\$/, 'only error and timeout verdicts may retry');
});

test('classifier and failure verdicts hide only their own cell; only X labels hide the group', () => {
  assert.match(coordinator, /function protectUnsafeResult/);
  assert.match(coordinator, /if \(reason === 'metadata'\) \{\s*protectGroup\(root, reason\);/, 'only the tweet-level X label spreads to siblings');
  assert.doesNotMatch(coordinator, /protectGroup\(root, result\.reason/, 'classification results must route through protectUnsafeResult');
});

test('the sensitivity preset reaches the worker, keys the cache, and cannot loosen under lock', () => {
  const background = readFileSync(path.join(root, 'background.js'), 'utf8');
  const worker = readFileSync(path.join(root, 'classifier-worker-entry.js'), 'utf8');
  assert.match(worker, /decidePredictions\([\s\S]{0,200}\bsensitivity,/);
  assert.match(background, /MODEL_VERSION \+ '\|' \+ sensitivity \+ '\|' \+ mediaKey/, 'cached verdicts must be per-preset');
  assert.match(background, /nextRank < SENSITIVITY_RANK\[current\.model\.sensitivity\] && isLockActive\(current\.model\.lockUntil\)/,
    'lowering sensitivity while the model tier is locked must be refused');
});

test('an X sensitivity flag hard-blocks before any visual classification', () => {
  assert.match(coordinator, /function metadataProtects/);
  assert.match(coordinator, /if \(metadataProtects\(root\)\) \{\s*protectGroup\(root, 'metadata'\);\s*return;/);
});

test('the overlay and click blocker cover the full clickable photo/video cell', () => {
  assert.match(coordinator, /overlayHostFor/);
  assert.match(coordinator, /host\.appendChild\(overlay\)/);
  assert.match(coordinator, /\[data-tabcloser-overlay-host\]'\)/, 'click blocker must include the overlay host');
  assert.doesNotMatch(stylesheet, /\[data-tabcloser-overlay-host\] \{[^}]*position: relative !important/,
    'the base host must preserve X grid anchors that are already positioned');
  assert.match(stylesheet, /\[data-tabcloser-overlay-host="static"\] \{[^}]*position: relative !important/,
    'only static hosts receive the positioning fallback');
});

test('emoji, avatar, and hashflag images never become media roots or classifier input', () => {
  assert.doesNotMatch(coordinator, /return node\.parentElement/, 'generic parent fallback recreates emoji/avatar roots');
  assert.match(coordinator, /\/emoji\//);
  assert.match(coordinator, /\/profile_images\//);
  assert.match(coordinator, /abs\.twimg\.com/);
  assert.match(coordinator, /filter\(image => !decorativeImage\(image\)\)/);
});

test('videos use metadata, posters, and bounded detached frames without touching visible playback', () => {
  const metadata = readFileSync(path.join(root, 'x-metadata.js'), 'utf8');
  assert.match(coordinator, /async function classifyVideoPoster/);
  assert.match(coordinator, /classifyUrl\(poster, keyPrefix \+ '\|poster\|' \+ normalized\)/);
  assert.match(metadata, /function extractDirectVideoSources/);
  assert.deepEqual(require('../x-verdict.js').VIDEO_LOOKS, { base: [0.15, 0.5, 0.85], extra: [0.3, 0.65, 0.95] },
    'three frames of a video, and at most three more of a suspicious one');
  assert.match(coordinator, /if \(!decision\.settled\) \{\s+control\.extendDeadline/,
    'extra frames may only run for a suspicious, undecided video');
  assert.match(coordinator, /function sampleDetachedVideoSource/);
  assert.ok(coordinator.includes('probe.currentTime = time'));
  assert.ok(coordinator.includes("reject(new Error('detached video probe timeout'))"));
  assert.ok(coordinator.includes('arm(8000);'), 'detached probing must have a hard time ceiling');
  assert.ok(coordinator.includes('control.extendDeadline?.(6000);'),
    'extra frames earn one bounded deadline extension, never an open-ended cap');
  assert.ok(coordinator.includes('disposeDetachedVideoProbe(probe)'));
  assert.doesNotMatch(coordinator, /classifyVideoFrames/);
  assert.doesNotMatch(coordinator, /videoSampleTimes/);
  assert.doesNotMatch(coordinator, /video\.buffered/);
  assert.doesNotMatch(coordinator, /video\.currentTime\s*=/);
});

test('a responsive-image fingerprint change requeues instead of leaving media pending', () => {
  assert.doesNotMatch(coordinator, /\[element\.currentSrc, element\.src, element\.poster\]/);
  assert.match(coordinator, /rootFingerprint\(root\) !== fingerprint[\s\S]{0,120}discoverRoot\(root\)/);
  assert.match(coordinator, /attributeFilter: \['src', 'srcset', 'poster', 'href'\]/);
});

test('fragmented VPN responses and slow media loads stay bounded', () => {
  const background = readFileSync(path.join(root, 'background.js'), 'utf8');
  assert.match(background, /responseChunks\.push\(/, 'fragmented VPN responses must accumulate linearly');
  assert.match(background, /responseChunks\.join\(''\)/, 'captured chunks should join only once at stream completion');
  assert.doesNotMatch(background, /response \+= decoder\.decode/, 'per-chunk string concatenation becomes quadratic');
  assert.match(background, /const xClassifierInFlight = new Map\(\)/);
  assert.match(background, /enqueueXMediaLoad/);
  assert.match(background, /xClassifierInFlight\.get\(cacheKey\)/);
  assert.doesNotMatch(background, /enqueueXClassification\(async \(\) => \{\s*try \{\s*const imageData/,
    'network loading must happen before entering the serial inference queue');
});

test('mutation bursts are batched and extension-owned artwork is excluded from discovery', () => {
  assert.match(coordinator, /function queueDiscovery/);
  assert.match(coordinator, /function extensionOwnedElement/);
  assert.match(coordinator, /if \(extensionOwnedElement\(node\)\) return null;/);
  const observer = coordinator.slice(coordinator.indexOf('new MutationObserver'));
  assert.match(observer, /queueDiscovery\(/);
  assert.doesNotMatch(observer, /discoverWithin\(node\)/, 'observer callbacks must not synchronously scan every added subtree');
});

test('while a finger holds the reveal button, the panel around it is see-through but stays held', () => {
  const phones = stylesheet.slice(stylesheet.lastIndexOf('@media (pointer: coarse)'));
  assert.match(phones, /\[data-tabcloser-revealing\] > \* \{ visibility: hidden !important; \}/);
  // Hidden with the rest, the button would lose the finger and end the reveal.
  assert.match(phones, /\[data-tabcloser-revealing\] :is\(\.tabcloser-hold, \.tabcloser-meter\) \{ visibility: visible !important; \}/);
});
