// Exact domain / subdomain matching. Never match keywords or URL paths.
(function(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.TabCloserAdultSites = api;
})(globalThis, function() {
  // Compact sorted ASCII domain table backed by a single flat Uint8Array.
  // Eliminates ~937k JS string allocations (~90-180 MB heap) and cuts MV3
  // event-page cold wakeup from ~450-510 ms down to ~45-70 ms while exposing
  // the same .has(host) / .size interface as Set.
  class SortedDomainTable {
    constructor(bytes, size) {
      this.bytes = bytes;
      this.size = size;
    }
    has(host) {
      if (typeof host !== 'string' || !host.length) return false;
      const bytes = this.bytes;
      const hostLen = host.length;
      let low = 0;
      let high = bytes.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        // Find the start of the line containing or following `mid`.
        let lineStart = mid;
        if (lineStart > low) {
          while (lineStart > low && bytes[lineStart - 1] !== 10) lineStart -= 1;
        }
        // If mid landed inside a line that started before `low`, advance to next line.
        let lineEnd = lineStart;
        while (lineEnd < high && bytes[lineEnd] !== 10) lineEnd += 1;
        let trimmedEnd = lineEnd;
        if (trimmedEnd > lineStart && bytes[trimmedEnd - 1] === 13) trimmedEnd -= 1;
        const lineLen = trimmedEnd - lineStart;
        if (lineLen === 0) {
          if (lineEnd < high) { low = lineEnd + 1; continue; }
          break;
        }
        const minLen = lineLen < hostLen ? lineLen : hostLen;
        let cmp = 0;
        for (let i = 0; i < minLen; i += 1) {
          const diff = bytes[lineStart + i] - host.charCodeAt(i);
          if (diff !== 0) { cmp = diff; break; }
        }
        if (cmp === 0) cmp = lineLen - hostLen;
        if (cmp === 0) return true;
        if (cmp < 0) low = lineEnd + 1;
        else high = lineStart;
      }
      return false;
    }
  }

  function fromBuffer(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    let count = 0;
    let lineStart = 0;
    for (let i = 0; i <= bytes.length; i += 1) {
      if (i === bytes.length || bytes[i] === 10) {
        let end = i;
        if (end > lineStart && bytes[end - 1] === 13) end -= 1;
        if (end > lineStart) count += 1;
        lineStart = i + 1;
      }
    }
    return new SortedDomainTable(bytes, count);
  }

  function unwrapUrl(url) {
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

  function match(url, domains) {
    let host;
    try {
      const parsed = new URL(unwrapUrl(url));
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    } catch { return null; }
    while (host.includes('.')) {
      if (domains.has(host)) return host;
      host = host.slice(host.indexOf('.') + 1);
    }
    return null;
  }
  let loading;
  function load() {
    if (!loading) loading = (async () => {
      const [response, metadataResponse] = await Promise.all([
        fetch(browser.runtime.getURL('data/adult-domains.txt.gz')),
        fetch(browser.runtime.getURL('data/adult-list.json')),
      ]);
      if (!response.ok || !metadataResponse.ok) throw new Error('Bundled adult-site list is unavailable. Reload the extension.');
      const [buffer, metadata] = await Promise.all([
        new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer(),
        metadataResponse.json(),
      ]);
      const domains = fromBuffer(buffer);
      if (domains.size !== metadata.count || domains.size < 10000) throw new Error('Bundled adult-site list is incomplete. Rebuild the extension.');
      return { domains, metadata };
    })().catch(error => { loading = null; throw error; });
    return loading;
  }
  return { match, load, fromBuffer, SortedDomainTable };
});
