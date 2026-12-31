// A stand-in for signed-in X, answered inside the test browser, so nothing
// leaves this PC. Its replies have the shape X's had in December 2026 (field
// names only; every name, number and text is made up).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { root } from './build.mjs';

const picture = readFileSync(path.join(root, 'icons', 'icon-128.png'));
const image = name => 'https://pbs.twimg.com/media/' + name + '.jpg';
export const user = (id, extra = {}) => ({ __typename: 'User', id: 'u' + id, rest_id: String(id), core: { name: 'Account ' + id, screen_name: 'account' + id }, avatar: { image_url: 'https://pbs.twimg.com/profile_images/' + id + '/a.jpg' }, privacy: { protected: false }, ...extra });
// Posts: [number, account, options]
export function post(id, account, { sensitive = false, media = {}, video = false, source = null, wrapper = null } = {}) {
  const entity = { __typename: 'ApiMediaEntity', id_str: '7' + id, media_url_https: video ? `https://pbs.twimg.com/amplify_video_thumb/${id}/img/v${id}.jpg` : image('P' + id), type: video ? 'video' : 'photo',
    ...(video ? { video_info: { duration_millis: 9000, variants: [{ bitrate: 256000, content_type: 'video/mp4', url: `https://video.twimg.com/amplify_video/${id}/vid/a.mp4` }] } } : {}),
    ...(source ? { source_status_id_str: String(source.post), source_user_results: { result: user(source.account) } } : {}), ...media };
  const tweet = { __typename: 'Tweet', __isTweetResult: 'Tweet', rest_id: String(id), core: { user_results: { result: user(account) } }, details: { full_text: 'text ' + 'x'.repeat(4000) },
    legacy: { conversation_id_str: String(id), entities: { urls: [] }, lang: 'en', possibly_sensitive: sensitive }, media_entities2: [entity] };
  return wrapper ? { __typename: 'TweetWithVisibilityResults', tweet, ...wrapper } : tweet;
}
const timeline = posts => ({ data: { timeline: { instructions: [{ type: 'TimelineAddEntries', entries: posts.map(result => ({ entryId: 'e' + (result.rest_id ?? result.tweet.rest_id), content: { itemContent: { tweet_results: { result } } } })) }] } } });

export const account = { plain: 11, flagged: 12, flaggedLater: 13, interstitial: 14, original: 15, resharer: 16, often: 17, overlooked: 18 };
const many = (from, count, options = () => ({})) => Array.from({ length: count }, (_, i) => post(from + i, account.plain, options(i)));
const replies = {
  HomeTimeline: cursor => timeline(many(100000 + Number(cursor || 0) * 100, 20, i => ({ sensitive: i % 10 === 3, video: i % 10 === 5 }))),
  SearchByRawQuery: query => timeline(query === 'full of marked posts' ? [ // X marks four of six; it overlooked the others
    ...[1, 2, 3, 4].map(i => post(600000 + i, account.often, { sensitive: true })), post(600005, account.often), post(600006, account.overlooked),
  ] : [
    post(200001, account.plain, { sensitive: true }),
    post(200002, account.plain, { media: { sensitive_media_warning: { adult_content: true } } }),
    post(200003, account.plain, { media: { ext_sensitive_media_warning: { other: true } }, video: true }),
    post(200004, account.plain, { wrapper: { mediaVisibilityResults: { blurred_image_interstitial: { interstitial_action: 'AgeVerificationPrompt' } } } }),
    post(200005, account.flaggedLater), // its account's warning comes later, with the profile
    post(200006, account.interstitial), // the same, as a profile warning
    post(200007, account.resharer, { video: true, source: { post: 200050, account: account.original } }), // the original is labelled later
    post(200008, account.plain),
    post(200009, account.plain, { media: { new_adult_warning: 'brand_new' } }), // a form Custos does not know
    ...many(200010, 6),
  ]),
  UserByScreenName: name => ({ data: { user: { result: user(account[name], name === 'plain' ? { possibly_sensitive: false } : name === 'interstitial' ? { profile_metadata: { profile_interstitial_type: 'sensitive_media' } } : { possibly_sensitive: true }) } } }),
  UserMedia: name => timeline(name === 'flagged' ? [post(300001, account.flagged), post(300002, account.flagged, { video: true })] : [post(200050, account.original, { sensitive: true })]),
  TweetDetail: id => timeline(id === '600006' ? [post(600006, account.overlooked), post(600007, account.overlooked)]
    : [post(400001, account.plain), post(400002, account.plain, { sensitive: true }), post(400003, account.plain)]),
};

const client = `
const ask = (operation, variable = '', options = {}) => fetch('https://api.x.com/graphql/aB1/' + operation + '?variables=' + encodeURIComponent(variable), { credentials: 'include', ...options });
const pause = ms => new Promise(done => setTimeout(done, ms));
const viaXhr = (operation, variable) => new Promise((done, fail) => { const x = new XMLHttpRequest(); x.onreadystatechange = () => { if (x.readyState === 4) x.status ? done(JSON.parse(x.responseText)) : fail(new Error('network')); }; x.open('GET', 'https://api.x.com/graphql/aB1/' + operation + '?variables=' + variable); x.send(); });
function show(data, where = 'main') {
  const box = document.createElement('section');
  for (const entry of data.data.timeline.instructions[0].entries) {
    const result = entry.content.itemContent.tweet_results.result, tweet = result.tweet || result, media = tweet.media_entities2[0];
    const article = document.createElement('article');
    const address = media.media_url_https;
    article.innerHTML = '<a href="/account"><img width="20" height="20" src="' + tweet.core.user_results.result.avatar.image_url + '"></a><a href="/account/status/' + tweet.rest_id + '/photo/1">' + (media.type === 'video' ? '<video width="90" height="90" poster="' + address + '"></video>' : '<img width="90" height="90" src="' + address.replace('.jpg', '?format=jpg&name=small') + '">') + '</a>';
    article.style.cssText = 'display:inline-block;margin:3px';
    box.append(article);
  }
  document.querySelector(where).prepend(box);
}
const go = path => history.pushState({}, '', path);
// What can be seen: each picture and video, now and in any frame so far.
const nameOf = element => { const path = new URL(element.poster || element.src).pathname.split('/'); return path[1] === 'profile_images' ? 'profile' + path[2] : path.at(-1).replace('.jpg', ''); };
const isVisible = element => getComputedStyle(element).filter === 'none', all = () => [...document.querySelectorAll('img, video')], seenOnce = new Set();
(function look() { for (const element of all()) if (isVisible(element)) seenOnce.add(nameOf(element)); requestAnimationFrame(look); })();
const names = elements => [...new Set(elements.map(nameOf))].sort();
window.covers = () => { const covered = names(all().filter(element => !isVisible(element))); return { visible: names(all().filter(isVisible)), covered, seenBefore: covered.filter(name => seenOnce.has(name)) }; };
window.play = (async () => {
  await pause(300);
  const html = document.documentElement; // X's client clears what others wrote there
  while (html.attributes.length) html.removeAttributeNode(html.attributes[0]);
  html.lang = 'en';
  show(await (await ask('HomeTimeline', '1')).json());
  show(await (await ask('HomeTimeline', '2', { method: 'POST', body: '{}' })).json());
  await pause(700);
  go('/account12'); show(await (await ask('UserByScreenName', 'flagged')).json().then(() => ask('UserMedia', 'flagged')).then(r => r.json())); // the warning first, then the posts
  await pause(500);
  go('/home'); await pause(500);
  go('/search'); show(await (await ask('SearchByRawQuery', 'a')).json());
  await pause(900);
  go('/account13'); await (await ask('UserByScreenName', 'flaggedLater')).json(); // the posts first, then the warning
  await viaXhr('UserByScreenName', 'interstitial');
  go('/account15/media'); show(await (await ask('UserMedia', 'original')).json());
  go('/account/status/400001'); show(await viaXhr('TweetDetail', '400001'));
  // X's photo viewer, on a marked picture and on another
  const viewer = document.createElement('div'); viewer.setAttribute('role', 'dialog'); viewer.innerHTML = [2, 3].map(i => '<img width="90" height="90" src="https://pbs.twimg.com/media/P40000' + i + '?format=jpg&name=large">').join(''); document.body.append(viewer);
  await pause(500);
  window.viewed = [...viewer.children].map(element => parseFloat(getComputedStyle(element).filter.slice(5)) || 0); viewer.remove();
  // Things that go wrong, as they do on any day
  const stopped = new AbortController(); const aborted = ask('TweetDetail', 'slow', { signal: stopped.signal }).then(r => r.json()).catch(e => e.name); await pause(120); stopped.abort(); window.aborted = await aborted;
  window.limited = (await ask('UserByScreenName', 'limited')).status;
  window.broken = await ask('UserByScreenName', 'broken').catch(e => e.name);
  // Ways past the script in the page, which the independent count has to notice
  const worker = new Worker('/worker.js'); await new Promise(done => { worker.onmessage = done; worker.postMessage(1); });
  const frame = document.createElement('iframe'); frame.hidden = true; document.head.append(frame); await (await frame.contentWindow.fetch('https://api.x.com/graphql/aB1/FromFrame')).text();
  await pause(600);
  // A picture whose post never came in any reply
  const lost = document.createElement('article'); lost.innerHTML = '<a href="/account/status/999/photo/1"><img width="90" height="90" src="https://pbs.twimg.com/media/LOST?format=jpg"></a>'; document.querySelector('main').prepend(lost);
  await pause(300);
  go('/search'); show(await (await ask('SearchByRawQuery', 'full of marked posts')).json());
  await pause(500);
  go('/account/status/600006'); show(await (await ask('TweetDetail', '600006')).json());
  await pause(500);
  go('/home'); await pause(100); show(await (await ask('HomeTimeline', '3')).json());
  await pause(2500);
  document.title = 'played';
})().catch(error => { document.title = 'stopped: ' + error.stack; });
`;

const inPage = JSON.stringify(JSON.stringify(timeline([post(500001, account.plain, { sensitive: true }), post(500002, account.plain)])));
const page = `<!doctype html><html><head><title>stand-in</title></head><body><main>
<article><a href="/account/status/500001/photo/1"><img width="90" height="90" src="https://pbs.twimg.com/media/P500001?format=jpg&name=small"></a></article>
<article><a href="/account/status/500002/photo/1"><img width="90" height="90" src="https://pbs.twimg.com/media/P500002?format=jpg&name=small"></a></article></main>
<script nonce="abc">window.late = [{ value: ${inPage} }]; document.currentScript.remove();</script><script nonce="abc">${client}</script></body></html>`;

// Pages the test has to leave alone: X for visitors, and X's sign-in.
const alone = operation => `<!doctype html><html><head><title>${operation}</title></head><body><script nonce="abc">
fetch('https://api.x.com/graphql/aB1/${operation}', { credentials: 'include' }).then(reply => reply.text()).then(() => { document.title = document.documentElement.getAttributeNames().length ? 'marked' : 'left alone'; });</script></body></html>`;

const policy = "default-src 'self'; connect-src 'self' https://api.x.com; img-src https://pbs.twimg.com; media-src https://video.twimg.com; script-src 'nonce-abc' 'self'; style-src 'unsafe-inline'; worker-src 'self'; frame-src 'self'";
export async function answer(request) {
  const url = new URL(request.url);
  if (url.host === 'x.com' && url.pathname === '/worker.js') return [200, { 'content-type': 'text/javascript' }, "onmessage = async () => { await (await fetch('https://api.x.com/graphql/aB1/FromWorker')).text(); postMessage(1); };"];
  if (url.host === 'x.com') {
    const html = url.pathname === '/i/jf/onboarding/web' ? alone('SignIn') : url.pathname === '/visitor' ? alone('Visitor') : page;
    return [200, { 'content-type': 'text/html', 'content-security-policy': policy }, html];
  }
  if (url.host === 'pbs.twimg.com') return [200, { 'content-type': 'image/png' }, picture];
  if (url.host !== 'api.x.com') return [404, {}, ''];
  const open = { 'access-control-allow-origin': 'https://x.com', 'access-control-allow-credentials': 'true', 'access-control-allow-headers': 'content-type' };
  const operation = url.pathname.split('/').pop(), variable = url.searchParams.get('variables');
  if (variable === 'broken') return null;
  if (variable === 'limited') return [429, { 'content-type': 'application/json', ...open }, '{"errors":[{"message":"Rate limit exceeded"}]}'];
  if (variable === 'slow') await new Promise(done => { setTimeout(done, 1500); });
  return [200, { 'content-type': 'application/json; charset=utf-8', ...open }, JSON.stringify(replies[operation]?.(variable) ?? { data: {} })];
}
