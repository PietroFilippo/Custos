const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const manifest = require('../manifest.json');

test('extension CSP permits the bundled classifier WebAssembly runtime', () => {
  const policy = manifest.content_security_policy?.extension_pages || '';
  assert.match(policy, /script-src[^;]*'self'/);
  assert.match(policy, /script-src[^;]*'wasm-unsafe-eval'/);
  assert.match(policy, /object-src 'self'/);
});

test('the Chrome package has the same version, pages and content scripts, and asks for nothing that only Firefox knows', async () => {
  const { chromeManifest, serviceWorker } = await import('../scripts/chrome-manifest.mjs');
  const before = structuredClone(manifest);
  const chrome = chromeManifest(manifest);
  assert.deepEqual(manifest, before, 'the Firefox manifest stays as it is');
  for (const key of ['version', 'content_scripts', 'content_security_policy', 'host_permissions', 'web_accessible_resources', 'options_ui']) {
    assert.deepEqual(chrome[key], manifest[key]);
  }
  assert.equal(chrome.browser_specific_settings, undefined);
  assert.deepEqual(chrome.background, { service_worker: 'service-worker.js' });
  assert.equal(chrome.minimum_chrome_version, '153');
  assert.ok(chrome.permissions.includes('declarativeNetRequestWithHostAccess'));
  assert.deepEqual(chrome.permissions.filter(name => /Blocking|FilterResponse|^menus$/.test(name)), []);

  assert.deepEqual(chrome.declarative_net_request.rule_resources.map(({ id, enabled }) => [id, enabled]), [['adult', false], ['safesearch', false]]);

  // Every icon is a PNG of the size it is listed under.
  for (const [size, file] of [...Object.entries(chrome.icons), ...Object.entries(chrome.action.default_icon)]) {
    const png = fs.readFileSync(path.join(__dirname, '..', file));
    assert.equal(png.toString('latin1', 1, 4), 'PNG');
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [Number(size), Number(size)], file);
  }

  // The worker loads the same scripts in the same order, with Chrome's own ways just before the last.
  const loaded = [];
  new Function('importScripts', serviceWorker(manifest))((...files) => loaded.push(...files));
  assert.deepEqual(loaded.filter(file => file !== 'platform.js'), manifest.background.scripts);
  assert.equal(loaded.indexOf('platform.js'), loaded.indexOf('background.js') - 1);
});
