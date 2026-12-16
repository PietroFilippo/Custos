(function initXMediaUtils(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.TabCloserXMediaUtils = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createXMediaUtils() {
  class LruCache {
    constructor(limit = 500) {
      this.limit = Math.max(1, limit);
      this.values = new Map();
    }
    get(key) {
      if (!this.values.has(key)) return undefined;
      const value = this.values.get(key);
      this.values.delete(key);
      this.values.set(key, value);
      return value;
    }
    set(key, value) {
      if (this.values.has(key)) this.values.delete(key);
      this.values.set(key, value);
      while (this.values.size > this.limit) this.values.delete(this.values.keys().next().value);
    }
    clear() {
      this.values.clear();
    }
    get size() {
      return this.values.size;
    }
  }
  // The address an element was last given. `currentSrc` goes on naming the
  // former picture until the new file has arrived.
  function addressOf(element) {
    return element?.src || element?.currentSrc || '';
  }
  function stableMediaSources(element) {
    const values = [];
    const primary = addressOf(element);
    if (primary) values.push(primary);
    if (element?.poster && !values.includes(element.poster)) values.push(element.poster);
    return values;
  }

  // X's own servers. The thumbnails of its live broadcasts and their replays
  // come from the one it took over with Periscope.
  function isXMediaUrl(value) {
    try {
      const { protocol, hostname } = new URL(value);
      return protocol === 'https:' && (hostname.endsWith('.twimg.com') || hostname.endsWith('.video.pscp.tv'));
    } catch {
      return false;
    }
  }

  return { LruCache, addressOf, isXMediaUrl, preferredMediaSources: stableMediaSources };
});
