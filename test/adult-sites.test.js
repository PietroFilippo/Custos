const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');
const { createHash } = require('node:crypto');
const { match, fromBuffer } = require('../adult-sites.js');

test('adult matching respects host boundaries, scheme, case, terminal dots, and punycode', () => {
  const domains = new Set(['adult.example', 'xn--bcher-kva.example']);
  const table = fromBuffer(Buffer.from('adult.example\nxn--bcher-kva.example\n'));
  for (const store of [domains, table]) {
    for (const url of ['https://adult.example/', 'http://WWW.ADULT.EXAMPLE.:80/a', 'https://bücher.example',
      'view-source:https://adult.example/page', 'about:reader?url=' + encodeURIComponent('https://adult.example/article'),
      'moz-extension://5f0c-reader/readerview.html?url=' + encodeURIComponent('https://adult.example/article') + '&id=2&colorScheme=dark']) {
      assert.ok(match(url, store), url);
    }
    for (const url of ['https://notadult.example', 'https://adult.example.safe.org', 'https://safe.org/adult.example', 'https://adult.example@safe.org', 'file://adult.example/a', 'garbage']) assert.equal(match(url, store), null);
  }
});

test('bundled list matches pinned metadata and contains expected domains without broad social-platform blocks', () => {
  const directory = path.join(__dirname, '../data');
  const content = gunzipSync(fs.readFileSync(path.join(directory, 'adult-domains.txt.gz')));
  const metadata = JSON.parse(fs.readFileSync(path.join(directory, 'adult-list.json')));
  assert.equal(createHash('sha256').update(content).digest('hex'), metadata.sha256);
  const lines = content.toString().trim().split('\n');
  for (let i = 1; i < lines.length; i += 1) {
    assert.ok(lines[i - 1] < lines[i], 'bundled adult list must remain strictly sorted for binary search at index ' + i);
  }
  const table = fromBuffer(content);
  assert.equal(table.size, metadata.count);
  assert.ok(table.size > 10000);
  assert.equal(match('https://www.pornhub.com/', table), 'pornhub.com');
  assert.equal(match('https://xvideos.com/', table), 'xvideos.com');
  assert.equal(table.has(lines[0]), true, 'first sorted entry must match');
  assert.equal(table.has(lines[lines.length - 1]), true, 'last sorted entry must match');
  for (const host of metadata.excludedParents) assert.equal(match('https://' + host, table), null);
});

test('the imported list never contains a public suffix',()=>{
  const {parse}=require('tldts');
  const domains=gunzipSync(fs.readFileSync(path.join(__dirname,'../data/adult-domains.txt.gz'))).toString().trim().split('\n');
  assert.deepEqual(domains.filter(host=>!parse(host).domain),[]);
});
