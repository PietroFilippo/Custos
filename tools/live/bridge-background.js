// Live-test bridge, background side. The harness adds this file after
// background.js in a temporary copy of the add-on; it is never packaged.
// Background scripts share one global scope, so this can read Custos's own
// state and helpers directly.
(() => {
  const config = globalThis.CUSTOS_LIVE_TEST || {};
  const logs = [];
  const metadataDeliveries = [];
  const apiRequests = [];

  for (const level of ['debug', 'info', 'log', 'warn', 'error']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      logs.push({ level, time: Date.now(), text: args.map(arg => {
        if (typeof arg === 'string') return arg;
        try { return JSON.stringify(arg); } catch { return String(arg); }
      }).join(' ').slice(0, 2000) });
      if (logs.length > 1000) logs.splice(0, logs.length - 1000);
      original(...args);
    };
  }

  // What Custos delivered to pages, summarized (counts only).
  const originalSendMessage = browser.tabs.sendMessage.bind(browser.tabs);
  browser.tabs.sendMessage = (tabId, message, ...rest) => {
    if (message?.type === 'xSensitiveMediaMetadata') {
      const metadata = message.metadata || {};
      metadataDeliveries.push({
        time: Date.now(),
        tabId,
        urls: metadata.urls?.length || 0,
        tweetIds: metadata.tweetIds?.length || 0,
        accounts: metadata.accounts?.length || 0,
        flaggedAccounts: (metadata.accounts || []).filter(account => account.flagged || account.marker).length,
        videoSources: Object.keys(metadata.videoSourcesByTweetId || {}).length + Object.keys(metadata.videoSourcesByPoster || {}).length,
      });
      if (metadataDeliveries.length > 500) metadataDeliveries.shift();
    }
    return originalSendMessage(tabId, message, ...rest);
  };

  // Server-rendered batches the pages sent, with what became of them.
  const pagePayloadMessages = [];
  if (typeof handleXPagePayloads === 'function') {
    const originalHandle = handleXPagePayloads;
    handleXPagePayloads = async (msg, sender) => {
      const entry = { time: Date.now(), tabId: sender?.tab?.id ?? null, url: String(sender?.url || '').split('?')[0], scripts: msg?.scripts?.length || 0 };
      pagePayloadMessages.push(entry);
      if (pagePayloadMessages.length > 200) pagePayloadMessages.shift();
      try {
        const result = await originalHandle(msg, sender);
        Object.assign(entry, { ok: result?.ok, payloads: result?.payloads, tweets: result?.tweets, metadata: !!result?.metadata });
        return result;
      } catch (error) {
        entry.error = String(error?.stack || error);
        throw error;
      }
    };
  }

  // Every API-looking request the browser makes on X, so a report can show
  // endpoints Custos does not read.
  browser.webRequest.onBeforeRequest.addListener(details => {
    apiRequests.push({ time: Date.now(), url: details.url.split('?')[0], method: details.method, type: details.type, tabId: details.tabId,
      frameId: details.frameId, originUrl: String(details.originUrl || '').split('?')[0], documentUrl: String(details.documentUrl || '').split('?')[0] });
    if (apiRequests.length > 2000) apiRequests.shift();
  }, { urls: ['*://*.x.com/*', '*://x.com/*', '*://*.twitter.com/*', '*://twitter.com/*'], types: ['xmlhttprequest'] });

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

  const ready = applySettings(config.settings);

  async function handle(message, port) {
    await ready;
    if (message.action === 'settings') return { ok: true, xProtection: await applySettings(message.settings) };
    if (message.action === 'report') {
      const since = Number(message.since) || 0;
      return {
        ok: true,
        xProtection: state.xProtection,
        classifier: typeof xClassifierDiagnostics === 'object' ? xClassifierDiagnostics : null,
        metadataDeliveries: metadataDeliveries.filter(item => item.time >= since),
        // Per tab: payloads Custos read (GraphQL and server-rendered) and the posts it recognized in them.
        xData: typeof xDataHealth === 'object' ? Object.fromEntries(xDataHealth) : null,
        tabs: (await browser.tabs.query({})).map(tab => ({ id: tab.id, url: String(tab.url || '').split('?')[0], active: tab.active })),
        pagePayloadMessages: pagePayloadMessages.filter(item => item.time >= since),
        apiRequests: apiRequests.filter(item => item.time >= since),
        logs: logs.filter(item => item.time >= since),
      };
    }
    if (message.action === 'label') {
      // Pretend X labeled these posts sensitive, to see where covers land.
      const tweetIds = (Array.isArray(message.tweetIds) ? message.tweetIds : []).filter(id => /^\d{1,30}$/.test(id)).slice(0, 500);
      const metadata = { urls: [], tweetIds, accounts: [], videoSourcesByTweetId: {}, videoSourcesByPoster: {} };
      const tabId = port?.sender?.tab?.id;
      const tabs = Number.isInteger(tabId) ? [{ id: tabId }] : await browser.tabs.query({ url: xTabUrlPatterns });
      await Promise.all(tabs.map(tab => browser.tabs.sendMessage(tab.id, { type: 'xSensitiveMediaMetadata', metadata }).catch(() => {})));
      return { ok: true, tweetIds: tweetIds.length, tabs: tabs.length };
    }
    if (message.action === 'reset') {
      // Per-page numbers: forget what earlier pages delivered.
      if (typeof xDataHealth === 'object') xDataHealth.clear();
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
    port.onMessage.addListener(async message => {
      let reply;
      try { reply = await handle(message, port); } catch (error) { reply = { ok: false, error: String(error?.stack || error) }; }
      port.postMessage({ id: message.id, reply });
    });
  });
})();
