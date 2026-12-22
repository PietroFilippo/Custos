// Only in the Chrome package, loaded before background.js: what Chrome does
// another way than Firefox, so that background.js stays one file for both.
globalThis.CustosChrome = (() => {
  // Chrome 153 and later. Firefox waits at least half a minute.
  const shortestAlarmMin = 1 / 60;

  // === Timed blocks as rules of the browser ===
  // Chrome does not let an extension hold a request back in code. A block stands
  // as a rule instead, which also counts while this worker sleeps and from the
  // first page after a start of the browser.
  const siteRuleIds = { first: 1, last: 99999 };
  function siteRules(blocks, now) {
    return Object.entries(blocks)
      // One name that Chrome refuses would keep out all the others.
      .filter(([domain, { until }]) => until > now && /^[a-z0-9._-]+$/.test(domain))
      // Where two apply, the page tells of the one that lasts longer, and of a
      // timer rather than the adult list: the built-in rules have priority 1.
      .sort(([a, one], [b, other]) => one.until - other.until || a.length - b.length)
      .flatMap(([domain, { until }], index) => [
        {
          id: siteRuleIds.first + 2 * index, priority: index + 2,
          condition: { requestDomains: [domain], resourceTypes: ['main_frame'] },
          action: { type: 'redirect', redirect: { extensionPath: `/blocked.html?domain=${encodeURIComponent(domain)}&until=${until}` } },
        },
        {
          id: siteRuleIds.first + 2 * index + 1, priority: index + 2,
          condition: { requestDomains: [domain], resourceTypes: ['sub_frame'] },
          action: { type: 'block' },
        },
      ]);
  }

  let inPlace = null; // what this worker has put there; unknown after its start
  async function blockSites(blocks, now) {
    const rules = siteRules(blocks, now);
    const wanted = JSON.stringify(rules);
    try {
      if (wanted !== inPlace) {
        const old = (await browser.declarativeNetRequest.getDynamicRules())
          .map(({ id }) => id).filter(id => id >= siteRuleIds.first && id <= siteRuleIds.last);
        if (old.length || rules.length) await browser.declarativeNetRequest.updateDynamicRules({ removeRuleIds: old, addRules: rules });
        inPlace = wanted;
      }
      const ends = Object.values(blocks).map(({ until }) => until).filter(until => until > now);
      if (ends.length) await browser.alarms.create('siteRules', { delayInMinutes: Math.max(shortestAlarmMin, (Math.min(...ends) - now) / 60000) });
      else await browser.alarms.clear('siteRules');
    } catch (error) {
      // Blocked pages are still sent away as they open.
      inPlace = null;
      console.warn('[Custos] Could not set the rules for blocked sites', error);
    }
  }

  // === The adult list and SafeSearch: rules that come with the package ===
  // Chrome keeps which of them are on, but not over an update of Custos.
  let rulesetsOn = null; // as this worker has set them; unknown after its start
  async function switchRulesets({ enabled, safeSearch }) {
    const wanted = enabled ? ['adult', ...(safeSearch ? ['safesearch'] : [])] : [];
    if (rulesetsOn === wanted.join()) return;
    try {
      const on = await browser.declarativeNetRequest.getEnabledRulesets();
      const enableRulesetIds = wanted.filter(id => !on.includes(id));
      const disableRulesetIds = on.filter(id => !wanted.includes(id));
      if (enableRulesetIds.length || disableRulesetIds.length) await browser.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds, disableRulesetIds });
      rulesetsOn = wanted.join();
    } catch (error) {
      rulesetsOn = null;
      console.warn('[Custos] Could not switch the rules for adult sites and SafeSearch', error);
    }
  }

  const setRules = ({ blocks, adultSites }, now) => Promise.all([blockSites(blocks, now), switchRulesets(adultSites)]);

  // The rule for the adult list does not tell the block page which site it was.
  // Only in memory: the page asks as soon as it opens.
  const lastAddresses = new Map();
  function noteAddress({ tabId, frameId, url }) {
    if (frameId !== 0 || !/^https?:/.test(url)) return;
    lastAddresses.delete(tabId);
    lastAddresses.set(tabId, url);
    if (lastAddresses.size > 200) lastAddresses.delete(lastAddresses.keys().next().value);
  }

  // Runs in the page. Chrome calls the listeners of a window in the order they
  // came, so one added now would be too late to stop the question.
  function leaveUnasked() {
    const { preventDefault } = Event.prototype;
    Event.prototype.preventDefault = function () { if (this.type !== 'beforeunload') preventDefault.call(this); };
    Object.defineProperty(BeforeUnloadEvent.prototype, 'returnValue', { configurable: true, get: () => '', set() {} });
    const own = window.onbeforeunload;
    if (own) window.onbeforeunload = event => { own.call(window, event); };
  }

  return { shortestAlarmMin, setRules, noteAddress, lastAddress: tabId => lastAddresses.get(tabId), leaveUnasked };
})();
