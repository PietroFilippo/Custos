// Live-test bridge, page side. Only in the harness's test copies of the
// add-on, never packaged. Content scripts of one add-on share a scope in
// Firefox, so this can read Custos's content-side state directly.
//
// It answers the harness two ways:
// - automated runs ask through window messages from X's page realm, which
//   cannot reach extension APIs;
// - in attach mode (your everyday browser, no remote control) it watches the
//   page itself and sends a report to the background after each page load,
//   navigation and scroll.
(() => {
  const mediaPath = /^\/(media|tweet_video_thumb|ext_tw_video_thumb|amplify_video_thumb|card_img)\//;
  const custosUi = '.tabcloser-media-overlay, .tabcloser-lightbox, .tabcloser-controls';
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  // Post images and videos, found by their address rather than X's markup, so
  // a markup change shows up as media that Custos never picked up.
  function postMedia() {
    const found = [];
    for (const element of document.querySelectorAll('img[src], video')) {
      if (element.closest(custosUi)) continue;
      const isVideo = element.tagName === 'VIDEO';
      let url = null;
      try { url = new URL(element.src || element.currentSrc || element.poster || ''); } catch {
        if (!isVideo) continue;
      }
      if (!isVideo && !(url?.hostname === 'pbs.twimg.com' && mediaPath.test(url.pathname))) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 40) continue;
      let where = isVideo ? 'video' : url.pathname;
      if (isVideo && element.poster) try { where = new URL(element.poster).pathname; } catch {}
      found.push({ element, rect, isVideo, where, kind: isVideo ? 'video' : url.pathname.split('/')[1] });
    }
    return found;
  }

  const box = element => (rect => [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)])(element.getBoundingClientRect());
  const fillsScreen = element => (rect => rect.width >= innerWidth * 0.9 && rect.height >= innerHeight * 0.9)(element.getBoundingClientRect());
  const mediaPathOf = element => {
    try { return new URL(element.src || element.currentSrc || element.poster || '').pathname; } catch { return null; }
  };

  // An element's structure, size and visual effects, without its text.
  function describe(element) {
    const style = getComputedStyle(element);
    const custos = {};
    for (const name of element.getAttributeNames()) if (name.startsWith('data-tabcloser')) custos[name.slice(15)] = element.getAttribute(name);
    return {
      tag: element.tagName.toLowerCase(),
      role: element.getAttribute('role'),
      modal: element.getAttribute('aria-modal'),
      classes: String(element.getAttribute('class') || '').slice(0, 160) || null,
      box: box(element),
      position: style.position,
      filter: style.filter === 'none' ? null : style.filter,
      backdrop: style.backdropFilter && style.backdropFilter !== 'none' ? style.backdropFilter : null,
      hidden: style.visibility === 'hidden' || style.opacity === '0' || null,
      custos: Object.keys(custos).length ? custos : null,
    };
  }

  // X's own layers over the page (dialogs, the photo viewer, menus) and what
  // is painted at the middle of the screen, so a report shows what covered it.
  const dialogSelector = 'dialog[open], [role="dialog"], [aria-modal="true"]';
  function layers() {
    const dialogs = [...document.querySelectorAll(dialogSelector)].filter(dialog => !dialog.closest(custosUi + ', .tabcloser-control-panel'));
    return {
      dialogs: dialogs.slice(0, 5).map(dialog => {
        const ancestors = [];
        for (let node = dialog.parentElement; node && node !== document.body && ancestors.length < 6; node = node.parentElement) ancestors.push(describe(node));
        return {
          ...describe(dialog),
          ancestors,
          media: [...dialog.querySelectorAll('img[src], video')].slice(0, 12).map(element => {
            const root = element.closest('[data-tabcloser-media-state]');
            return { tag: element.tagName.toLowerCase(), path: mediaPathOf(element), box: box(element), hidden: getComputedStyle(element).visibility === 'hidden' || null,
              state: root ? root.dataset.tabcloserMediaState : null, root: root ? describe(root) : null };
          }),
        };
      }),
      center: document.elementsFromPoint(innerWidth / 2, innerHeight / 2).slice(0, 14).map(describe),
      // Media files X places outside any post, directly under the page (a
      // preload, say). They get no cell and stay hidden.
      topLevelMedia: [...document.querySelectorAll('html > img, html > video, body > img, body > video, main > img, main > video, head > img, head > video')]
        .slice(0, 10).map(element => ({ parent: element.parentElement.tagName.toLowerCase(), tag: element.tagName.toLowerCase(), path: mediaPathOf(element), box: box(element),
          attributes: element.getAttributeNames().filter(name => !/^(src|srcset|alt|style)$/.test(name)).slice(0, 12) })),
      // A Custos cover never fills the screen; if one does, the page is unusable.
      fullScreenCovers: [...document.querySelectorAll('[data-tabcloser-media-state="pending"], [data-tabcloser-media-state="protected"], .tabcloser-media-overlay')]
        .filter(fillsScreen).slice(0, 5).map(describe),
    };
  }

  // On screen and not clipped away by a scrolling box (a carousel shows only
  // its first photo, though the rest lie inside the window).
  function shownOnScreen(element, rect) {
    let { left, top, right, bottom } = rect;
    for (let node = element.parentElement; node && node !== document.documentElement; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display !== 'contents' && (style.overflowX !== 'visible' || style.overflowY !== 'visible')) {
        const clip = node.getBoundingClientRect();
        if (style.overflowX !== 'visible') { left = Math.max(left, clip.left); right = Math.min(right, clip.right); }
        if (style.overflowY !== 'visible') { top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom); }
        if (right <= left || bottom <= top) return false;
      }
      // X fixes its viewer to the viewport over a collapsed, scrolled page.
      // The player is clipped by the carousel inside that viewer only.
      if (style.position === 'fixed') break;
    }
    return bottom > 0 && top < innerHeight && right > 0 && left < innerWidth;
  }

  // Why Custos hid or showed a media item: its post, and the classifier's
  // scores when it ran. This is what explains an item that slipped through.
  function decisionSummary(root) {
    const coordinator = globalThis.TabCloserXCoordinator;
    const decision = coordinator?.decisionFor?.(root);
    return {
      reason: root.dataset.tabcloserMediaReason || null,
      labelOrigin: root.dataset.tabcloserMediaReason === 'metadata' ? coordinator?.labelOriginFor?.(root) || null : null,
      postId: typeof statusIdFor === 'function' ? statusIdFor(root) : null,
      isVideo: coordinator?.isVideoRoot?.(root) ?? null,
      decision: decision ? {
        source: decision.source, verdict: decision.verdict, score: decision.adultScore ?? null, cutoff: decision.threshold ?? null,
        thumbnail: decision.thumbnailScore ?? null, frames: decision.frames ?? null, problem: decision.fallback || decision.probeError || null,
      } : null,
    };
  }

  // What X rendered versus what Custos recognized.
  function pageSummary() {
    const media = postMedia().map(({ element, rect, kind, where }) => {
      const root = element.closest('[data-tabcloser-media-state]');
      // With X labels only, media X did not label gets no state at all, so ask
      // Custos's own statusIdFor directly on the element as well as its root.
      const postId = typeof statusIdFor === 'function' ? statusIdFor(root || element) : null;
      const rawUrl = element.tagName === 'VIDEO' ? element.poster : (element.currentSrc || element.src);
      const normUrl = rawUrl && typeof TabCloserXMetadata === 'object' ? TabCloserXMetadata.normalizeMediaUrl(rawUrl) : null;
      return {
        kind,
        path: where,
        inArticle: !!element.closest('article'),
        inView: shownOnScreen(element, rect),
        state: root ? root.dataset.tabcloserMediaState : null,
        rootTag: root ? root.tagName.toLowerCase() : null,
        postId,
        labeledPost: !!(postId && typeof sensitiveTweetIds !== 'undefined' && sensitiveTweetIds.has(postId)),
        labeledUrl: !!(normUrl && typeof sensitiveUrls !== 'undefined' && sensitiveUrls.has(normUrl)),
        ...(root ? decisionSummary(root) : {}),
      };
    });
    const testIds = {};
    for (const element of document.querySelectorAll('[data-testid]')) testIds[element.dataset.testid] = (testIds[element.dataset.testid] || 0) + 1;
    const states = {};
    for (const element of document.querySelectorAll('[data-tabcloser-media-state]')) {
      states[element.dataset.tabcloserMediaState] = (states[element.dataset.tabcloserMediaState] || 0) + 1;
    }
    return {
      href: location.href.split('?')[0],
      title: document.title,
      // Links only the signed-in navigation has.
      loggedIn: !!document.querySelector('a[href="/notifications"], a[href="/i/bookmarks"], a[href="/compose/post"], [aria-label="Account menu"]'),
      bridge: document.documentElement.getAttribute('data-custos-live-bridge'),
      articles: document.querySelectorAll('article').length,
      statusLinks: document.querySelectorAll('a[href*="/status/"]').length,
      testIdCount: Object.keys(testIds).length,
      testIds: Object.entries(testIds).sort((a, b) => b[1] - a[1]).slice(0, 40),
      media,
      custos: {
        roots: document.querySelectorAll('[data-tabcloser-media-state]').length,
        states,
        overlays: document.querySelectorAll('.tabcloser-media-overlay').length,
        hiddenNames: document.querySelectorAll('[data-tabcloser-hide]').length,
        aliases: document.querySelectorAll('.tabcloser-alias').length,
      },
      layers: layers(),
    };
  }

  // Status IDs of the posts on the page, for the cover check.
  function statusIds() {
    return [...new Set([...document.querySelectorAll('[data-href*="/status/"], a[href*="/status/"]')]
      .map(element => (element.getAttribute('data-href') || element.getAttribute('href') || '').match(/\/status\/(\d+)/)?.[1])
      .filter(Boolean))];
  }

  // After the posts are labeled sensitive: is every post image in view hidden?
  // What is painted over each image must be a Custos cover, or the image
  // itself must be invisible. Media under X's own overlays is skipped.
  function coverSummary() {
    const results = [];
    for (const { element, rect, where } of postMedia()) {
      if (rect.right < 1 || rect.left > innerWidth - 1 || rect.bottom < 1 || rect.top > innerHeight - 1) continue;
      const root = element.closest('[data-tabcloser-media-state]');
      // Custos blurs the media cell's children, so look up from the image too.
      let invisible = false;
      for (let node = element; node && node !== document.body && !invisible; node = node.parentElement) {
        const style = getComputedStyle(node);
        invisible = style.visibility === 'hidden' || style.opacity === '0' || /blur\((?!0)/.test(style.filter);
      }
      // Several points down the middle, since X's sign-in prompts can cover part of a post.
      let covered = false, own = false;
      for (const fraction of [0.5, 0.3, 0.15, 0.7]) {
        const x = Math.min(Math.max(rect.left + rect.width / 2, 1), innerWidth - 1);
        const y = rect.top + rect.height * fraction;
        if (y < 1 || y > innerHeight - 1) continue;
        const top = document.elementFromPoint(x, y);
        if (!top) continue;
        covered = !!top.closest('.tabcloser-media-overlay');
        own = covered || top === element || element.contains(top) || !!root?.contains(top) || !!top.closest('a, [data-href]')?.contains(element);
        if (own) break;
      }
      if (!own && !invisible) { results.push({ path: where, skipped: 'under the page’s own overlay' }); continue; }
      results.push({ path: where, state: root ? root.dataset.tabcloserMediaState : null, covered, invisible, hidden: covered || invisible });
    }
    return results;
  }

  function contentState() {
    return {
      pagePayloadsWanted: typeof pagePayloadsWanted === 'undefined' ? 'unreachable' : pagePayloadsWanted,
      pageScriptsQueued: typeof pageScripts === 'undefined' ? 'unreachable' : pageScripts.size,
      pageScriptBytes: typeof pageScriptBytes === 'undefined' ? 'unreachable' : pageScriptBytes,
      mode: typeof mode === 'undefined' ? 'unreachable' : mode,
      sensitiveUrls: typeof sensitiveUrls === 'undefined' ? 'unreachable' : sensitiveUrls.size,
      sensitiveTweetIds: typeof sensitiveTweetIds === 'undefined' ? 'unreachable' : sensitiveTweetIds.size,
    };
  }

  const local = {
    summary: () => ({ ok: true, page: pageSummary() }),
    statusIds: () => ({ ok: true, ids: statusIds() }),
    covers: () => ({ ok: true, covers: coverSummary() }),
    content: () => ({ ok: true, ...contentState() }),
  };

  // Firefox suspends an idle background page, which closes this port; the
  // next request opens a new one, which starts the background again.
  let port = null, nextId = 0;
  const pending = new Map();
  function connect() {
    port = browser.runtime.connect({ name: 'custosLiveTest' });
    port.onMessage.addListener(message => {
      if (message?.attach) { startAttach(message.attach); return; }
      const resolve = pending.get(message?.id);
      if (resolve) { pending.delete(message.id); resolve(message.reply); }
    });
    port.onDisconnect.addListener(() => {
      port = null;
      for (const resolve of pending.values()) resolve({ ok: false, error: 'disconnected' });
      pending.clear();
    });
  }
  const request = message => new Promise(resolve => {
    if (!port) connect();
    const id = 'c' + (++nextId);
    pending.set(id, resolve);
    setTimeout(() => { if (pending.delete(id)) resolve({ ok: false, error: 'no reply' }); }, 20000);
    try { port.postMessage({ ...message, id }); } catch {
      // Closed before onDisconnect ran.
      connect();
      port.postMessage({ ...message, id });
    }
  });
  // Once more if the background was asleep and the port closed on the way.
  const ask = async message => {
    const reply = await request(message);
    return reply?.error === 'disconnected' ? request(message) : reply;
  };
  connect();

  window.addEventListener('message', event => {
    if (event.source !== window || typeof event.data?.custosLiveRequest !== 'string') return;
    let message;
    try { message = JSON.parse(event.data.payload); } catch { return; }
    const id = event.data.custosLiveRequest;
    const answer = reply => window.postMessage({ custosLiveReply: id, payload: JSON.stringify(reply) }, '*');
    if (local[message.action]) {
      let reply;
      try { reply = local[message.action](); } catch (error) { reply = { ok: false, error: String(error?.stack || error) }; }
      answer(reply);
      return;
    }
    ask(message).then(answer);
  });

  // Attach mode: report each page once it has settled, again after scrolling
  // (at most every 15 seconds, six times a page), and only while the tab is
  // in view. The cover check labels every post on the page sensitive, which
  // blurs it until reload, so it runs only when asked for, once a page.
  let attached = false;
  function startAttach({ wait = 12, covers = false } = {}) {
    if (attached || window.top !== window) return;
    attached = true;
    let href = location.href, since = Date.now(), timer = null, reports = 0, lastReport = 0, covered = false, deferred = null, busy = false;
    let layerReports = 0;
    const seenLayers = new WeakSet();
    const schedule = (delay, reason) => { clearTimeout(timer); timer = setTimeout(() => send(reason), delay); };
    // X's data for a page can arrive just before its address changes.
    const pageStart = (reason, start = Date.now() - 1500) => {
      href = location.href; since = start; reports = 0; covered = false; deferred = null; layerReports = 0;
      schedule(wait * 1000, reason);
    };
    const loadedAt = Math.floor(performance.timeOrigin) || Date.now();
    async function send(reason) {
      if (document.visibilityState !== 'visible') { deferred = reason; return; }
      if (busy) { schedule(2000, reason); return; }
      busy = true;
      try {
        const page = pageSummary();
        let coverResult = null;
        if (covers && !covered) {
          covered = true;
          const labeled = await ask({ action: 'label', tweetIds: statusIds() });
          await sleep(2500);
          coverResult = { labeled, items: coverSummary() };
        }
        await ask({ action: 'attachReport', reason, since, loadedAt, page, content: contentState(), covers: coverResult });
        reports++;
        lastReport = Date.now();
      } finally {
        busy = false;
      }
    }
    // X navigates without reloading the page when signed in.
    setInterval(() => { if (location.href !== href) pageStart('navigation'); }, 500);
    // A dialog or viewer X opens gets a report of its own once it settles.
    setInterval(() => {
      if (layerReports >= 5) return;
      const fresh = [...document.querySelectorAll(dialogSelector)].filter(dialog => !seenLayers.has(dialog) && !dialog.closest(custosUi + ', .tabcloser-control-panel'));
      if (!fresh.length) return;
      for (const dialog of fresh) seenLayers.add(dialog);
      layerReports++;
      schedule(2500, 'dialog');
    }, 1000);
    addEventListener('scroll', () => {
      if (!reports || reports >= 6) return;
      schedule(Math.max(3000, 15000 - (Date.now() - lastReport)), 'scroll');
    }, { passive: true });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && deferred) { const reason = deferred; deferred = null; schedule(1500, reason); }
    });
    if (document.readyState === 'complete') pageStart('load', loadedAt);
    else addEventListener('load', () => pageStart('load', loadedAt), { once: true });
  }

  document.documentElement.setAttribute('data-custos-live-bridge', 'ready');
})();
