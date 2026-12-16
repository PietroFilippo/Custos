const test = require('node:test');
const assert = require('node:assert/strict');
const { LruCache, isXMediaUrl, preferredMediaSources } = require('../x-media-utils.js');

test('media is told apart by the address it was last given, not by the one it still shows', () => {
  assert.deepEqual(preferredMediaSources({
    currentSrc: 'https://pbs.twimg.com/media/former.jpg',
    src: 'https://pbs.twimg.com/media/new.jpg',
    poster: '',
  }), ['https://pbs.twimg.com/media/new.jpg']);
  assert.deepEqual(preferredMediaSources({ currentSrc: 'https://video.twimg.com/a.mp4', src: '', poster: '' }), ['https://video.twimg.com/a.mp4']);
});

test('media is loaded from X’s own servers only, its broadcast server included', () => {
  for (const url of ['https://pbs.twimg.com/media/a.jpg', 'https://video.twimg.com/a.mp4', 'https://PBS.twimg.com/media/a.jpg',
    'https://prod-fastly-p.video.pscp.tv/Transcoding/v1/live_thumbnail/a/latest.jpg?token=1']) assert.equal(isXMediaUrl(url), true, url);
  for (const url of ['http://pbs.twimg.com/media/a.jpg', 'https://eviltwimg.com/a.jpg', 'https://pbs.twimg.com.evil.example/a.jpg',
    'https://evilpscp.tv/a.jpg', 'https://video.pscp.tv.evil.example/a.jpg', 'https://evil.example/?https://pbs.twimg.com/', 'data:image/png,a', '', null]) {
    assert.equal(isXMediaUrl(url), false, String(url));
  }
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
