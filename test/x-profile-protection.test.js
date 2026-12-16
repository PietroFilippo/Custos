const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const scripts = ['x-protection-v2.js', 'x-interactions.js', 'x-profile-protection.js']
  .map(file => readFileSync(path.join(root, file), 'utf8'));

const userName = (handle, name, statusId) => `
  <div data-testid="User-Name">
    <a href="/${handle}"><div><div dir="ltr"><span>${name}</span><img alt="🔞"></div><div dir="ltr"><span>✓</span></div></div></a>
    <a href="/${handle}"><div dir="ltr"><span>@${handle}</span></div></a>
    <a href="/${handle}/status/${statusId}"><time>1h</time></a>
  </div>`;

const fixture = `
  <nav><div data-testid="SideNav_AccountSwitcher_Button"><div data-testid="UserAvatar-Container-Me_Account"><img src="https://pbs.twimg.com/profile_images/5/me_normal.jpg"></div></div></nav>
  <article id="focal">${userName('Spicy_One', 'Focal by flagged', 100)}<div data-testid="tweetText">Focal</div></article>
  <article id="reply">
    <div data-testid="UserAvatar-Container-Spicy_One"><img src="https://pbs.twimg.com/profile_images/9001/a_normal.jpg"></div>
    ${userName('Spicy_One', 'Spicy name', 101)}<div data-testid="tweetText">Reply text</div>
  </article>
  <article id="friend-reply">${userName('friend', 'Friend', 102)}<div data-testid="tweetText">Friendly</div></article>
  <div id="cell" data-testid="UserCell"><a href="/Spicy_One"><div data-testid="UserAvatar-Container-Spicy_One"></div></a>
    <a href="/Spicy_One"><div dir="ltr"><span>Spicy name</span></div></a><div dir="ltr"><span>@Spicy_One</span></div></div>`;

const accounts = [
  { handle: 'spicy_one', id: '777', flagged: true, marker: false, following: true, avatarKey: '/profile_images/9001/', bannerKey: null },
  { handle: 'friend', id: '888', flagged: false, marker: false, following: true, avatarKey: '/profile_images/42/', bannerKey: '/profile_banners/888/' },
  { handle: 'marked', id: '999', flagged: false, marker: true, following: false, avatarKey: null, bannerKey: null },
];

async function start(profile, { url = 'https://x.com/Spicy_One/status/100', html = fixture, known = accounts } = {}) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
  const { window } = dom;
  const listeners = [];
  const messages = [];
  Object.defineProperty(window.document, 'visibilityState', { value: 'visible' });
  window.document.hasFocus = () => true;
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.TabCloserXMediaUtils = require('../x-media-utils.js');
  window.TabCloserXMetadata = require('../x-metadata.js');
  window.TabCloserXVerdict = require('../x-verdict.js');
  window.browser = {
    storage: { local: { get: async () => ({ xProtection: { profile } }) } },
    runtime: {
      getURL: value => 'moz-extension://tabcloser/' + value,
      onMessage: { addListener(listener) { listeners.push(listener); } },
      async sendMessage(message) {
        messages.push(message);
        if (message.type === 'xControlRevealStart') return { ok: true, token: 't', postId: message.postId, durationMs: 3000, deadline: Date.now() + 3000 };
        return { ok: true, posts: [], texts: [], media: [], revealDailySec: 30, dailyMs: 30000, postMs: 3000 };
      },
    },
  };
  for (const script of scripts) window.eval(script);
  const settle = () => new Promise(resolve => window.setTimeout(resolve, 150));
  await settle();
  const send = async message => { for (const listener of listeners) listener(message); await settle(); };
  await send({ type: 'xSensitiveMediaMetadata', metadata: { accounts: known } });
  return { window, document: window.document, messages, send, settle, close: () => window.close() };
}

const flaggedProfile = { images: 'flagged', avatars: true, banners: true, names: true, alias: 'virtue', collapse: true };

test('flagged scope blurs only flagged accounts, by container, picture path, and banner link', async () => {
  const h = await start(flaggedProfile);
  try {
    const css = h.document.getElementById('tabcloser-profile-style').textContent;
    assert.match(css, /\[data-testid="UserAvatar-Container-spicy_one" i\]/);
    assert.match(css, /img\[src\*="\/profile_images\/9001\/"\]/);
    assert.match(css, /a\[href="\/spicy_one\/header_photo" i\]/);
    assert.match(css, /\/profile_banners\/777\//, 'a banner is matched by the account ID when no banner URL was seen');
    assert.doesNotMatch(css, /friend|me_account|profile_images\/42/);
  } finally { h.close(); }
});

test('accounts flagged in an open tab stay flagged after an update of Custos, and can be let go again', async () => {
  const url = 'https://x.com/Spicy_One/status/100';
  for (const [label, profile] of [['names and replies', flaggedProfile], ['pictures only', { images: 'flagged', avatars: true, banners: false, names: false, collapse: false }],
    ['banners only', { images: 'flagged', avatars: false, banners: true, names: false, collapse: false }], ['every picture', { images: 'everyone', avatars: true, banners: true, names: false, collapse: false }]]) {
    const former = await start(profile, { url });
    const html = former.window.document.documentElement.outerHTML;
    former.close();
    const h = await start(profile, { url, html, known: [] });
    try {
      const css = () => h.document.getElementById('tabcloser-profile-style').textContent;
      assert.equal(h.document.querySelectorAll('#tabcloser-profile-style').length, 1, label);
      if (profile.images === 'flagged') {
        assert.match(css(), /spicy_one/, label);
        assert.doesNotMatch(css(), /friend/, label);
      } else {
        assert.doesNotMatch(css(), /friend|spicy_one/, label + ': who is followed has to be heard from X again');
      }
      if (profile.names) {
        assert.equal(h.document.querySelectorAll('#reply .tabcloser-alias').length, 1, label);
        assert.equal(h.document.querySelectorAll('#reply > .tabcloser-collapsed-reply').length, 1, label);
      }
      await h.send({ type: 'xProtectionChanged', xProtection: { profile: { images: 'off' } } });
      assert.equal(css(), '', label + ': nothing stays blurred once it is off');
      assert.equal(h.document.querySelectorAll('.tabcloser-alias, .tabcloser-collapsed-reply, [data-tabcloser-hide], [data-tabcloser-collapsed]').length, 0, label);
    } finally { h.close(); }
  }
});

test('everyone scope fails closed and exempts only followed, unflagged accounts and yourself', async () => {
  const h = await start({ ...flaggedProfile, images: 'everyone' });
  try {
    const rules = h.document.getElementById('tabcloser-profile-style').textContent.split('}');
    const blanket = rules.find(rule => rule.includes('blur(var(--tabcloser-avatar-blur')) || '';
    assert.match(blanket, /\[data-testid\^="UserAvatar-Container-"\]/);
    assert.match(blanket, /img\[src\*="\/profile_images\/"\]/);
    const exemptRule = rules.find(rule => rule.includes('filter: none')) || '';
    assert.match(exemptRule, /UserAvatar-Container-friend/);
    assert.match(exemptRule, /UserAvatar-Container-me_account/, 'your own picture is never blurred');
    assert.doesNotMatch(exemptRule, /spicy_one/, 'following a flagged account does not exempt it');
  } finally { h.close(); }
});

test('display names of flagged accounts get one stable virtue alias and come back when switched off', async () => {
  const h = await start(flaggedProfile);
  try {
    const replyAlias = h.document.querySelector('#reply .tabcloser-alias');
    const cellAlias = h.document.querySelector('#cell .tabcloser-alias');
    assert.match(replyAlias.textContent, /^[A-Z][a-z]+ ✝$/);
    assert.equal(cellAlias.textContent, replyAlias.textContent, 'the same account keeps the same alias everywhere');
    assert.ok(replyAlias.nextElementSibling.dataset.tabcloserHide === 'name');
    assert.equal(h.document.querySelector('#friend-reply .tabcloser-alias'), null, 'unflagged accounts keep their names');
    const handle = [...h.document.querySelectorAll('#reply [data-testid="User-Name"] div[dir]')].find(node => node.textContent === '@Spicy_One');
    assert.ok(handle.dataset.tabcloserHide === 'handle', 'explicit handles are hidden too');
    assert.ok([...h.document.querySelectorAll('#friend-reply [data-testid="User-Name"] div[dir]')].every(node => node.dataset.tabcloserHide !== 'handle'));
    await h.send({ type: 'xProtectionChanged', xProtection: { profile: { ...flaggedProfile, alias: 'plain' } } });
    assert.equal(h.document.querySelector('#reply .tabcloser-alias').textContent, 'Hidden account');
    await h.send({ type: 'xProtectionChanged', xProtection: { profile: { ...flaggedProfile, names: false } } });
    assert.equal(h.document.querySelector('.tabcloser-alias'), null);
    assert.equal(h.document.querySelector('[data-tabcloser-hide="name"]'), null);
    assert.equal(handle.dataset.tabcloserHide === 'handle', false, 'the handle returns with the name');
  } finally { h.close(); }
});

test('explicit markers flag an account only when that option is on', async () => {
  const html = `<div data-testid="UserCell"><a href="/marked"><div dir="ltr"><span>Marked name</span></div></a></div>`;
  const off = await start({ ...flaggedProfile, markers: false }, { url: 'https://x.com/home', html });
  try { assert.equal(off.document.querySelector('.tabcloser-alias'), null); } finally { off.close(); }
  const on = await start({ ...flaggedProfile, markers: true }, { url: 'https://x.com/home', html });
  try { assert.ok(on.document.querySelector('.tabcloser-alias')); } finally { on.close(); }
});

test('replies from flagged accounts collapse behind the metered reveal; the focal post stays', async () => {
  const h = await start(flaggedProfile);
  try {
    const reply = h.document.getElementById('reply');
    assert.equal(h.document.getElementById('focal').hasAttribute('data-tabcloser-collapsed'), false);
    assert.equal(h.document.getElementById('friend-reply').hasAttribute('data-tabcloser-collapsed'), false);
    assert.equal(reply.getAttribute('data-tabcloser-collapsed'), 'spicy_one');
    const notice = reply.querySelector('.tabcloser-collapsed-reply');
    assert.match(notice.textContent, /Reply from \S+ ✝/, 'with name replacement on, the line uses the alias');
    assert.equal(notice.textContent.includes('spicy_one'), false, 'the real handle stays hidden');
    let navigated = 0;
    reply.addEventListener('click', () => { navigated++; });
    const show = [...notice.querySelectorAll('button')].find(button => button.textContent === 'Show…');
    const click = new h.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    show.dispatchEvent(click);
    assert.equal(navigated, 0, 'the notice never opens the reply');
    await h.settle();
    const panel = h.document.querySelector('.tabcloser-control-panel');
    assert.match(panel.textContent, /Flagged account/);
    assert.match(panel.textContent, /X marks [A-Z][a-z]+ ✝/, 'with name replacement on, explanation uses the alias');
    assert.equal(panel.textContent.includes('@spicy_one'), false, 'with name replacement on, explanation never leaks the real handle');
    assert.match(panel.textContent, /never saved/);
    const hold = [...h.document.querySelectorAll('button')].find(button => button.textContent === 'Hold to reveal');
    hold.dispatchEvent(new h.window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    await new Promise(resolve => h.window.setTimeout(resolve, 20));
    assert.ok(h.messages.some(message => message.type === 'xControlRevealStart' && message.postId === '101'));
    assert.ok(reply.hasAttribute('data-tabcloser-collapse-revealed'));
    h.window.dispatchEvent(new h.window.Event('blur'));
    assert.equal(reply.hasAttribute('data-tabcloser-collapse-revealed'), false, 'leaving the window folds it again');
    await h.send({ type: 'xProtectionChanged', xProtection: { profile: { ...flaggedProfile, collapse: false } } });
    assert.equal(reply.hasAttribute('data-tabcloser-collapsed'), false);
    assert.equal(reply.querySelector('.tabcloser-collapsed-reply'), null);
  } finally { h.close(); }
});

test('replies collapse only on conversation pages, and a flagged profile tab title uses the alias', async () => {
  const h = await start(flaggedProfile, { url: 'https://x.com/home' });
  try {
    assert.equal(h.document.querySelector('[data-tabcloser-collapsed]'), null, 'timelines are not conversations');
    h.document.title = 'Spicy name (@Spicy_One) / X';
    await h.settle();
    assert.match(h.document.title, /^[A-Z][a-z]+ ✝ \/ X$/, 'the tab title drops the name and the handle');
    await h.send({ type: 'xProtectionChanged', xProtection: { profile: { ...flaggedProfile, names: false } } });
    assert.equal(h.document.title, 'Spicy name (@Spicy_One) / X', 'turning name hiding off restores the original tab title');
  } finally { h.close(); }
});

test('a flagged profile page aliases its top bar and mentions, and hides the handle, bio, and website', async () => {
  const html = `
    <div data-testid="primaryColumn">
      <h2 id="top-bar" role="heading"><span><span>Spicy name</span></span></h2><div>720 posts</div>
      <div data-testid="UserName"><div><div dir="ltr"><span>Spicy name</span></div></div><div><div dir="ltr"><span>@Spicy_One</span></div></div></div>
      <div id="bio" data-testid="UserDescription"><span>explicit bio</span></div>
      <div data-testid="UserProfileHeader_Items"><a id="website" data-testid="UserUrl" href="https://t.co/x">example.test</a></div>
      <article id="mentioning">${userName('friend', 'Friend', 300)}
        <div>Replying to <a id="replying" href="/spicy_one">@spicy_one</a></div>
        <div data-testid="tweetText">hello <a id="mention" href="/Spicy_One">@Spicy_One</a></div>
      </article>
    </div>`;
  const h = await start(flaggedProfile, { url: 'https://x.com/Spicy_One', html });
  try {
    const bar = h.document.getElementById('top-bar');
    assert.match(bar.querySelector('.tabcloser-alias').textContent, /^[A-Z][a-z]+ ✝$/);
    assert.ok(bar.querySelector('[data-tabcloser-hide="name"]'));
    assert.ok(h.document.querySelector('[data-testid="UserName"] [data-tabcloser-hide="handle"]'));
    assert.ok(h.document.getElementById('bio').dataset.tabcloserHide === 'bio');
    assert.match(h.document.querySelector('.tabcloser-bio-notice').textContent, /Bio hidden/);
    assert.ok(h.document.getElementById('website').dataset.tabcloserHide === 'bio');
    for (const id of ['mention', 'replying']) {
      const link = h.document.getElementById(id);
      assert.ok(link.dataset.tabcloserHide === 'name', id + ' is replaced');
      assert.match(link.previousElementSibling.textContent, /^[A-Z][a-z]+ ✝$/);
    }
    assert.equal(h.document.querySelector('#mentioning [data-testid="User-Name"] .tabcloser-alias'), null, 'the unflagged author keeps their name');
    await h.send({ type: 'xProtectionChanged', xProtection: { profile: { ...flaggedProfile, names: false } } });
    assert.equal(h.document.querySelector('.tabcloser-alias, [data-tabcloser-hide], .tabcloser-bio-notice'), null,
      'switching names off restores everything');
  } finally { h.close(); }
});

test('aliases follow accounts when X reuses an element for another author', async () => {
  const h = await start(flaggedProfile, { url: 'https://x.com/home' });
  try {
    const friend = h.document.getElementById('friend-reply');
    assert.equal(friend.querySelector('.tabcloser-alias'), null);
    const relink = (from, to) => {
      for (const link of friend.querySelectorAll('[data-testid="User-Name"] a')) link.setAttribute('href', link.getAttribute('href').replace(from, to));
      const handle = [...friend.querySelectorAll('[data-testid="User-Name"] span')].find(span => span.textContent.startsWith('@'));
      handle.textContent = '@' + to;
    };
    relink('friend', 'Spicy_One');
    await h.settle();
    assert.ok(friend.querySelector('.tabcloser-alias'), 'the reused element now shows a flagged account');
    relink('Spicy_One', 'friend');
    await h.settle();
    assert.equal(friend.querySelector('.tabcloser-alias'), null, 'the alias goes when the element returns to an unflagged account');
    assert.equal(friend.querySelector('[data-tabcloser-hide]'), null);
  } finally { h.close(); }
});

test('without name replacement, a collapsed reply names the account by its handle and updates when toggled', async () => {
  const h = await start({ ...flaggedProfile, names: false });
  try {
    const notice = h.document.querySelector('#reply .tabcloser-collapsed-reply');
    assert.match(notice.textContent, /Reply from a hidden account @spicy_one/);
    notice.querySelector('button').click();
    await h.settle();
    assert.match(h.document.querySelector('.tabcloser-control-panel').textContent, /X marks @spicy_one/);
    await h.send({ type: 'xProtectionChanged', xProtection: { profile: { ...flaggedProfile, names: true } } });
    assert.doesNotMatch(notice.textContent, /@spicy_one/, 'turning names on immediately refreshes the collapsed notice');
  } finally { h.close(); }
});

test('an alias survives X redrawing the name on hover', async () => {
  const h = await start(flaggedProfile);
  const aliases = () => [...h.document.querySelectorAll('#reply .tabcloser-alias')];
  const nudge = async () => { h.document.getElementById('reply').appendChild(h.document.createElement('span')); await h.settle(); };
  try {
    const name = aliases()[0].nextElementSibling;
    // React rewrites the class attribute for the hover underline.
    name.className = 'css-1jxf684 r-hover-underline';
    await nudge();
    assert.equal(name.dataset.tabcloserHide, 'name', 'a class rewrite cannot reveal the name');
    assert.equal(aliases().length, 1);
    // Even if the hide marker is lost, the alias hides its name again.
    delete name.dataset.tabcloserHide;
    await nudge();
    assert.equal(name.dataset.tabcloserHide, 'name');
    assert.equal(aliases().length, 1, 'the alias stays');
    // X may also replace the name element outright.
    const fresh = h.document.createElement('div');
    fresh.setAttribute('dir', 'ltr');
    fresh.innerHTML = '<span>Spicy name</span>';
    name.replaceWith(fresh);
    await h.settle();
    await nudge();
    assert.equal(fresh.dataset.tabcloserHide, 'name', 'the new element is hidden too');
    assert.equal(aliases().length, 1, 'exactly one alias remains');
  } finally { h.close(); }
});

// X's late-2026 web client renders without data-testid attributes. These
// fixtures follow its markup as captured from x.com in December 2026.
const post2026 = (id, handle, name, text) => `
  <div role="article" data-href="/${handle}/status/${id}" id="post-${id}">
    <article role="none">
      <div id="_R_${id}_-author"><a href="/${handle}"><span><div dir="auto">${name}</div></span></a>
        <span dir="ltr">@${handle}</span><a href="/${handle}/status/${id}"><time id="_R_${id}_-time">1h</time></a></div>
      <div dir="auto" lang="en"><span id="_R_${id}_-text">${text}</span></div>
    </article>
  </div>`;

test('X 2026 markup: a flagged profile page hides its name, bio, and website without test IDs', async () => {
  const html = `
    <main>
      <div><button aria-label="Back"></button><div><div><span><div dir="auto" id="top-name">Spicy name</div></span></div><div>720 posts</div></div></div>
      <a aria-label="Opens header photo" href="/Spicy_One/header_photo"><div><img src="https://pbs.twimg.com/profile_banners/777/1/1500x500"></div></a>
      <div id="header">
        <div><div><a aria-label="Opens profile photo" href="/Spicy_One/photo"><div><img src="https://pbs.twimg.com/profile_images/9001/a_400x400.jpg"></div></a></div>
          <div><span><h1 dir="auto" id="profile-name">Spicy name</h1></span><span><span dir="ltr" id="profile-handle">@Spicy_One</span></span></div></div>
        <div dir="auto" id="profile-bio"><span>explicit bio</span></div>
        <div><div><div>Somewhere</div></div><div><a id="profile-site" href="https://t.co/x" target="_blank">example.test</a></div></div>
        <div><a href="/Spicy_One/following"><div><span>1</span> <span>Following</span></div></a>
          <a href="/Spicy_One/verified_followers"><div><span>2</span> <span>Followers</span></div></a></div>
      </div>
      ${post2026(400, 'Spicy_One', 'Spicy name', 'a post')}
    </main>`;
  const h = await start(flaggedProfile, { url: 'https://x.com/Spicy_One', html });
  try {
    const name = h.document.getElementById('profile-name');
    assert.equal(name.dataset.tabcloserHide, 'name', 'the h1 name is replaced');
    assert.match(name.previousElementSibling?.textContent || name.parentElement.querySelector('.tabcloser-alias')?.textContent || '', /^[A-Z][a-z]+ ✝$/);
    assert.equal(h.document.getElementById('profile-bio').dataset.tabcloserHide, 'bio');
    assert.equal(h.document.getElementById('profile-site').dataset.tabcloserHide, 'bio');
    assert.equal(h.document.getElementById('top-name').dataset.tabcloserHide, 'name', 'the top bar repeats the name');
    assert.ok(h.document.querySelector('#post-400 [data-tabcloser-hide="name"]'), 'the author of a post is found by @handle');
    await h.send({ type: 'xProtectionChanged', xProtection: { profile: { ...flaggedProfile, names: false } } });
    assert.equal(h.document.querySelector('.tabcloser-alias, [data-tabcloser-hide], .tabcloser-bio-notice'), null,
      'switching names off restores everything');
  } finally { h.close(); }
});

test('X 2026 markup: the bio of a flagged account is hidden too where a phone’s links lead to X’s app', async () => {
  const html = profilePage2026('Spicy_One', 'Spicy name', 'explicit bio')
    .replace('"/Spicy_One/following"', '"https://m.x.com/Spicy_One/following?launch_app_store=true&amp;ct=engagement_generic"');
  const h = await start(flaggedProfile, { url: 'https://x.com/Spicy_One', html });
  try {
    assert.match(h.document.querySelector('#header a[href*="launch_app_store"]').href, /^https:\/\/m\.x\.com\//);
    assert.equal(h.document.getElementById('profile-bio').dataset.tabcloserHide, 'bio');
  } finally { h.close(); }
});

// The same page, as captured with the badge of an affiliated account beside the name.
const profilePage2026 = (handle, name, bio) => `
  <main>
    <div><div><div><span><div dir="auto" id="top-name">${name}</div></span></div><div>720 posts</div></div></div>
    <div id="header">
      <div><div><span><h1 dir="auto" id="profile-name">${name}</h1><div><span aria-label="Verified account" role="button"></span>
        <a aria-label="X" href="/X" id="badge"><img src="https://pbs.twimg.com/profile_images/195/x_normal.jpg" alt="X"></a></div></span>
        <span><span dir="ltr" id="profile-handle">@${handle}</span></span></div></div>
      <div dir="auto" id="profile-bio"><span>${bio}</span></div>
      <div><a href="/${handle}/following"><div><span>1</span> <span>Following</span></div></a></div>
    </div>
    <div id="posts"></div>
  </main>`;

test('X 2026 markup: the badge beside a flagged account’s name does not keep the name readable', async () => {
  const h = await start(flaggedProfile, { url: 'https://x.com/Spicy_One', html: profilePage2026('Spicy_One', 'Spicy name', 'explicit bio') });
  try {
    assert.equal(h.document.getElementById('profile-name').dataset.tabcloserHide, 'name');
    assert.ok(h.document.getElementById('profile-handle').closest('[data-tabcloser-hide="handle"]'));
    assert.equal(h.document.getElementById('top-name').dataset.tabcloserHide, 'name');
    assert.equal(h.document.getElementById('badge').hasAttribute('data-tabcloser-hide'), false);
  } finally { h.close(); }
});

test('X 2026 markup: a profile header X fills with the next account’s hides only what is that account’s', async () => {
  const known = [...accounts, { handle: 'spicy_two', id: '779', flagged: true, marker: false, following: false, avatarKey: null, bannerKey: null }];
  const h = await start(flaggedProfile, { url: 'https://x.com/Spicy_One', html: profilePage2026('Spicy_One', 'Spicy name', 'explicit bio'), known });
  try {
    const hidden = () => ['top-name', 'profile-name', 'profile-bio'].map(id => h.document.getElementById(id).dataset.tabcloserHide || 'shown');
    const visit = async (from, to, name, bio) => {
      // X changes the address first, then the texts and links in place, and then adds posts.
      h.window.history.pushState({}, '', '/' + to);
      h.document.getElementById('posts').append(h.document.createElement('div'));
      await h.settle();
      const meanwhile = hidden();
      for (const id of ['top-name', 'profile-name']) h.document.getElementById(id).firstChild.nodeValue = name;
      h.document.getElementById('profile-handle').firstChild.nodeValue = '@' + to;
      h.document.querySelector('#profile-bio span').firstChild.nodeValue = bio;
      for (const link of h.document.querySelectorAll('#header a[href^="/' + from + '"]')) link.setAttribute('href', link.getAttribute('href').replace(from, to));
      await h.settle();
      return meanwhile;
    };
    assert.deepEqual(hidden(), ['name', 'name', 'bio']);
    assert.deepEqual(await visit('Spicy_One', 'friend', 'Friend', 'I like gardens'), ['name', 'name', 'bio'], 'the flagged account’s stay hidden until they are gone');
    assert.deepEqual(hidden(), ['shown', 'shown', 'shown'], 'a harmless account is shown');
    assert.equal(h.document.querySelector('.tabcloser-alias, .tabcloser-bio-notice'), null);
    await visit('friend', 'Spicy_Two', 'Another name', 'another bio');
    assert.deepEqual(hidden(), ['name', 'name', 'bio'], 'the next flagged one is hidden again');
    assert.equal(h.document.querySelectorAll('.tabcloser-bio-notice').length, 1);
    await visit('Spicy_Two', 'Spicy_One', 'Spicy name', 'explicit bio');
    assert.deepEqual(hidden(), ['name', 'name', 'bio'], 'from one flagged account to another');
    const aliases = [...h.document.querySelectorAll('.tabcloser-alias')];
    assert.equal(aliases.length, 2);
    assert.ok(aliases.every(alias => alias.nextElementSibling.dataset.tabcloserAliasFor === 'spicy_one'));
  } finally { h.close(); }
  const other = await start(flaggedProfile, { url: 'https://x.com/friend', html: profilePage2026('friend', 'Friend', 'I like gardens'), known });
  try {
    const { document } = other;
    other.window.history.pushState({}, '', '/Spicy_Two');
    await other.settle();
    for (const id of ['top-name', 'profile-name']) document.getElementById(id).firstChild.nodeValue = 'Another name';
    document.getElementById('profile-handle').firstChild.nodeValue = '@Spicy_Two';
    document.querySelector('#header a[href$="/following"]').setAttribute('href', '/Spicy_Two/following');
    await other.settle();
    assert.deepEqual(['top-name', 'profile-name', 'profile-bio'].map(id => document.getElementById(id).dataset.tabcloserHide), ['name', 'name', 'bio'], 'from a harmless account');
  } finally { other.close(); }
});

test('X 2026 markup: replies by a flagged account collapse; the focal post and other replies stay', async () => {
  const html = `<main>${post2026(500, 'friend', 'Friend', 'focal post')}${post2026(501, 'Spicy_One', 'Spicy name', 'reply text')}${post2026(502, 'friend', 'Friend', 'friendly reply')}</main>`;
  const h = await start(flaggedProfile, { url: 'https://x.com/friend/status/500', html });
  try {
    const collapsed = [...h.document.querySelectorAll('[data-tabcloser-collapsed]')];
    assert.equal(collapsed.length, 1, 'one reply collapses');
    assert.ok(h.document.getElementById('post-501').contains(collapsed[0]), 'the flagged reply is the one collapsed');
    assert.equal(collapsed[0].getAttribute('data-tabcloser-collapsed'), 'spicy_one');
    assert.equal(h.document.querySelector('#post-500 [data-tabcloser-collapsed], #post-502 [data-tabcloser-collapsed]'), null);
  } finally { h.close(); }
});

// As captured in December 2026: the avatar is a link to the profile beside the
// author line, and its picture's alt text is the @handle.
const post2026WithAvatar = (id, handle, name, text) => `
  <div role="article" data-href="/${handle}/status/${id}" id="post-${id}">
    <article role="none">
      <div class="-ms-12 -mb-5 flex min-w-0 items-start gap-2">
        <div class="relative z-10 shrink-0"><a tabindex="-1" href="/${handle}" id="avatar-${id}"><div class="x-avatar">
          <img alt="@${handle}" src="https://pbs.twimg.com/profile_images/9001/a_normal.jpg"></div></a></div>
        <div class="flex items-center gap-1 min-w-0" id="_R_${id}_-author">
          <span class="flex"><a href="/${handle}"><div dir="auto" id="name-${id}">${name}</div></a><div><span aria-label="Verified account" role="button"></span></div></span>
          <span class="flex"><a tabindex="-1" href="/${handle}"><span dir="ltr" id="handle-${id}">@${handle}</span></a></span>
        </div>
      </div>
      <div dir="auto" lang="en"><span id="_R_${id}_-text">${text}</span></div>
    </article>
  </div>`;

test('X 2026 markup: a flagged author gets one alias in the name, and the profile picture stays', async () => {
  const h = await start(flaggedProfile, { url: 'https://x.com/home', html: `<main>${post2026WithAvatar(600, 'Spicy_One', 'Spicy name', 'a post')}</main>` });
  try {
    const avatar = h.document.getElementById('avatar-600');
    assert.equal(avatar.hasAttribute('data-tabcloser-hide'), false, 'the picture link is not taken for a @handle mention');
    const aliases = [...h.document.querySelectorAll('#post-600 .tabcloser-alias')];
    assert.equal(aliases.length, 1, 'one alias, where the name was');
    assert.equal(aliases[0].nextElementSibling?.id, 'name-600');
    assert.match(aliases[0].textContent, /^[A-Z][a-z]+ ✝$/);
    assert.ok(h.document.getElementById('handle-600').closest('[data-tabcloser-hide="handle"]'), 'the handle is hidden');
  } finally { h.close(); }
});

test('a blurred profile picture or banner never opens in X’s viewer; a clear one does', async () => {
  const html = `<main>
    <a href="/Spicy_One/header_photo" id="spicy-banner"><div><img src="https://pbs.twimg.com/profile_banners/777/1/1500x500"></div></a>
    <a aria-label="Opens profile photo" href="/Spicy_One/photo"><div class="x-avatar"><img id="spicy-picture" alt="@Spicy_One" src="https://pbs.twimg.com/profile_images/9001/a_400x400.jpg"></div></a>
    <a aria-label="Opens profile photo" href="/friend/photo"><div class="x-avatar"><img id="friend-picture" alt="@friend" src="https://pbs.twimg.com/profile_images/42/b_400x400.jpg"></div></a>
  </main>`;
  const h = await start(flaggedProfile, { url: 'https://x.com/Spicy_One', html });
  try {
    const seen = [];
    for (const type of ['pointerdown', 'mousedown', 'click']) h.document.querySelector('main').addEventListener(type, () => seen.push(type));
    const press = element => ['pointerdown', 'mousedown', 'click'].map(type => {
      const event = new h.window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    });
    assert.deepEqual(press(h.document.getElementById('spicy-picture')).at(-1), true, 'the click does not follow the link');
    press(h.document.querySelector('#spicy-banner img'));
    assert.deepEqual(seen, [], 'X never sees a press on a blurred picture or banner');
    assert.deepEqual(press(h.document.getElementById('friend-picture')), [false, false, false]);
    assert.deepEqual(seen, ['pointerdown', 'mousedown', 'click'], 'a clear picture opens as usual');
  } finally { h.close(); }
});

test('newly flagged accounts blur synchronously (even without avatarKey) and alias on the next microtask', async () => {
  const h = await start(flaggedProfile, { url: 'https://x.com/home', html: '<main id="feed"></main>' });
  try {
    // Dispatch metadata for a new flagged account with avatarKey: null (late-2026 fallback)
    const lateAccount = { handle: 'quick_flag', id: '4242', flagged: true, marker: false, following: false, avatarKey: null, bannerKey: null };
    const feed = h.document.getElementById('feed');
    feed.innerHTML = post2026WithAvatar(700, 'quick_flag', 'Explicit Name', 'hello');
    // Send metadata without waiting 100ms: check CSS immediately and alias after a microtask flush!
    const styleEl = h.document.getElementById('tabcloser-profile-style');
    h.window.TabCloserXMetadataSinks.forEach(fn => fn({ accounts: [lateAccount] }));
    assert.match(styleEl.textContent, /img\[alt="@quick_flag" i\]\[src\*="\/profile_images\/"\]/,
      'newly flagged account must blur synchronously by alt="@handle" even without avatarKey');
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(h.document.querySelector('#post-700 .tabcloser-alias'),
      'display name must alias on the microtask before paint instead of waiting 100ms');
  } finally { h.close(); }
});
