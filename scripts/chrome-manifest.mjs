// The Chrome package has the same files as the Firefox one, plus those in
// chrome/ and a worker that loads the background scripts. Its manifest is made
// from Firefox's, so that a change there reaches both.
const firefoxOnly = ['menus', 'webRequestBlocking', 'webRequestFilterResponse'];
const chromeOnly = ['declarativeNetRequestWithHostAccess'];

export function chromeManifest({ browser_specific_settings, background, ...shared }) {
  return {
    ...shared,
    minimum_chrome_version: '153', // the first with alarms shorter than half a minute
    permissions: [...shared.permissions.filter(name => !firefoxOnly.includes(name)), ...chromeOnly],
    background: { service_worker: 'service-worker.js' },
  };
}

export function serviceWorker({ background }) {
  const files = background.scripts.flatMap(file => (file === 'background.js' ? ['platform.js', file] : [file]));
  return `importScripts(${files.map(file => `'${file}'`).join(', ')});\n`;
}
