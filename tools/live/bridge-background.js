// Live-test bridge, background side. The harness adds this file after
// background.js in its test copies of the add-on; it is never packaged.
// Background scripts share one global scope, so this can read Custos's own
// state and helpers directly.
//
// Both modes apply the run's settings (config.settings) to the test copy's
// own storage. Automated runs answer the harness's questions; attach mode
// (config.attach) runs in your everyday browser, under an ID of its own, and
// posts each page's report to the harness on this computer.
(() => {
  const config = globalThis.CUSTOS_LIVE_TEST || {};
  const attach = config.attach || null;
  const logs = [];
  const metadataDeliveries = [];
  const apiRequests = [];
  const dataEvents = [];
  const pagePayloadMessages = [];
  const postSignals = [];
  const userSignals = [];
  const schemaSamples = {};

  // Firefox suspends an idle background page and starts it again on the next
  // event, which would forget these records; session storage keeps them for
  // as long as the browser runs.
  const records = { logs, metadataDeliveries, apiRequests, dataEvents, pagePayloadMessages };
  const caps = { logs: 300, metadataDeliveries: 500, apiRequests: 1000, dataEvents: 3000, pagePayloadMessages: 200 };
  let saveTimer = null;
  function save() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      restored.then(() => browser.storage.session.set({ custosLiveRecords: records })).catch(() => {});
    }, 1000);
  }
  function record(name, item) {
    const list = records[name];
    list.push(item);
    if (list.length > caps[name]) list.splice(0, list.length - caps[name]);
    save();
    return item;
  }
  const restored = browser.storage.session.get('custosLiveRecords').then(({ custosLiveRecords: saved }) => {
    for (const [name, list] of Object.entries(records)) {
      if (Array.isArray(saved?.[name])) list.unshift(...saved[name].slice(-caps[name]));
      if (list.length > caps[name]) list.splice(0, list.length - caps[name]);
    }
  }).catch(() => {});

  for (const level of ['debug', 'info', 'log', 'warn', 'error']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      record('logs', { level, time: Date.now(), text: args.map(arg => {
        if (typeof arg === 'string') return arg;
        try { return JSON.stringify(arg); } catch { return String(arg); }
      }).join(' ').slice(0, 6000) });
      original(...args);
    };
  }

  // What Custos delivered to pages, summarized (counts only).
  const originalSendMessage = browser.tabs.sendMessage.bind(browser.tabs);
  browser.tabs.sendMessage = (tabId, message, ...rest) => {
    if (message?.type === 'xSensitiveMediaMetadata') {
      const metadata = message.metadata || {};
      record('metadataDeliveries', {
        time: Date.now(),
        tabId,
        urls: metadata.urls?.length || 0,
        tweetIds: metadata.tweetIds?.length || 0,
        accounts: metadata.accounts?.length || 0,
        flaggedAccounts: (metadata.accounts || []).filter(account => account.flagged || account.marker).length,
        videoSources: Object.keys(metadata.videoSourcesByTweetId || {}).length + Object.keys(metadata.videoSourcesByPoster || {}).length,
      });
    }
    return originalSendMessage(tabId, message, ...rest);
  };

  // Each batch of X data Custos read, with a time, so a report can count
  // what one page delivered.
  if (typeof recordXDataHealth === 'function') {
    const originalRecord = recordXDataHealth;
    recordXDataHealth = (key, source, payloads, tweets) => {
      record('dataEvents', { time: Date.now(), key, source, payloads, tweets });
      return originalRecord(key, source, payloads, tweets);
    };
  }

  // Every post in X's data, with what X said about its sensitivity and what
  // Custos made of it: the post ID and field values, never text or names.
  const signalKey = /sensitiv|adult|nudity|interstitial|withheld|visibility|warning|blur|age_?verif|restrict|limited_action|violence|gore|nsfw|mature|moderation|safety|policy/i;
  // Compact schema snapshot: key names + booleans/nulls/short enums only (no free text, handles, or URLs).
  function shapeOf(value, depth = 0, seen = new Set()) {
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') return 'number';
    if (typeof value === 'string') return /^(?:true|false|null|none|photo|video|animated_gif|Tweet\w*|User\w*|Api\w*|Available|Unavailable|[A-Z][a-zA-Z0-9_]{1,32}|[a-z]+_[a-z_]{1,32})$/.test(value) ? value : 'str(' + value.length + ')';
    if (typeof value !== 'object' || depth > 8 || seen.has(value)) return typeof value === 'object' ? '...' : typeof value;
    seen.add(value);
    if (Array.isArray(value)) return value.length ? [shapeOf(value[0], depth + 1, seen)] : [];
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (count++ >= 45) { out['…'] = Object.keys(value).length; break; }
      if (/^(?:full_text|text|description|name|screen_name|url|expanded_url|display_url|media_url|media_url_https|variants|indices|sizes|original_info|rgb|palette|ext_media_color|features|entities|hashtags|symbols|user_mentions|urls|ext_alt_text)$/i.test(k)) {
        out[k] = Array.isArray(v) ? 'arr(' + v.length + ')' : v == null ? null : typeof v;
      } else {
        out[k] = shapeOf(v, depth + 1, seen);
      }
    }
    return out;
  }
  function signalsOf(payload, found, usersFound, opName, labeledSet) {
    const seen = new Set();
    let budget = 25000;
    function scanObject(target, prefix, warnings, level, localSeen) {
      if (!target || typeof target !== 'object' || level > 10 || warnings.length >= 24 || --budget < 0 || localSeen.has(target)) return;
      localSeen.add(target);
      for (const [key, child] of Object.entries(target)) {
        if (signalKey.test(key) && child != null && child !== false && !(Array.isArray(child) && !child.length)) {
          warnings.push(prefix.replace(/\.\d+\./g, '[].') + key + '=' +
            (typeof child === 'object' ? 'object(' + Object.keys(child).slice(0, 6).join(',') + ')' : /^[\w.:-]{1,40}$/.test(String(child)) ? String(child) : 'text'));
        }
        // Not into other posts quoted or re-shared here, which are listed on their own.
        if (child && typeof child === 'object' && !/^(?:quoted_status_result|retweeted_status_result|tweet|card|note_tweet|edit_control|views)$/.test(key)) {
          scanObject(child, prefix + key + '.', warnings, level + 1, localSeen);
        }
      }
    }
    (function walk(node, depth, inheritedWarnings = null) {
      if (!node || typeof node !== 'object' || depth > 30 || seen.has(node) || --budget < 0) return;
      seen.add(node);
      if (node.__typename === 'User' && typeof node.rest_id === 'string') {
        const warnings = [];
        scanObject(node, '', warnings, 0, new Set());
        const flagged = typeof TabCloserXMetadata === 'object' ? TabCloserXMetadata.userIsFlagged(node) : null;
        usersFound.push({ id: node.rest_id, operation: opName, flagged, warnings });
        const userKey = 'user:' + (opName || 'embedded') + (flagged ? ':flagged' : '');
        if (!schemaSamples[userKey]) schemaSamples[userKey] = shapeOf(node);
      }
      const legacy = node.legacy && typeof node.legacy === 'object' ? node.legacy : null;
      const id = node.rest_id || legacy?.id_str;
      if (node.__typename !== 'User' && typeof id === 'string' && /^\d{5,30}$/.test(id) && (legacy || node.__typename === 'Tweet' || node.media_entities2)) {
        const warnings = inheritedWarnings ? [...inheritedWarnings] : [];
        scanObject(node, '', warnings, 0, new Set());
        const mediaList = Array.isArray(node.media_entities2) ? node.media_entities2 : (Array.isArray(legacy?.extended_entities?.media) ? legacy.extended_entities.media : []);
        const sourceStatusIds = mediaList.map(m => m?.source_status_id_str || m?.additional_media_info?.source_status_id_str || null).filter(Boolean);
        const author = node.core?.user_results?.result || node.author_results?.result || node.user_results?.result;
        const authorId = legacy?.user_id_str || node.user_id_str || author?.rest_id || author?.legacy?.id_str;
        found.push({ id, typename: typeof node.__typename === 'string' ? node.__typename : null,
          authorId: authorId || null,
          possiblySensitive: legacy?.possibly_sensitive ?? node.possibly_sensitive ?? null,
          sourceStatusIds, warnings });
        const isLabeled = labeledSet.has(id);
        const tweetKey = 'tweet:' + (opName || 'embedded') + ':' + (isLabeled ? 'labeled' : 'unlabeled');
        if (!schemaSamples[tweetKey] && mediaList.length) schemaSamples[tweetKey] = shapeOf(node);
      }
      let wrapperWarnings = null;
      if (node.tweet && typeof node.tweet === 'object' && (node.mediaVisibilityResults || node.tweetInterstitial || node.softInterventionPivot)) {
        wrapperWarnings = [];
        for (const key of ['mediaVisibilityResults', 'tweetInterstitial', 'softInterventionPivot']) {
          if (node[key] && typeof node[key] === 'object') scanObject(node[key], key + '.', wrapperWarnings, 0, new Set());
        }
      }
      for (const [key, child] of Object.entries(node)) {
        if (child && typeof child === 'object') walk(child, depth + 1, key === 'tweet' ? wrapperWarnings : null);
      }
    })(payload, 0, null);
  }
  if (typeof collectXPayloads === 'function') {
    const originalCollect = collectXPayloads;
    collectXPayloads = (healthKey, payloads, options = {}) => {
      const result = originalCollect(healthKey, payloads, options);
      const time = Date.now();
      // Later, and in memory only, so that X's responses never wait for it.
      setTimeout(() => {
        try {
          const labeled = new Set((result?.metadata?.tweetIds || []).map(String));
          const found = [];
          const usersFound = [];
          for (const payload of payloads) signalsOf(payload, found, usersFound, options.operation || null, labeled);
          for (const item of found) postSignals.push({ time, tab: healthKey, source: options.source || null, operation: options.operation || null, ...item, custosLabeled: labeled.has(item.id) });
          if (postSignals.length > 1500) postSignals.splice(0, postSignals.length - 1500);
          for (const u of usersFound) {
            if (u.flagged || u.warnings.length || u.operation === 'UserByScreenName') userSignals.push({ time, tab: healthKey, ...u });
          }
          if (userSignals.length > 1000) userSignals.splice(0, userSignals.length - 1000);
        } catch (error) { record('logs', { level: 'warn', time: Date.now(), text: 'postSignals: ' + error }); }
      }, 50);
      return result;
    };
  }

  // A viewer can open several navigations after the search. Keep both the
  // search and the first matching account warning since this document loaded.
  // Worker responses are broadcast. A server-rendered page with no tab ID
  // can't safely be attributed to any one of several open tabs.
  const inDocument = (item, tabId, loadedAt) => item.time >= loadedAt &&
    (item.tab === tabId || item.tab === 'worker');
  function signalsFor(ids, tabId, loadedAt) {
    const wanted = new Set(ids);
    const flags = new Map();
    for (const item of userSignals) {
      if (item.flagged && inDocument(item, tabId, loadedAt) && !flags.has(item.id)) {
        flags.set(item.id, { operation: item.operation, time: item.time });
      }
    }
    const out = {};
    for (let index = postSignals.length - 1; index >= 0; index -= 1) {
      const item = postSignals[index];
      if (!wanted.has(item.id) || !inDocument(item, tabId, loadedAt)) continue;
      const list = out[item.id] ||= [];
      if (list.length >= 4 && (item.operation !== 'SearchByRawQuery' || list.some(other => other.operation === item.operation))) continue;
      const { authorId, ...signal } = item;
      list.push({ ...signal, authorFlag: flags.get(authorId) || null });
    }
    return out;
  }
  function recentAuxSignals(since, tabId) {
    return {
      restIdPosts: postSignals.filter(item => inDocument(item, tabId, since) && (item.operation === 'TweetResultByRestId' || item.operation === 'TweetDetail' || item.operation === 'tweetMediaViewerQuery')).slice(-30)
        .map(({ authorId, ...signal }) => signal),
      users: userSignals.filter(item => inDocument(item, tabId, since)).slice(-30),
      schemas: schemaSamples,
    };
  }

  // Server-rendered batches the pages sent, with what became of them.
  if (typeof handleXPagePayloads === 'function') {
    const originalHandle = handleXPagePayloads;
    handleXPagePayloads = async (msg, sender) => {
      const entry = record('pagePayloadMessages', { time: Date.now(), tabId: sender?.tab?.id ?? null, url: String(sender?.url || '').split('?')[0], scripts: msg?.scripts?.length || 0 });
      try {
        const result = await originalHandle(msg, sender);
        Object.assign(entry, { ok: result?.ok, payloads: result?.payloads, tweets: result?.tweets, metadata: !!result?.metadata });
        return result;
      } catch (error) {
        entry.error = String(error?.stack || error);
        throw error;
      } finally {
        save();
      }
    };
  }

  // Every API-looking request the browser makes on X (address without the
  // query), plus passive HTTP status / network error, so a report shows both
  // endpoints Custos does not read and rate-limits / network failures.
  const apiFilter = { urls: ['*://*.x.com/*', '*://x.com/*', '*://*.twitter.com/*', '*://twitter.com/*'], types: ['xmlhttprequest'] };
  const apiById = new Map();
  browser.webRequest.onBeforeRequest.addListener(details => {
    const entry = record('apiRequests', { time: Date.now(), url: details.url.split('?')[0], method: details.method, type: details.type, tabId: details.tabId,
      frameId: details.frameId, originUrl: String(details.originUrl || '').split('?')[0], documentUrl: String(details.documentUrl || '').split('?')[0] });
    apiById.set(details.requestId, entry);
    if (apiById.size > 500) apiById.delete(apiById.keys().next().value);
  }, apiFilter);
  browser.webRequest.onCompleted.addListener(details => {
    const entry = apiById.get(details.requestId);
    if (entry) { entry.status = details.statusCode; apiById.delete(details.requestId); save(); }
  }, apiFilter);
  browser.webRequest.onErrorOccurred.addListener(details => {
    const entry = apiById.get(details.requestId);
    if (entry) { entry.error = details.error; apiById.delete(details.requestId); save(); }
  }, apiFilter);

  async function applySettings(settings = {}) {
    if (bootPromise) await bootPromise;
    const x = state.xProtection;
    if (settings.x) {
      const s = settings.x;
      if (typeof s.labeled === 'boolean') x.labeled.enabled = s.labeled;
      if (typeof s.model === 'boolean') x.model.enabled = s.model;
      if (x.model.enabled) x.labeled.enabled = true;
      if (s.sensitivity) x.model.sensitivity = s.sensitivity;
      for (const key of ['replaceText', 'blockLike', 'sacredArt', 'groupMedia', 'revealDailySec', 'revealPerPostSec', 'safeMarksPerDay']) {
        if (s[key] !== undefined) x[key] = s[key];
      }
    }
    if (settings.profile) x.profile = normalizeXProfile({ ...x.profile, ...settings.profile });
    if (x.model.enabled) TabCloserClassifier.warmUp();
    await persist();
    await notifyXProtection();
    await notifyXControls();
    return x;
  }

  // A copy without settings starts as a new installation does.
  const ready = config.settings ? applySettings(config.settings) : Promise.resolve();

  // Whether the installed Custos also runs, which would mix up the results.
  const installed = () => attach?.installedId && browser.management
    ? browser.management.get(attach.installedId).then(addon => ({ enabled: addon.enabled, version: addon.version }), () => null)
    : Promise.resolve(null);

  async function label(message, port) {
    // Pretend X labeled these posts sensitive, to see where covers land.
    const tweetIds = (Array.isArray(message.tweetIds) ? message.tweetIds : []).filter(id => /^\d{1,30}$/.test(id)).slice(0, 500);
    // And, if asked, that X flagged these accounts, for profile protection.
    const accounts = (Array.isArray(message.handles) ? message.handles : []).filter(handle => /^[A-Za-z0-9_]{1,15}$/.test(handle))
      .slice(0, 50).map(handle => ({ handle, flagged: true }));
    const metadata = { urls: [], tweetIds, accounts, videoSourcesByTweetId: {}, videoSourcesByPoster: {} };
    const tabId = port?.sender?.tab?.id;
    const tabs = Number.isInteger(tabId) ? [{ id: tabId }] : await browser.tabs.query({ url: xTabUrlPatterns });
    await Promise.all(tabs.map(tab => browser.tabs.sendMessage(tab.id, { type: 'xSensitiveMediaMetadata', metadata }).catch(() => {})));
    return { ok: true, tweetIds: tweetIds.length, tabs: tabs.length };
  }

  const isXUrl = url => /^https:\/\/(?:[^/]*\.)?(?:x|twitter)\.com\//.test(url || '');
  function dataFor(tabId, since) {
    const sum = { graphql: 0, embedded: 0, payloads: 0, tweets: 0 };
    for (const event of dataEvents) {
      if (event.time < since || event.key !== tabId) continue;
      sum[event.source] = (sum[event.source] || 0) + 1;
      sum.payloads += event.payloads;
      sum.tweets += event.tweets;
    }
    return sum;
  }

  async function attachReport(message, port) {
    const tab = port.sender?.tab;
    if (!tab) return { ok: false, error: 'no tab' };
    const since = Number(message.since) || 0;
    const loadedAt = Math.min(Number(message.loadedAt) || since, since);
    const background = {
      ok: true,
      xProtection: state.xProtection,
      classifier: typeof xClassifierDiagnostics === 'object'
        ? { ...xClassifierDiagnostics, backend: typeof TabCloserClassifier === 'object' ? TabCloserClassifier.backend?.() || 'unknown' : 'unknown' }
        : null,
      metadataDeliveries: metadataDeliveries.filter(item => item.time >= since && item.tabId === tab.id),
      // This navigation, and everything since the tab loaded: X can show a
      // page it has seen before from its cache, without sending data again.
      xData: { [tab.id]: dataFor(tab.id, since) },
      xDataSinceLoad: { [tab.id]: dataFor(tab.id, loadedAt) },
      tabs: [{ id: tab.id, url: String(tab.url || '').split('?')[0], active: tab.active }],
      pagePayloadMessages: pagePayloadMessages.filter(item => item.time >= since && item.tabId === tab.id),
      apiRequests: apiRequests.filter(item => item.time >= since && item.method !== 'OPTIONS' &&
        (item.tabId === tab.id || (item.tabId < 0 && isXUrl(item.documentUrl || item.originUrl)))),
      logs: logs.filter(item => item.time >= since),
      posts: signalsFor((message.page?.media || []).map(item => item.postId).filter(Boolean), tab.id, loadedAt),
      aux: recentAuxSignals(since, tab.id),
    };
    let screenshot = null, screenshotError = null;
    try {
      const [current] = await browser.tabs.query({ active: true, windowId: tab.windowId });
      if (current?.id === tab.id) screenshot = await browser.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 75 });
      else screenshotError = 'tab not in front';
    } catch (error) { screenshotError = String(error?.message || error); }
    const body = {
      build: attach.build,
      version: browser.runtime.getManifest().version,
      installed: await installed(),
      reason: message.reason,
      url: String(tab.url || '').split('?')[0],
      page: message.page,
      content: message.content,
      covers: message.covers,
      background,
      screenshot,
      screenshotError,
    };
    return post('/report', body);
  }

  async function post(path, body) {
    try {
      const response = await fetch(attach.url + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-custos-token': attach.token },
        body: JSON.stringify(body),
      });
      return { ok: response.ok, status: response.status };
    } catch (error) {
      // The harness is not running; nothing to do.
      return { ok: false, error: String(error?.message || error) };
    }
  }

  async function handle(message, port) {
    await ready;
    await restored;
    if (message.action === 'label') return label(message, port);
    if (attach) {
      if (message.action === 'attachReport') return attachReport(message, port);
      return { ok: false, error: 'not available in attach mode' };
    }
    if (message.action === 'settings') return { ok: true, xProtection: await applySettings(message.settings) };
    if (message.action === 'report') {
      const since = Number(message.since) || 0;
      return {
        ok: true,
        xProtection: state.xProtection,
        classifier: typeof xClassifierDiagnostics === 'object'
        ? { ...xClassifierDiagnostics, backend: typeof TabCloserClassifier === 'object' ? TabCloserClassifier.backend?.() || 'unknown' : 'unknown' }
        : null,
        metadataDeliveries: metadataDeliveries.filter(item => item.time >= since),
        // Per tab: payloads Custos read (GraphQL and server-rendered) and the posts it recognized in them.
        xData: typeof xDataHealth === 'object' ? Object.fromEntries(xDataHealth) : null,
        tabs: (await browser.tabs.query({})).map(tab => ({ id: tab.id, url: String(tab.url || '').split('?')[0], active: tab.active })),
        pagePayloadMessages: pagePayloadMessages.filter(item => item.time >= since),
        apiRequests: apiRequests.filter(item => item.time >= since),
        logs: logs.filter(item => item.time >= since),
        posts: signalsFor(Array.isArray(message.postIds) ? message.postIds.map(String) : [], port.sender?.tab?.id, since),
        aux: recentAuxSignals(since, port.sender?.tab?.id),
      };
    }
    if (message.action === 'reset') {
      // Per-page numbers: forget what earlier pages delivered.
      if (typeof xDataHealth === 'object') xDataHealth.clear();
      dataEvents.length = 0;
      save();
      return { ok: true };
    }
    if (message.action === 'probe') {
      const windows = await browser.windows.getAll({ populate: true }).catch(error => String(error));
      return {
        ok: true,
        browser: await browser.runtime.getBrowserInfo().catch(() => null),
        windows: Array.isArray(windows) ? windows.map(win => ({ id: win.id, type: win.type, incognito: win.incognito, tabs: (win.tabs || []).map(tab => ({ id: tab.id, url: String(tab.url || '').split('?')[0], status: tab.status })) })) : windows,
        tabs: await browser.tabs.query({}).then(tabs => tabs.length).catch(error => String(error)),
        currentWindow: await browser.windows.getLastFocused().then(win => win.id).catch(error => String(error)),
      };
    }
    return { ok: false, error: 'unknown action' };
  }

  // A port of its own, so Custos's runtime.onMessage handler never answers first.
  browser.runtime.onConnect.addListener(port => {
    if (port.name !== 'custosLiveTest') return;
    if (attach) port.postMessage({ attach: { wait: attach.wait, covers: attach.covers } });
    port.onMessage.addListener(async message => {
      let reply;
      try { reply = await handle(message, port); } catch (error) { reply = { ok: false, error: String(error?.stack || error) }; }
      port.postMessage({ id: message.id, reply });
    });
  });

  // Once per browser session, not on every wake-up.
  if (attach) {
    ready.then(() => browser.storage.session.get('custosLiveHello')).then(async ({ custosLiveHello }) => {
      if (custosLiveHello === attach.build) return;
      const result = await post('/hello', { build: attach.build, version: browser.runtime.getManifest().version, installed: await installed(),
        browser: navigator.userAgent.match(/(?:Firefox|Zen)\/[\d.]+/g)?.join(' ') || null });
      if (result.ok) await browser.storage.session.set({ custosLiveHello: attach.build });
    }).catch(() => {});
  }
})();
