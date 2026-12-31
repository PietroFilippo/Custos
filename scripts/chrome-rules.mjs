// Rules that Chrome applies by itself. In Firefox background.js decides about
// every request instead: adultSiteDomain() and safeSearchUrl() there.

// The whole list twice: a page is sent to the block page, a frame stays empty.
// The rule cannot tell the block page which site it was; the worker does.
export function adultRules(domains) {
  const odd = domains.find(domain => !/^[a-z0-9._-]+$/.test(domain));
  if (odd != null) throw new Error('Chrome would refuse the whole adult list because of ' + JSON.stringify(odd));
  return [
    { id: 1, priority: 1, condition: { requestDomains: domains, resourceTypes: ['main_frame'] }, action: { type: 'redirect', redirect: { extensionPath: '/blocked.html?reason=adult' } } },
    { id: 2, priority: 1, condition: { requestDomains: domains, resourceTypes: ['sub_frame'] }, action: { type: 'block' } },
  ];
}

// The setting is taken out before it is added: of ?safe=active&safe=off only the
// first would be put right otherwise. Searches that DuckDuckGo's HTML and Lite
// pages send as a form stay as they are, since a rule cannot read a form.
export const safeSearchRules = [
  { regexFilter: '^https?://((www|images|m|encrypted)\\.)?google\\.(com|[a-z]{2,3}|com?\\.[a-z]{2})(:\\d+)?/search/?(\\?|$)', key: 'safe', value: 'active' },
  { regexFilter: '^https?://((www|m|cn)\\.)?bing\\.com(:\\d+)?/(images/|videos/)?search/?(\\?|$)', key: 'adlt', value: 'strict' },
  { regexFilter: '^https?://((www|start|html|lite)\\.)?duckduckgo\\.com(:\\d+)?/(html/?|lite/?)?\\?(.*&)?q=', key: 'kp', value: '1' },
  { regexFilter: '^https?://search\\.brave\\.com(:\\d+)?/(search|images|videos|news)/?(\\?|$)', key: 'safesearch', value: 'strict' },
].map(({ regexFilter, key, value }, index) => ({
  id: index + 1, priority: 1,
  condition: { regexFilter, resourceTypes: ['main_frame'] },
  action: { type: 'redirect', redirect: { transform: { queryTransform: { removeParams: [key], addOrReplaceParams: [{ key, value }] } } } },
}));
