// The add-on's side of X's page. It reads each reply from page-hook.js, and the
// data X puts into the page itself, with Custos's own code (x-metadata.js and
// the matching from x-protection-v2.js), and notes when each picture entered
// the page and was drawn. What leaves this file are counts, times, field names
// and scrambled numbers: no names, texts, addresses or pictures.
(() => {
  const metadata = globalThis.TabCloserXMetadata;
  const scramble = globalThis.custosScramble;
  const now = () => performance.now();
  const epoch = time => Math.round((performance.timeOrigin + time) * 10) / 10;

  // === What goes to the background ===
  let waiting = [], timer = null;
  function log(kind, detail = {}) {
    waiting.push({ kind, at: epoch(now()), ...detail });
    timer ??= setTimeout(flush, 300);
  }
  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!waiting.length || !chrome.runtime?.id) return; // removed or reloaded meanwhile
    const entries = waiting;
    waiting = [];
    chrome.runtime.sendMessage({ entries }).catch(() => {
      waiting = entries.concat(waiting);
      timer ??= setTimeout(flush, 2000);
    });
  }

  // Which kind of page this is. X's own names for a profile's tabs are kept.
  function pageKind(path = location.pathname) {
    const [first = '', second = '', , third = ''] = path.split('/').slice(1);
    if (first === '' || first === 'home') return 'home';
    if (/^(?:search|explore|i|settings|messages|notifications|compose|jobs|bookmarks|hashtag)$/.test(first)) return first;
    if (second === 'status') return third ? 'viewer' : 'post';
    return !second ? 'profile' : /^[a-z_]{3,20}$/.test(second) ? 'profile/' + second : 'other';
  }

  // === Labels, matched as Custos matches them ===
  const labels = globalThis.custosLabels(now);
  const dataByPicture = new Map(); // picture address → when its data was read, and from where
  const dataByPost = new Map();

  function read(text, source, call = {}) {
    look();
    const startedAt = now();
    const payloads = source === 'page' ? metadata.extractEmbeddedPayloads(text) : metadata.parseGraphqlBody(text);
    // As collectXPayloads in background.js puts one reply together.
    const found = { urls: [], tweetIds: [], flaggedAuthorIds: [], mediaTweets: [] };
    let posts = 0;
    for (const payload of payloads) {
      const bundle = metadata.extractPayloadBundle(payload, { includeAccounts: true });
      for (const name in found) found[name].push(...bundle[name]);
      posts += bundle.tweets;
    }
    labels.add(found);
    const readAt = now();
    const media = new Set([...found.tweetIds, ...found.mediaTweets.map(post => post.id)].map(String));
    const marked = [...media].filter(post => labels.of(null, post)).length;
    if (marked >= 2 && marked * 3 >= media.size) beCareful(true);
    refresh();
    const summary = {
      source, page: pageKind(), payloads: payloads.length, length: text.length, posts, readMs: Math.round((readAt - startedAt) * 100) / 100,
      labelledPosts: new Set(found.tweetIds).size, labelledAddresses: new Set(found.urls).size,
      flaggedAccounts: new Set(found.flaggedAuthorIds).size, unlabelledMediaPosts: found.mediaTweets.length, mediaPosts: media.size, markedPosts: marked,
    };
    // X does not wait for this part.
    setTimeout(() => {
      const warnings = study(payloads, found, source, readAt);
      refresh();
      log('warnings', { n: call.n ?? null, operation: call.operation ?? null, page: summary.page, ...warnings });
    }, 0);
    return { summary, readAt };
  }

  // Every field in X's data that looks like a warning and whose it is, found
  // without x-metadata.js, to see whether that file misses any.
  const warningKey = /sensitiv|nudity|adult|violence|gore|nsfw|mature|interstitial|withheld|tombstone|visibility|limited_action|age_?verif|restricted/i;
  const empty = value => value == null || value === false || value === '' || value === 0 ||
    (typeof value === 'object' && !Object.keys(value).length);
  const shortValue = value => typeof value === 'object' ? (Array.isArray(value) ? 'list' : '{' + Object.keys(value).slice(0, 6).join(',') + '}')
    : typeof value === 'string' ? (/^[A-Za-z0-9_.:-]{1,40}$/.test(value) ? value : 'text') : String(value);

  function study(payloads, found, source, readAt) {
    const posts = new Set(found.tweetIds), flagged = new Set(found.flaggedAuthorIds);
    const fields = {}, missed = [], shapes = {};
    let hiddenFalse = 0;
    const seen = new Set();
    (function walk(node, owner) {
      if (typeof node === 'string') {
        if (node.startsWith('https://pbs.twimg.com/')) {
          const address = metadata.normalizeMediaUrl(node);
          if (!dataByPicture.has(address)) dataByPicture.set(address, { at: readAt, source });
        }
        return;
      }
      if (!node || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) { for (const child of node) walk(child, owner); return; }
      const type = typeof node.__typename === 'string' ? node.__typename : '';
      const id = node.rest_id ?? node.legacy?.id_str ?? null;
      if (type === 'User') owner = { ...owner, user: id == null ? 'without a number' : String(id) };
      else if (node.tweet?.rest_id) owner = { post: String(node.tweet.rest_id) };
      else if (type.startsWith('Tweet') && id != null) owner = { post: String(id) };
      if (owner.post && !owner.user && !dataByPost.has(owner.post)) dataByPost.set(owner.post, { at: readAt, source });
      for (const key in node) {
        const value = node[key];
        if (warningKey.test(key)) {
          if (value === false && key === 'possibly_sensitive') hiddenFalse += 1;
          if (!empty(value)) {
            const name = (owner.user ? 'account ' : owner.post ? 'post ' : 'other ') + key + '=' + shortValue(value);
            const known = /^(?:possibly_sensitive|profile_interstitial_type|mediaVisibilityResults)$|sensitive_media_warning$/.test(key);
            const understood = known ? (owner.user ? flagged.has(owner.user) : posts.has(owner.post)) : null;
            const count = fields[name] ||= { found: 0, understood: 0, missed: 0 };
            count.found += 1;
            if (understood === true) count.understood += 1;
            if (understood === false) { count.missed += 1; if (missed.length < 10) missed.push({ name, keys: Object.keys(node).slice(0, 60) }); }
            if (understood === null) shapes[name] ||= Object.keys(node).slice(0, 40);
          }
        }
        walk(value, owner);
      }
    })(payloads, {});
    return { fields, notSensitive: hiddenFalse, missed, otherFields: shapes };
  }

  // === Replies from X's page ===
  const operationOf = url => new URL(url).pathname.split('/').pop().slice(0, 60);
  const replies = new Map();
  const releasedEarly = new Map(); // given to X before they were read
  let hooked = false;
  const heard = {
    hook: detail => { hooked = true; keepMark(); log('document', { hook: true, hookAt: detail.at, scriptsBefore: detail.scriptsBefore, readyState: detail.readyState, prerendered: document.prerendering || undefined }); },
    call({ n, via, url, method, requestAt }) {
      log('call', { n, via, operation: operationOf(url), url: scramble(url), method, requestAt: epoch(requestAt) });
    },
    reply({ body, ...call }) {
      const { summary, readAt } = read(body, 'reply', { n: call.n, operation: operationOf(call.url) });
      const reply = { n: call.n, via: call.via, operation: operationOf(call.url), status: call.status, type: call.type,
        requestAt: epoch(call.requestAt), headersAt: call.headersAt && epoch(call.headersAt), textAt: epoch(call.textAt), readAt: epoch(readAt), ...summary };
      if (releasedEarly.has(call.n)) log('reply', { ...reply, releasedAt: releasedEarly.get(call.n) });
      else replies.set(call.n, reply);
    },
    released({ n, releasedAt }) {
      const reply = replies.get(n);
      if (!reply) { releasedEarly.set(n, epoch(releasedAt)); return; }
      replies.delete(n);
      log('reply', { ...reply, releasedAt: epoch(releasedAt) });
    },
    unread: ({ n, via, url, status, type, error, at }) => log('unread', { n, via, operation: operationOf(url), status, type, error: String(error).slice(0, 120), unreadAt: epoch(at) }),
    fault: ({ at, text, file, stack }) => { if ((heard.faults = (heard.faults || 0) + 1) <= 60) log('fault', { faultAt: epoch(at), text, file, ours: stack }); },
  };
  window.addEventListener('custos-label-test', event => {
    const port = event.ports?.[0];
    if (!port) return;
    event.stopImmediatePropagation();
    heard.port = port; // keeps this side of the port alive
    port.addEventListener('tell', ({ detail }) => {
      const { kind, ...rest } = detail;
      try { heard[kind](rest); } catch (error) { log('own fault', { text: String(error?.stack || error).slice(0, 400) }); }
    });
  }, { once: true, capture: true });

  // === Data X puts into the page: inline scripts that run and remove themselves ===
  const pageScripts = new Set();
  let scriptTimer = null;
  function readPageScripts() {
    scriptTimer = null;
    for (const script of pageScripts) {
      if (script.isConnected && !script.nextSibling && document.readyState === 'loading') continue;
      pageScripts.delete(script);
      const text = script.textContent || '';
      if (text.length < 200 || (!text.includes('\\"data\\":') && !text.includes('"data":'))) continue;
      const { summary, readAt } = read(text, 'page');
      if (summary.payloads) log('embedded', { readAt: epoch(readAt), ...summary });
    }
    if (pageScripts.size) scriptTimer = setTimeout(readPageScripts, 16);
  }

  // === Pictures ===
  const postMediaPath = /^\/(?:media|tweet_video_thumb|ext_tw_video_thumb|amplify_video_thumb|card_img)\//;
  const pictures = new Map(); // address → what is known of its first showing
  function pictureAddress(element) {
    const value = element.nodeName === 'VIDEO' ? element.poster : element.src;
    if (!value?.startsWith('https://pbs.twimg.com/')) return null;
    return postMediaPath.test(new URL(value).pathname) ? metadata.normalizeMediaUrl(value) : null;
  }
  function postOf(element) {
    const link = element.closest('a[href*="/status/"], [data-href*="/status/"]');
    return (link?.getAttribute('href') || link?.getAttribute('data-href') || '').match(/\/status\/(\d+)/)?.[1] || null;
  }
  function note(element) {
    cover(element);
    const address = pictureAddress(element);
    if (!address) return;
    if (element.getAttribute('elementtiming') !== address) element.setAttribute('elementtiming', address);
    if (pictures.has(address)) return;
    pictures.set(address, { insertedAt: now(), page: pageKind(), type: new URL(address).pathname.split('/')[1],
      tag: element.nodeName.toLowerCase(), post: postOf(element), element: new WeakRef(element) });
  }
  function noteWithin(node) {
    if (node.nodeName === 'IMG' || node.nodeName === 'VIDEO') note(node);
    else if (node.firstElementChild) for (const element of node.querySelectorAll('img, video')) note(element);
  }

  // === Covers ===
  // cover.css blurs everything. A picture is shown once X's data on it is here
  // and names no warning, which is what Custos does with X's labels alone. X
  // misses some, and a search can be full of them: once it marks a third of the
  // posts in one reply, whatever comes after stays blurred until Home.
  const coverable = 'img[src*="pbs.twimg.com/"], img[src*=".pscp.tv/"], video, [style*="pbs.twimg.com/"]';
  const covers = new Map(); // address, or post → why it is covered, or null
  const shown = new Set(), guarded = new Set();
  let careful = false;
  function beCareful(on) {
    if (careful === on) return;
    careful = on;
    log('careful', { on, page: pageKind() });
  }
  function cover(element) {
    if (!element.matches(coverable)) return;
    const source = element.nodeName === 'VIDEO' ? element.poster || element.currentSrc
      : element.nodeName === 'IMG' ? element.src : element.getAttribute('style').match(/https:\/\/pbs\.twimg\.com\/[^"')\s]+/)?.[0];
    const address = metadata.normalizeMediaUrl(source);
    // Profile pictures, banners and the like: X has no warning for those alone.
    const plain = address?.startsWith('https://pbs.twimg.com/') && !postMediaPath.test(new URL(address).pathname);
    // A picture is not always inside a link to its post, but its post has one.
    const post = plain ? null : postOf(element) ||
      (element.closest('article')?.querySelector('a[href*="/status/"]')?.getAttribute('href') || location.pathname).match(/\/status\/(\d+)/)?.[1];
    const known = plain || address?.includes('.pscp.tv/') || dataByPicture.has(address) || dataByPost.has(post);
    const key = address ?? 'post ' + post;
    if (careful && !shown.has(key)) guarded.add(key);
    const why = labels.of(address, post) ? 'label' : !known ? 'no data' : guarded.has(key) ? 'careful' : null;
    covers.set(key, why);
    if (!why) shown.add(key);
    if (element.hasAttribute('data-custos-clear') !== !why) element.toggleAttribute('data-custos-clear', !why);
  }
  function refresh() {
    for (const element of document.querySelectorAll(coverable)) cover(element);
  }

  new MutationObserver(mutations => {
    look();
    for (const { type, target, addedNodes } of mutations) {
      if (type === 'attributes') { if (target.nodeName === 'IMG' || target.nodeName === 'VIDEO') note(target); continue; }
      for (const node of addedNodes) {
        if (node.nodeName === 'SCRIPT' && !node.src) pageScripts.add(node);
        else if (node.nodeType === Node.ELEMENT_NODE) noteWithin(node);
      }
    }
    if (pageScripts.size) scriptTimer ??= setTimeout(readPageScripts, 0);
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'poster'] });
  document.addEventListener('load', ({ target }) => {
    const picture = target.nodeName === 'IMG' && pictures.get(pictureAddress(target));
    if (picture) picture.loadedAt ??= now();
  }, true);
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      const picture = pictures.get(entry.identifier);
      if (picture && entry.renderTime) picture.drawnAt ??= entry.renderTime;
    }
  }).observe({ type: 'element', buffered: true });

  function reportPictures() {
    refresh();
    if (!hooked) return;
    for (const [address, picture] of pictures) {
      picture.post ??= picture.element.deref()?.isConnected ? postOf(picture.element.deref()) : null;
      const data = dataByPicture.get(address), label = labels.of(address, picture.post);
      const summary = {
        picture: scramble(address), post: scramble(picture.post), page: picture.page, type: picture.type, tag: picture.tag,
        insertedAt: epoch(picture.insertedAt), loadedAt: picture.loadedAt && epoch(picture.loadedAt), drawnAt: picture.drawnAt && epoch(picture.drawnAt),
        dataAt: data && epoch(data.at), dataFrom: data?.source, postKnown: dataByPost.has(picture.post), labelAt: label && epoch(label.at), label: label?.origin,
        cover: covers.get(address), shown: shown.has(address),
      };
      const state = JSON.stringify(summary);
      if (state === picture.reported) continue;
      picture.reported = state;
      log('picture', summary);
    }
  }
  setInterval(reportPictures, 1500);

  // === A mark on <html>, as Custos keeps its mode there ===
  // X's client began to clear it for signed-out visitors in December 2026.
  const mark = 'data-custos-label-test', html = document.documentElement;
  let cleared = 0;
  function keepMark() {
    html.setAttribute(mark, '');
    new MutationObserver(() => {
      if (html.hasAttribute(mark) || cleared >= 20) return;
      cleared += 1;
      html.setAttribute(mark, '');
      log('mark cleared', { times: cleared, after: Math.round(now()) });
    }).observe(html, { attributes: true, attributeFilter: [mark] });
  }
  const markState = () => ({ marked: html.hasAttribute(mark), sameRoot: html === document.documentElement });

  // === Where the visitor is ===
  const signedIn = () => !!document.querySelector('a[href="/notifications"], a[href="/i/bookmarks"], a[href="/compose/post"], [aria-label="Account menu"]');
  let path = null;
  function look() {
    if (location.pathname === path) return;
    path = location.pathname;
    if (path === '/home') beCareful(false);
    log('view', { page: pageKind() });
  }
  setInterval(look, 400);
  setTimeout(() => { if (!hooked) log('document', { hook: false }); }, 1000);
  window.addEventListener('load', () => setTimeout(() => log('loaded', { signedIn: signedIn(), hook: hooked, page: pageKind(), ...markState() }), 4000), { once: true });
  window.addEventListener('pagehide', () => { reportPictures(); log('left', markState()); flush(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') { reportPictures(); flush(); } });
})();
