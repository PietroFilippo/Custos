// Live-test bridge, page side. Only in the harness's temporary copy of the
// add-on. The harness evaluates code in X's page realm, which cannot reach
// extension APIs; this relays window messages to the background bridge.
(() => {
  const port = browser.runtime.connect({ name: 'custosLiveTest' });
  port.onMessage.addListener(({ id, reply }) => {
    window.postMessage({ custosLiveReply: id, payload: JSON.stringify(reply) }, '*');
  });
  window.addEventListener('message', event => {
    if (event.source !== window || typeof event.data?.custosLiveRequest !== 'string') return;
    let message;
    try { message = JSON.parse(event.data.payload); } catch { return; }
    if (message.action === 'content') {
      // Content-side state. Firefox content scripts of one add-on share a
      // scope, so the coordinator's top-level bindings are readable here.
      let reply;
      try {
        reply = {
          ok: true,
          pagePayloadsWanted: typeof pagePayloadsWanted === 'undefined' ? 'unreachable' : pagePayloadsWanted,
          pageScriptsQueued: typeof pageScripts === 'undefined' ? 'unreachable' : pageScripts.size,
          pageScriptBytes: typeof pageScriptBytes === 'undefined' ? 'unreachable' : pageScriptBytes,
          mode: typeof mode === 'undefined' ? 'unreachable' : mode,
          sensitiveUrls: typeof sensitiveUrls === 'undefined' ? 'unreachable' : sensitiveUrls.size,
          log: globalThis.__custosLiveContentLog || [],
        };
      } catch (error) { reply = { ok: false, error: String(error) }; }
      window.postMessage({ custosLiveReply: event.data.custosLiveRequest, payload: JSON.stringify(reply) }, '*');
      return;
    }
    port.postMessage({ ...message, id: event.data.custosLiveRequest });
  });
  document.documentElement.setAttribute('data-custos-live-bridge', 'ready');
})();
