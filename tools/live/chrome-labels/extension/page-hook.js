// Runs inside X's own page, before any of X's scripts. Chrome gives add-ons no
// way to read replies in the network layer, so this wraps the page's fetch and
// XMLHttpRequest. Each GraphQL reply goes to page-reader.js first, and X gets it
// once its labels are read. Whatever fails in here, X still gets its own reply.
(() => {
  const signedOutToo = false; // the self-test runs signed out (see build.mjs)
  // X's sign-in is never touched: nothing happens until X has signed someone
  // in (X's own client tells by the same cookie), nor on its sign-in pages.
  if (!signedOutToo && !/(?:^|;\s*)twid=/.test(document.cookie)) return;
  if (/^\/(?:i\/(?:jf|flow)|login|logout|signup|account)(?:\/|$)/.test(location.pathname)) return;

  const now = () => performance.now();
  // api.x.com/graphql/… (the client of late 2026) and x.com/i/api/graphql/… (before).
  const graphql = /^https:\/\/(?:[^/]+\.)?(?:x|twitter)\.com\/(?:i\/api\/)?graphql\//;
  const addressOf = input => new URL(typeof input === 'string' ? input : input?.url ?? String(input), location.href).href;

  // Both sides hold the same port object, handed over before any page script
  // can listen. An event sent on it is handled before the call returns.
  const port = new MessageChannel().port1;
  window.dispatchEvent(new MessageEvent('custos-label-test', { ports: [port] }));
  const tell = (kind, detail) => { port.dispatchEvent(new CustomEvent('tell', { detail: { kind, ...detail } })); };
  tell('hook', { at: now(), scriptsBefore: document.scripts.length, readyState: document.readyState });

  // X waits for a whole reply in any case. A reply that takes this long to come
  // in is given to X unread, so a stuck connection is never made worse.
  const longestHold = 10000;
  let calls = 0;
  const { clone, text } = Response.prototype;

  async function readFirst(response, call) {
    Object.assign(call, { headersAt: now(), status: response.status, type: response.headers.get('content-type') });
    let copy;
    try {
      copy = Reflect.apply(clone, response, []);
    } catch (error) {
      tell('unread', { ...call, at: now(), error: 'copy: ' + error });
      return response;
    }
    const reading = Reflect.apply(text, copy, []).then(
      body => tell('reply', { ...call, textAt: now(), body }),
      error => tell('unread', { ...call, at: now(), error: 'body: ' + error }),
    );
    let limit;
    await Promise.race([reading, new Promise(resolve => { limit = setTimeout(resolve, longestHold); })]);
    clearTimeout(limit);
    tell('released', { n: call.n, releasedAt: now() });
    return response;
  }

  window.fetch = new Proxy(window.fetch, {
    apply(target, self, args) {
      const requestAt = now();
      const sent = Reflect.apply(target, self, args);
      try {
        const url = addressOf(args[0]);
        if (!graphql.test(url)) return sent;
        const method = String(args[1]?.method ?? args[0]?.method ?? 'GET').toUpperCase();
        const call = { n: ++calls, via: 'fetch', url, method, requestAt };
        tell('call', call);
        sent.catch(error => tell('unread', { ...call, at: now(), error: 'request: ' + error }));
        return sent.then(response => readFirst(response, call));
      } catch {
        return sent;
      }
    },
  });

  // X used this for its logging only in December 2026. Listeners of a request
  // run in the order they were added, so this one is added as it is created.
  const asked = new WeakMap();
  function readRequest({ currentTarget: self }) {
    const call = asked.get(self);
    if (!call || self.readyState !== 4) return;
    asked.delete(self);
    Object.assign(call, { status: self.status, type: self.getResponseHeader('content-type') });
    const body = self.responseType === '' || self.responseType === 'text' ? self.responseText
      : self.responseType === 'json' ? JSON.stringify(self.response) : null;
    if (body) tell('reply', { ...call, textAt: now(), body });
    else tell('unread', { ...call, at: now(), error: self.status ? 'body: ' + self.responseType : 'request: failed' });
    tell('released', { n: call.n, releasedAt: now() });
  }
  XMLHttpRequest.prototype.open = new Proxy(XMLHttpRequest.prototype.open, {
    apply(target, self, args) {
      const opened = Reflect.apply(target, self, args);
      try {
        const url = addressOf(args[1]);
        asked.delete(self);
        if (graphql.test(url)) {
          const call = { n: ++calls, via: 'xhr', url, method: String(args[0]).toUpperCase(), requestAt: now() };
          asked.set(self, call);
          tell('call', call);
        }
      } catch { /* not a request this test can follow */ }
      return opened;
    },
  });
  window.XMLHttpRequest = new Proxy(XMLHttpRequest, {
    construct(target, args, newTarget) {
      const request = Reflect.construct(target, args, newTarget);
      request.addEventListener('readystatechange', readRequest);
      return request;
    },
  });

  // Faults X's page reports while the test runs.
  window.addEventListener('error', event => {
    if (event instanceof ErrorEvent) tell('fault', { at: now(), text: String(event.message).slice(0, 160), file: String(event.filename || '').split(/[/?]/).pop(), stack: String(event.error?.stack || '').includes('chrome-extension://') });
  });
  window.addEventListener('unhandledrejection', event => {
    tell('fault', { at: now(), text: 'promise: ' + String(event.reason).slice(0, 160), stack: String(event.reason?.stack || '').includes('chrome-extension://') });
  });
})();
