const test = require('node:test');
const assert = require('node:assert/strict');
const { LruCache, preferredMediaSources } = require('../x-media-utils.js');

test('media is told apart by the address it was last given, not by the one it still shows', () => {
  assert.deepEqual(preferredMediaSources({
    currentSrc: 'https://pbs.twimg.com/media/former.jpg',
    src: 'https://pbs.twimg.com/media/new.jpg',
    poster: '',
  }), ['https://pbs.twimg.com/media/new.jpg']);
  assert.deepEqual(preferredMediaSources({ currentSrc: 'https://video.twimg.com/a.mp4', src: '', poster: '' }), ['https://video.twimg.com/a.mp4']);
});

test('LRU cache refreshes reads and evicts the oldest item', () => {
  const cache = new LruCache(2);
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1);
  cache.set('c', 3);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('c'), 3);
  assert.equal(cache.size, 2);
});
