// Profile protection on X: blurs profile pictures and banners, replaces the
// display names of flagged accounts, and collapses their replies. Account
// flags come from X's own account data (plus optional explicit markers), live
// only in this page's memory, and are never saved: a reload forgets them all,
// so a mistaken flag can never censor an account for good.
(() => {
  const virtues = ['Temperance', 'Patience', 'Fortitude', 'Prudence', 'Charity', 'Humility', 'Diligence', 'Kindness',
    'Justice', 'Faith', 'Hope', 'Meekness', 'Gentleness', 'Modesty', 'Perseverance', 'Constancy'];
  const maxAccounts = 5000;
  const handlePattern = /^[A-Za-z0-9_]{1,15}$/;
  // Name blocks of X's earlier client by test ID, plus blocks Custos found by
  // their @handle in markup without test IDs (marked so they are found again).
  const nameContainerSelector = '[data-testid="User-Name"], [data-testid="UserName"], [data-testid="UserCell"], [data-testid="HoverCard"], [data-tabcloser-name-block]';
  // Rules target the avatar container and banner link themselves: the style
  // engine matches those by attribute, whereas a descendant or [style*=]
  // pattern would be re-checked against nearly every element X restyles while
  // scrolling. clip-path keeps the blur from spilling past the edges.
  const allAvatars = ['[data-testid^="UserAvatar-Container-"]', 'img[src*="/profile_images/"]'];
  const allBanners = ['a[href$="/header_photo"]', 'img[src*="/profile_banners/"]'];
  const avatarBlur = 'filter: blur(var(--tabcloser-avatar-blur, 6px)) saturate(0.6) brightness(var(--tabcloser-avatar-dim, 1)) !important; clip-path: inset(0 round 9999px) !important;';
  const bannerBlur = 'filter: blur(36px) saturate(0.6) brightness(0.7) !important; clip-path: inset(0) !important;';
  const accounts = new Map();
  const style = document.createElement('style');
  style.id = 'tabcloser-profile-style';
  // Every element Custos changed, so cleanup never has to search the page.
  const marked = new Set();
  // Elements X added since the last refresh; only these are scanned unless a
  // full pass is due (settings, flagged accounts, or the page changed).
  const pendingScan = new Set();
  let flaggedHandles = new Set();
  let fullScan = true;
  let scannedPath = '';
  let titleChanged = false;
  let savedTitle = null; // { path, title } before aliasing document.title
  let config = normalize(null);
  let refreshQueued = false;
  let refreshTimer = null;
  let lastRefreshAt = -Infinity;
  let styleTimer = null;
  let styledOwnHandle;

  function normalize(raw) {
    return {
      images: ['off', 'flagged', 'everyone'].includes(raw?.images) ? raw.images : 'off',
      avatars: raw?.avatars !== false,
      banners: raw?.banners !== false,
      markers: raw?.markers === true,
      names: raw?.names === true,
      alias: raw?.alias === 'plain' ? 'plain' : 'virtue',
      collapse: raw?.collapse === true,
    };
  }

  const accountFor = handle => (handle ? accounts.get(handle.toLowerCase()) : undefined);
  const flagged = account => !!account && (account.flagged || (config.markers && account.marker));
  const flaggedHandle = handle => flagged(accountFor(handle));

  // A stable alias per account keeps reply threads readable.
  function aliasFor(handle) {
    if (config.alias === 'plain') return 'Hidden account';
    return virtues[hashString(accountFor(handle)?.id || handle) % virtues.length] + ' ✝';
  }

  // The signed-in account: from X's data when a viewer query was seen, else
  // from the earlier client's account switcher.
  let viewerHandle = null;
  function ownHandle() {
    if (viewerHandle) return viewerHandle;
    const container = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"] [data-testid^="UserAvatar-Container-"]');
    const handle = container?.getAttribute('data-testid').slice('UserAvatar-Container-'.length);
    return handle && handlePattern.test(handle) ? handle.toLowerCase() : null;
  }

  function avatarSelectors(account) {
    // Target elements directly by attribute (no descendant selectors) so CSS
    // matching stays O(1) while scrolling; alt="@handle" covers late-2026
    // avatars even before/without an avatarKey.
    const list = [
      '[data-testid="UserAvatar-Container-' + account.handle + '" i]',
      'img[alt="@' + account.handle + '" i][src*="/profile_images/"]',
    ];
    if (account.avatarKey) list.push('img[src*="' + account.avatarKey + '"]');
    return list;
  }

  function bannerSelectors(account) {
    const list = ['a[href="/' + account.handle + '/header_photo" i]'];
    const key = account.bannerKey || (account.id ? '/profile_banners/' + account.id + '/' : null);
    if (key) list.push('img[src*="' + key + '"]');
    return list;
  }

  // Pictures and banners are blurred by a generated stylesheet, so React
  // re-renders and new surfaces (hover cards, lists, DMs) need no JS work.
  function buildStyle() {
    styledOwnHandle = ownHandle();
    const rules = [];
    const known = [...accounts.values()];
    const kinds = config.images === 'off' ? [] : [
      config.avatars && [allAvatars, avatarSelectors, avatarBlur],
      config.banners && [allBanners, bannerSelectors, bannerBlur],
    ].filter(Boolean);
    for (const [all, selectorsFor, blur] of kinds) {
      if (config.images === 'everyone') {
        // Fail closed: every picture blurs until X confirms you follow the
        // account. A flagged account stays blurred even when followed.
        rules.push(all.join(',\n') + ' { ' + blur + ' }');
        const exempt = known.filter(account => account.following === true && !flagged(account));
        if (styledOwnHandle) exempt.push(accountFor(styledOwnHandle) || { handle: styledOwnHandle });
        if (exempt.length) rules.push(exempt.flatMap(selectorsFor).join(',\n') + ' { filter: none !important; clip-path: none !important; }');
      } else {
        const targets = known.filter(account => flagged(account) && account.handle !== styledOwnHandle);
        if (targets.length) rules.push(targets.flatMap(selectorsFor).join(',\n') + ' { ' + blur + ' }');
      }
    }
    // Replacing a stylesheet restyles all of X; only do it when rules changed.
    const css = rules.join('\n');
    if (style.textContent !== css) style.textContent = css;
    if (!style.isConnected) (document.head || document.documentElement).appendChild(style);
  }

  function scheduleStyleBuild() {
    if (styleTimer == null) {
      styleTimer = setTimeout(() => {
        styleTimer = null;
        buildStyle();
      }, 50);
    }
  }

  function updateFlaggedHandles() {
    const next = new Set([...accounts.values()].filter(flagged).map(account => account.handle));
    const changed = next.size !== flaggedHandles.size || [...next].some(handle => !flaggedHandles.has(handle));
    flaggedHandles = next;
    if (changed) fullScan = true;
    return changed;
  }

  // Elements inside a scan target, plus the target itself and its closest
  // match (X often re-renders just a piece of a name or post).
  function within(target, selector) {
    const found = new Set(target.querySelectorAll ? target.querySelectorAll(selector) : []);
    if (target instanceof Element) {
      if (target.matches(selector)) found.add(target);
      const ancestor = target.parentElement?.closest(selector);
      if (ancestor) found.add(ancestor);
    }
    return found;
  }

  function outermost(nodes) {
    const connected = new Set();
    for (const node of nodes) if (node.isConnected) connected.add(node);
    const out = [];
    for (const node of connected) {
      let ancestor = node.parentElement;
      let nested = false;
      while (ancestor) {
        if (connected.has(ancestor)) { nested = true; break; }
        ancestor = ancestor.parentElement;
      }
      if (!nested) out.push(node);
    }
    return out;
  }

  // A link that holds only a picture does not tell whose name this is: it can
  // be the badge of an account the author is affiliated with.
  function handleWithin(container) {
    for (const link of container.querySelectorAll('a[href^="/"]')) {
      const match = (link.getAttribute('href') || '').match(/^\/([A-Za-z0-9_]{1,15})$/);
      if (match && link.textContent.trim()) return match[1].toLowerCase();
    }
    for (const span of container.querySelectorAll('span')) {
      const match = span.textContent.trim().match(/^@([A-Za-z0-9_]{1,15})$/);
      if (match) return match[1].toLowerCase();
    }
    return null;
  }

  // Emoji in names are images, so their alt text counts as text.
  const textOf = element => (element.textContent + [...element.querySelectorAll('img[alt]')].map(image => image.alt).join('')).trim();
  // A @handle has no emoji, and a profile picture's alt text is the @handle:
  // handles are matched on plain text, so a picture is never taken for one.
  const handleText = element => element.textContent.trim();

  // The display name is the first text block that is not the @handle.
  function nameElement(container) {
    for (const candidate of container.querySelectorAll('div[dir], h1[dir], h2[dir]')) {
      if (candidate.closest('.tabcloser-controls')) continue;
      const text = textOf(candidate);
      if (text && !text.startsWith('@') && text !== '·') return candidate;
    }
    return null;
  }

  function profileHandle() {
    const segment = location.pathname.split('/')[1] || '';
    return handlePattern.test(segment) ? segment.toLowerCase() : null;
  }

  // The part of a profile's header that holds its name and @handle.
  function profileNameBlock() {
    const name = document.querySelector('main h1, [data-testid="UserName"]');
    const known = name?.closest(nameContainerSelector);
    if (known) return known;
    let block = name?.parentElement;
    for (let depth = 0; block && depth < 5; depth += 1, block = block.parentElement) {
      if (block.matches('article, [role="article"], main, body') || block.querySelector(postTextSelector)) return null;
      if ([...block.querySelectorAll('[dir="ltr"]')].some(node => /^@[A-Za-z0-9_]{1,15}$/.test(handleText(node)))) return block;
    }
    return null;
  }

  // Whose profile is on the page. X can change the address before it fills the
  // header with the next account's name and bio: the @handle there tells.
  function shownProfile() {
    const header = profileNameBlock();
    return (header && handleWithin(header)) || profileHandle();
  }

  // Hides an element and puts the alias in its place, in X's own font (the
  // inserted span would otherwise inherit the browser's default serif).
  function showAlias(target, handle) {
    const computed = getComputedStyle(target);
    const alias = document.createElement('span');
    alias.className = 'tabcloser-alias';
    alias.title = 'Name hidden by Custos';
    alias.textContent = aliasFor(handle);
    for (const property of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'color']) {
      alias.style[property] = computed[property];
    }
    target.dataset.tabcloserAliasFor = handle;
    target.dataset.tabcloserHide = 'name';
    target.insertAdjacentElement('beforebegin', alias);
    marked.add(alias);
    marked.add(target);
  }

  function hideFor(element, what, handle) {
    element.dataset.tabcloserHide = what;
    element.dataset.tabcloserAliasFor = handle;
    marked.add(element);
  }

  function restoreName(name) {
    delete name.dataset.tabcloserHide;
    delete name.dataset.tabcloserAliasFor;
  }

  function nameApplies(handle) {
    return config.names && flaggedHandles.has(handle);
  }

  function collapseApplies(article, handle) {
    const pageStatusId = statusIdFromHref(location.pathname);
    return config.collapse && !!pageStatusId && flaggedHandles.has(handle) && statusIdFor(article) !== pageStatusId;
  }

  function uncollapse(article) {
    article.removeAttribute('data-tabcloser-collapsed');
    [...article.children].find(child => child.classList.contains('tabcloser-collapsed-reply'))?.remove();
  }

  // X reuses elements for other accounts: a mark only stays while the element
  // still belongs to the account it was made for.
  function ownerMatches(node, handle) {
    if (node.matches('a')) return (node.getAttribute('href') || '').toLowerCase() === '/' + handle;
    if (node.matches('article')) return authorHandle(node) === handle;
    // A bio, and a name outside any name block (the top bar's), belong to the
    // profile on the page, or to the hover card they are in.
    const container = node.closest(node.dataset.tabcloserHide === 'bio' ? '[data-testid="HoverCard"]' : nameContainerSelector);
    const current = container ? handleWithin(container) : shownProfile();
    return !current || current === handle;
  }

  // Undoes anything that no longer applies, walking only Custos's own marks.
  function cleanup() {
    for (const node of [...marked]) {
      if (!node.isConnected) { marked.delete(node); continue; }
      const handle = node.dataset.tabcloserAliasFor || node.getAttribute('data-tabcloser-collapsed');
      if (node.classList.contains('tabcloser-alias')) {
        const name = node.nextElementSibling;
        const nameHandle = name?.dataset.tabcloserAliasFor;
        // X can redraw a name's attributes (its hover underline does): an
        // alias whose name still applies hides it again instead of leaving.
        if (name && nameHandle && name.dataset.tabcloserHide !== 'name' && nameApplies(nameHandle) && ownerMatches(name, nameHandle)) {
          name.dataset.tabcloserHide = 'name';
        }
        if (name?.dataset.tabcloserHide !== 'name' || !nameApplies(nameHandle) || !ownerMatches(name, nameHandle)) {
          node.remove();
          marked.delete(node);
        } else if (node.textContent !== aliasFor(nameHandle)) {
          node.textContent = aliasFor(nameHandle);
        }
      } else if (node.dataset.tabcloserHide === 'name') {
        if (!node.previousElementSibling?.classList.contains('tabcloser-alias') || !nameApplies(handle) || !ownerMatches(node, handle)) {
          restoreName(node);
          marked.delete(node);
        }
      } else if (node.dataset.tabcloserHide === 'handle' || node.dataset.tabcloserHide === 'bio') {
        if (!nameApplies(handle) || !ownerMatches(node, handle)) {
          if (node.previousElementSibling?.classList.contains('tabcloser-bio-notice')) node.previousElementSibling.remove();
          delete node.dataset.tabcloserHide;
          delete node.dataset.tabcloserAliasFor;
          marked.delete(node);
        }
      } else if (node.hasAttribute('data-tabcloser-collapsed')) {
        if (!collapseApplies(node, handle) || !ownerMatches(node, handle)) {
          uncollapse(node);
          marked.delete(node);
        } else {
          const text = [...node.children].find(child => child.classList.contains('tabcloser-collapsed-reply'))?.querySelector('.tabcloser-collapsed-text');
          if (text) renderCollapsedText(text, handle);
        }
      }
    }
  }

  // Markup without test IDs: a name block is the nearest ancestor of a
  // flagged account's @handle (a few levels up, never a whole post) that also
  // holds a display name.
  function nameBlocksByHandle(target) {
    const blocks = new Set();
    for (const node of within(target, '[dir="ltr"]')) {
      if (node.closest(nameContainerSelector) || extensionOwnedElement(node)) continue;
      const match = handleText(node).match(/^@([A-Za-z0-9_]{1,15})$/);
      if (!match || !nameApplies(match[1].toLowerCase())) continue;
      let current = node.parentElement;
      for (let depth = 0; current && depth < 5; depth += 1, current = current.parentElement) {
        if (current.matches('article, [role="article"], [role="link"], main, body') || current.querySelector(postTextSelector)) break;
        if (nameElement(current)) {
          current.setAttribute('data-tabcloser-name-block', '');
          blocks.add(current);
          break;
        }
      }
    }
    return blocks;
  }

  function applyNamesWithin(target) {
    for (const container of new Set([...within(target, nameContainerSelector), ...nameBlocksByHandle(target)])) {
      if (extensionOwnedElement(container)) continue;
      const handle = handleWithin(container);
      if (!nameApplies(handle)) continue;
      const name = nameElement(container);
      if (name && name.dataset.tabcloserHide !== 'name') showAlias(name, handle);
      // Handles of adult accounts are often explicit too, so they go as well.
      for (const node of container.querySelectorAll('div[dir], span')) {
        if (!node.closest('[data-tabcloser-hide="handle"], .tabcloser-alias') && handleText(node).toLowerCase() === '@' + handle) {
          hideFor(node, 'handle', handle);
        }
      }
    }
    // Mentions and "Replying to @handle" links read as the alias.
    for (const link of within(target, 'a[href^="/"]')) {
      if (link.dataset.tabcloserHide === 'name' || link.closest(nameContainerSelector + ', .tabcloser-controls')) continue;
      const handle = (link.getAttribute('href') || '').match(/^\/([A-Za-z0-9_]{1,15})$/)?.[1].toLowerCase();
      if (nameApplies(handle) && handleText(link).toLowerCase() === '@' + handle) showAlias(link, handle);
    }
  }

  // On a flagged profile: the sticky top bar repeats the display name, and
  // the bio and website are often the most explicit text on the page. Only
  // flagged profile pages pay for this, so it may look at the whole page.
  function applyProfilePage() {
    const pageHandle = profileHandle();
    if (!nameApplies(pageHandle) && !document.querySelector('[data-testid="HoverCard"]')) return;
    if (nameApplies(pageHandle)) {
      // X may have filled the former profile's header with this one's. That
      // changes no more than texts, which are not watched.
      const header = profileNameBlock();
      if (header) applyNamesWithin(header);
      const names = new Set([...marked].filter(node => node.dataset.tabcloserHide === 'name' &&
        node.dataset.tabcloserAliasFor === pageHandle && !node.matches('a')).map(textOf).filter(Boolean));
      for (const heading of document.querySelectorAll('h2[role="heading"]')) {
        const child = heading.children.length === 1 ? heading.firstElementChild : null;
        if (child && !heading.closest(nameContainerSelector) && names.has(textOf(child))) showAlias(child, pageHandle);
      }
      // Late-2026 client: the top bar repeats the name above the first post.
      const main = document.querySelector('main');
      const firstPost = main?.querySelector('article, [role="article"]');
      for (const candidate of main ? main.querySelectorAll('div[dir="auto"]') : []) {
        if (firstPost && (firstPost.compareDocumentPosition(candidate) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
        if (candidate.dataset.tabcloserHide || candidate.closest(nameContainerSelector + ', a, [data-tabcloser-hide]')) continue;
        if (candidate.children.length <= 1 && names.has(textOf(candidate))) showAlias(candidate, pageHandle);
      }
    }
    const bios = [...document.querySelectorAll('[data-testid="UserDescription"], [data-testid="UserUrl"]')];
    if (!bios.length && nameApplies(pageHandle)) bios.push(...profileHeaderBios(pageHandle));
    for (const bio of bios) {
      const card = bio.closest('[data-testid="HoverCard"]');
      const owner = card ? handleWithin(card) : pageHandle;
      if (bio.dataset.tabcloserHide === 'bio' || !nameApplies(owner)) continue;
      hideFor(bio, 'bio', owner);
      if (bio.matches('[data-testid="UserDescription"], div[dir]')) {
        const notice = document.createElement('div');
        notice.className = 'tabcloser-controls tabcloser-bio-notice';
        notice.textContent = 'Bio hidden by Custos';
        bio.insertAdjacentElement('beforebegin', notice);
      }
    }
  }

  // Profile tabs are titled "Name (@handle) / X"; both parts are replaced, and
  // the original title is restored if name hiding is turned off on the same page.
  function applyTitle() {
    const match = document.title.match(/^(\(\d+\+?\) )?(.+) \(@([A-Za-z0-9_]{1,15})\) \/ X$/);
    if (match) {
      if (!config.names || !flaggedHandle(match[3])) {
        if (savedTitle?.path === location.pathname) savedTitle = null;
        return;
      }
      savedTitle = { path: location.pathname, title: document.title, handle: match[3].toLowerCase() };
      document.title = (match[1] || '') + aliasFor(match[3]) + ' / X';
      return;
    }
    if (savedTitle && savedTitle.path === location.pathname) {
      if (!config.names || !flaggedHandle(savedTitle.handle)) {
        const original = savedTitle.title;
        savedTitle = null;
        document.title = original;
      } else {
        const origMatch = savedTitle.title.match(/^(\(\d+\+?\) )?(.+) \(@([A-Za-z0-9_]{1,15})\) \/ X$/);
        if (origMatch) document.title = (origMatch[1] || '') + aliasFor(origMatch[3]) + ' / X';
      }
    }
  }

  // Late-2026 client profile header: the bio is the dir=auto block of the
  // header that holds the name (h1) and the following count; the website is
  // its external link. On phones, X sends signed-out visitors of the two counts
  // to its app, with the same path inside a longer address.
  function profileHeaderBios(handle) {
    const name = document.querySelector('main h1');
    let header = name?.parentElement;
    for (let depth = 0; header && depth < 8; depth += 1, header = header.parentElement) {
      if (header.querySelector('a[href*="/' + handle + '/following" i], a[href*="/' + handle + '/verified_followers" i]')) break;
      if (header.matches('main, body')) return [];
    }
    if (!header || header.matches('main, body')) return [];
    const bios = [...header.querySelectorAll('div[dir="auto"]')].filter(node => !node.closest('a, ' + nameContainerSelector) &&
      !node.querySelector('h1') && textOf(node) && !textOf(node).startsWith('@'));
    const links = [...header.querySelectorAll('a[target="_blank"][href^="http"]')];
    return [...bios, ...links];
  }

  // The post's own author: the earlier client's User-Name block, the
  // late-2026 client's "<id>-author" block, or the first profile link of the
  // post itself (never one in "reposted by" context or a quoted post).
  function authorHandle(article) {
    const own = node => tweetLayerFor(node, article) === article;
    const author = [...article.querySelectorAll('[data-testid="User-Name"], [id$="-author"]')].find(own);
    if (author) return handleWithin(author);
    for (const link of article.querySelectorAll('a[href^="/"]')) {
      if (!own(link) || link.closest('[id$="-social"], [data-testid="socialContext"]')) continue;
      const match = (link.getAttribute('href') || '').match(/^\/([A-Za-z0-9_]{1,15})$/);
      if (match) return match[1].toLowerCase();
    }
    return null;
  }

  // A blurred picture or banner never opens in X's viewer, where it would be
  // shown large. X acts when the pointer goes down, so presses stop as well.
  function blurredPictureLink(target) {
    const link = target instanceof Element ? target.closest('a[href]') : null;
    if (!link || !/^\/[A-Za-z0-9_]{1,15}\/(?:header_)?photo$/i.test(link.getAttribute('href') || '')) return null;
    return [link, ...link.querySelectorAll('img, [data-testid^="UserAvatar-Container-"]')]
      .some(element => getComputedStyle(element).filter.includes('blur(')) ? link : null;
  }

  function keepPictureShut(event) {
    if (config.images === 'off' || !blurredPictureLink(event.target)) return;
    if (['click', 'auxclick', 'dblclick'].includes(event.type)) event.preventDefault();
    event.stopImmediatePropagation();
    event.stopPropagation();
  }
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend']) {
    window.addEventListener(type, keepPictureShut, { capture: true, passive: true });
  }
  for (const type of ['click', 'auxclick', 'dblclick']) window.addEventListener(type, keepPictureShut, true);

  function isolate(element) {
    for (const type of ['click', 'auxclick', 'dblclick', 'keydown', 'keyup', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend']) {
      element.addEventListener(type, event => {
        // The notice lives inside X's clickable post: never open the reply.
        if (['click', 'auxclick', 'dblclick'].includes(type)) event.preventDefault();
        event.stopPropagation();
      });
    }
  }

  function renderCollapsedText(text, handle) {
    if (config.names) {
      // Name replacement hides the real @handle everywhere, this line included.
      const label = config.alias === 'plain' ? 'Reply from a hidden account' : 'Reply from ' + aliasFor(handle);
      if (text.textContent !== label || text.children.length) text.textContent = label;
    } else {
      const expected = 'Reply from a hidden account @' + handle;
      if (text.textContent === expected && text.querySelector('.tabcloser-collapsed-handle')) return;
      text.textContent = 'Reply from a hidden account ';
      const at = document.createElement('span');
      at.className = 'tabcloser-collapsed-handle';
      at.textContent = '@' + handle;
      text.appendChild(at);
    }
  }

  function collapsedNotice(article, handle) {
    const notice = document.createElement('div');
    notice.className = 'tabcloser-controls tabcloser-collapsed-reply';
    notice.setAttribute('role', 'group');
    notice.setAttribute('aria-label', 'Reply from a hidden account');
    const text = document.createElement('span');
    text.className = 'tabcloser-collapsed-text';
    renderCollapsedText(text, handle);
    // No one-click reveal: "Show…" explains and offers the metered hold.
    const show = document.createElement('button');
    show.type = 'button';
    show.textContent = 'Show…';
    show.addEventListener('click', () => globalThis.TabCloserXInteractions?.openPanel(article));
    notice.append(text, show);
    isolate(notice);
    return notice;
  }

  // Replies on a conversation page fold into one line; the focal post and
  // every post outside conversations stay as X shows them.
  function applyCollapseWithin(target) {
    if (!statusIdFromHref(location.pathname)) return;
    for (const article of within(target, 'article')) {
      // A quoted post (a nested article) folds with the reply, never alone.
      if (article.hasAttribute('data-tabcloser-collapsed') || article.parentElement?.closest('article')) continue;
      const handle = authorHandle(article);
      if (!collapseApplies(article, handle)) continue;
      article.setAttribute('data-tabcloser-collapsed', handle);
      article.prepend(collapsedNotice(article, handle));
      marked.add(article);
    }
  }

  function refresh() {
    refreshTimer = null;
    if (config.images !== 'off' && !styledOwnHandle && ownHandle()) buildStyle();
    const full = fullScan || location.pathname !== scannedPath;
    const targets = full ? [document] : outermost(pendingScan);
    fullScan = false;
    scannedPath = location.pathname;
    pendingScan.clear();
    if (marked.size) cleanup();
    // Names and collapse only ever apply to flagged accounts: with none seen,
    // there is nothing to scan.
    if (flaggedHandles.size && (config.names || config.collapse)) {
      for (const target of targets) {
        if (config.names) applyNamesWithin(target);
        if (config.collapse) applyCollapseWithin(target);
      }
      if (config.names) applyProfilePage();
    }
    if (full || titleChanged) applyTitle();
    titleChanged = false;
  }

  function flushRefresh() {
    refreshQueued = false;
    if (refreshTimer != null) { clearTimeout(refreshTimer); refreshTimer = null; }
    lastRefreshAt = typeof performance === 'object' ? performance.now() : Date.now();
    refresh();
  }

  // Leading-edge microtask flush hides newly mounted names/replies before the
  // browser paints the frame (0 ms lag), while still coalescing rapid mutation
  // bursts to at most once per 50 ms.
  function schedule(immediate = false) {
    const now = typeof performance === 'object' ? performance.now() : Date.now();
    if (immediate || now - lastRefreshAt >= 50) {
      if (!refreshQueued) {
        refreshQueued = true;
        queueMicrotask(flushRefresh);
      }
      return;
    }
    if (refreshTimer == null) {
      refreshTimer = setTimeout(flushRefresh, Math.max(16, Math.ceil(50 - (now - lastRefreshAt))));
    }
  }

  function remember(account) {
    if (!account || typeof account.handle !== 'string' || !handlePattern.test(account.handle)) return;
    const handle = account.handle.toLowerCase();
    const previous = accounts.get(handle);
    accounts.delete(handle);
    accounts.set(handle, {
      id: typeof account.id === 'string' && /^\d{1,30}$/.test(account.id) ? account.id : previous?.id ?? null,
      handle,
      flagged: account.flagged === true || previous?.flagged === true,
      marker: account.marker === true || previous?.marker === true,
      following: typeof account.following === 'boolean' ? account.following : previous?.following ?? null,
      avatarKey: /^\/profile_images\/\d+\/$/.test(account.avatarKey || '') ? account.avatarKey : previous?.avatarKey ?? null,
      bannerKey: /^\/profile_banners\/\d+\/$/.test(account.bannerKey || '') ? account.bannerKey : previous?.bannerKey ?? null,
    });
    while (accounts.size > maxAccounts) accounts.delete(accounts.keys().next().value);
  }

  function explain(root) {
    if (!(root instanceof Element) || !root.hasAttribute('data-tabcloser-collapsed')) return null;
    const handle = root.getAttribute('data-tabcloser-collapsed');
    const who = config.names ? (config.alias === 'plain' ? 'this account' : aliasFor(handle)) : '@' + handle;
    const reason = accountFor(handle)?.flagged
      ? 'X marks ' + who + ' as an account that posts sensitive media.'
      : 'The name or bio of ' + who + ' contains an explicit marker such as 18+, NSFW, or an OnlyFans link.';
    return { kind: 'Flagged account', text: reason + ' Your settings collapse replies from flagged accounts. The flag lasts only for this page session and is never saved.' };
  }

  browser.runtime.onMessage.addListener(message => {
    if (message?.type === 'xProtectionChanged') {
      config = normalize(message.xProtection?.profile);
      updateFlaggedHandles();
      fullScan = true;
      if (styleTimer != null) { clearTimeout(styleTimer); styleTimer = null; }
      buildStyle();
      refresh();
    }
    if (message?.type === 'xSensitiveMediaMetadata') applyMetadata(message.metadata);
  });
  function applyMetadata(metadata) {
    if (typeof metadata?.viewerHandle === 'string' && handlePattern.test(metadata.viewerHandle) &&
        viewerHandle !== metadata.viewerHandle.toLowerCase()) {
      viewerHandle = metadata.viewerHandle.toLowerCase();
      if (config.images !== 'off') buildStyle();
    }
    if (Array.isArray(metadata?.accounts) && metadata.accounts.length) {
      let hadFlaggedChange = false;
      for (const account of metadata.accounts) {
        const before = accounts.get(typeof account?.handle === 'string' ? account.handle.toLowerCase() : '');
        remember(account);
        const after = accounts.get(typeof account?.handle === 'string' ? account.handle.toLowerCase() : '');
        if (after && flagged(after) && (!before || !flagged(before) || before.avatarKey !== after.avatarKey || before.bannerKey !== after.bannerKey)) {
          hadFlaggedChange = true;
        }
      }
      const handlesChanged = updateFlaggedHandles();
      // Blur newly flagged accounts immediately (0 ms) instead of debouncing;
      // only coalesce bulk unflagged account updates.
      if (hadFlaggedChange || handlesChanged) {
        if (styleTimer != null) { clearTimeout(styleTimer); styleTimer = null; }
        buildStyle();
      } else if (config.images === 'everyone') {
        scheduleStyleBuild();
      }
      if (handlesChanged) schedule(true);
    }
  }
  // Server-rendered page data comes back as a reply to the coordinator
  // (x-protection-v2.js), which hands it on through this list.
  if (typeof TabCloserXMetadataSinks !== 'undefined') TabCloserXMetadataSinks.push(applyMetadata);

  new MutationObserver(mutations => {
    const names = (config.names || config.collapse) && (flaggedHandles.size || marked.size);
    const ownPending = config.images !== 'off' && !styledOwnHandle;
    if (!names && !ownPending) return;
    for (const mutation of mutations) {
      if (mutation.target.nodeName === 'TITLE') { titleChanged = true; continue; }
      if (mutation.type === 'attributes') {
        // A changed profile link means the element now shows another account.
        if (!extensionOwnedElement(mutation.target)) {
          pendingScan.add(mutation.target.closest(nameContainerSelector) || mutation.target.closest('article') || mutation.target);
        }
        continue;
      }
      for (const node of mutation.addedNodes) {
        if (node instanceof Element && !extensionOwnedElement(node)) pendingScan.add(node);
      }
    }
    if (pendingScan.size || titleChanged) schedule();
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });

  globalThis.TabCloserXProfile = {
    explain,
    collapsed: root => root instanceof Element && root.hasAttribute('data-tabcloser-collapsed'),
  };

  // After an update of Custos, X tabs that stayed open still have the marks of
  // this script's former run, which nobody looks after any more. The accounts it
  // had flagged are read back from them, and then they are made anew.
  function takeOverPage() {
    const former = document.getElementById(style.id);
    const hidden = [...document.querySelectorAll('[data-tabcloser-hide]')];
    const collapsed = [...document.querySelectorAll('[data-tabcloser-collapsed]')];
    const handles = [...hidden.map(node => node.dataset.tabcloserAliasFor), ...collapsed.map(node => node.dataset.tabcloserCollapsed)];
    const rules = former?.textContent || '';
    // Where every picture is blurred, the rules name the accounts that are not.
    if (!rules.includes(allAvatars[0]) && !rules.includes(allBanners[0])) {
      for (const [, handle] of rules.matchAll(/(?:Container-|href="\/)(\w+)/g)) handles.push(handle);
    }
    for (const handle of handles) remember({ handle, flagged: true });
    former?.remove();
    document.querySelectorAll('.tabcloser-alias, .tabcloser-bio-notice').forEach(node => node.remove());
    hidden.forEach(restoreName);
    collapsed.forEach(uncollapse);
  }

  browser.storage.local.get('xProtection')
    .then(data => { config = normalize(data.xProtection?.profile); takeOverPage(); updateFlaggedHandles(); buildStyle(); refresh(); })
    .catch(() => buildStyle());
})();
