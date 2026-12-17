// User-facing controls are separate from classifier verdicts. A reveal only
// changes presentation; it never marks media safe or resumes video playback.
(() => {
  let snapshot = { posts: [], media: [], revealDailySec: 0, locked: false };
  let posts = new Set(), texts = new Set(), media = new Set(), mediaPosts = new Set(), hiddenPosts = new Set();
  // "Not sensitive" marks by media key: active ones release their image;
  // pending ones show when they take effect.
  let safeActive = new Map(), safePending = new Map();
  let contextTarget = null, panel = null, panelRoot = null, allowanceText = null, holdButton = null, meter = null;
  let holding = false, requestGeneration = 0, lease = null, revealTimer = null, refreshTimer = null;
  let allowanceTimer = null;
  let forgetBack = null;
  let revealStarted = 0, revealDuration = 0, revealPage = '';
  const marked = new Set();
  const manualRoots = new Set();
  const manualTexts = new Map(); // each with its notice, once it has one
  const send = message => browser.runtime.sendMessage(message);
  const seconds = ms => ms > 0 && ms < 100 ? '<0.1' : (Math.max(0, ms || 0) / 1000).toFixed(1);
  // Post text: the outermost postTextSelector match (x-protection-v2.js).
  const isPostText = node => !!node?.matches?.(postTextSelector) && !node.parentElement?.closest(postTextSelector);
  const textHidden = root => isPostText(root) && (posts.has(statusIdFor(root)) || texts.has(statusIdFor(root)));
  // Media keys are "<post>|<media URL>"; the URL part is compared normalized,
  // so keys saved with an image extension still match the page's media.
  const canonicalKey = key => {
    const split = typeof key === 'string' ? key.indexOf('|') : -1;
    if (split < 0) return key;
    const url = key.slice(split + 1);
    return key.slice(0, split + 1) + (TabCloserXMetadata.normalizeMediaUrl(url) || url);
  };

  // A player that X has given no poster yet could be any video of its post: it
  // is hidden like the one that was hidden by hand there, until it has one.
  function manuallyHidden(root) {
    const postId = statusIdFor(root);
    if (textHidden(root) || posts.has(postId)) return true;
    if (!media.size) return false;
    const key = stableMediaVerificationKey(root);
    return key ? media.has(key) : mediaPosts.has(postId) && TabCloserXCoordinator.isVideoRoot(root);
  }
  // The mark of this media, if it has one that covers it: a mark made when its
  // thumbnail passed for a photo does not cover the video.
  function markFor(root, marks) {
    const mark = marks.get(stableMediaVerificationKey(root));
    return mark && (mark.video || !TabCloserXCoordinator.isVideoRoot(root)) ? mark : null;
  }
  function markedNotSensitive(root) {
    return safeActive.size > 0 && !!markFor(root, safeActive);
  }
  function button(label, action) {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    if (action) element.addEventListener('click', action);
    return element;
  }
  function isolateControls(element) {
    // X's late-2026 client also acts on mouse and touch presses.
    for (const type of ['click', 'auxclick', 'dblclick', 'keydown', 'keyup', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend']) {
      element.addEventListener(type, event => {
        // Media controls can live inside X's photo link. Cancel its default
        // navigation and stop the event before reaching X's delegated handlers.
        if (['click', 'auxclick', 'dblclick'].includes(type)) event.preventDefault();
        event.stopPropagation();
      });
    }
  }
  // The reason section of "Why hidden?": a short kind label plus the detail.
  function explanation(root) {
    if (textHidden(root)) return { kind: 'Hidden by you', text: 'You chose to hide this post’s text. The choice is saved on this device.' };
    const profile = globalThis.TabCloserXProfile?.explain?.(root);
    if (profile) return profile;
    const reason = root.dataset.tabcloserMediaReason;
    if (reason === 'manual') return { kind: 'Hidden by you', text: 'You chose to hide this image or video. The choice is saved on this device.' };
    if (reason === 'group') return { kind: 'Same post', text: 'Another image or video in this post was hidden, and “Hide all of a post’s media when one is hidden” is on.' };
    if (reason === 'metadata') {
      const origin = TabCloserXCoordinator.labelOriginFor(root);
      if (origin === 'account') return { kind: 'X account warning', text: 'X flagged an account that posted or supplied this media. The account warning can arrive separately from the post.' };
      if (origin === 'source') return { kind: 'Shared media', text: 'An X warning applies to the original post that supplied this media.' };
      return { kind: 'X label', text: 'X supplied a sensitive-content label or warning for this media, post, or author. Labels come from X or the poster and can be wrong.' };
    }
    if (reason !== 'visual') return { kind: 'Could not check', text: 'The media could not be checked (' + (reason || 'unknown error') + '). It stays covered while Custos retries when possible.' };
    const decision = TabCloserXCoordinator.decisionFor(root);
    if (!decision) return { kind: 'On-device classifier', text: 'The on-device model flagged this media during an earlier check in this page. Models can make mistakes.' };
    let text = 'The on-device model flagged the ' + decision.source + '.';
    if (Number.isFinite(decision.adultScore)) text += ' Score ' + decision.adultScore.toFixed(2) + ', cutoff ' + decision.threshold.toFixed(2) + ' (' + decision.sensitivity + ').';
    if (decision.frames?.length) {
      const looks = decision.frames.map(frame => Math.round(frame.t) + 's ' + frame.full.toFixed(2) +
        (frame.crop == null ? '' : ' (center ' + frame.crop.toFixed(2) + ')'));
      if (Number.isFinite(decision.thumbnailScore)) looks.unshift('thumbnail ' + decision.thumbnailScore.toFixed(2));
      text += ' Checked: ' + looks.join(', ') + '.';
      if (decision.sensitivity === 'lenient') text += ' In Lenient, two of these must reach the cutoff.';
    }
    if (decision.fallback) text += ' ' + decision.fallback + '; the thumbnail was used as a fallback.';
    return { kind: 'On-device classifier', text: text + ' Scores are model signals, not certainty. Harmless media can be flagged.' };
  }
  function decorate(root, state, reason) {
    if (state !== 'protected') return;
    if (reason === 'manual') manualRoots.add(root);
    const overlay = overlayFor(root);
    if (!overlay || overlay.querySelector('.tabcloser-controls')) return;
    const tools = document.createElement('div');
    tools.className = 'tabcloser-controls tabcloser-media-actions';
    isolateControls(tools);
    tools.appendChild(button('Why hidden?', () => openPanel(root)));
    overlay.appendChild(tools);
    if (lease) paintReveal();
  }
  function closePanel() {
    stopReveal();
    clearInterval(allowanceTimer); allowanceTimer = null;
    forgetBack?.(); forgetBack = null;
    const previousRoot = panelRoot;
    panel?.remove(); panel = null; panelRoot = null; holdButton = null; allowanceText = null; meter = null;
    // Return keyboard focus to the control that opened the panel without
    // scrolling the page back to it: the reader may have moved on.
    const collapsedButton = previousRoot?.querySelector?.(':scope > .tabcloser-collapsed-reply button');
    const opener = manualTexts.get(previousRoot)?.querySelector('button') ||
      collapsedButton ||
      overlayFor(previousRoot || document.documentElement)?.querySelector('button');
    opener?.focus({ preventScroll: true });
  }
  function panelSection(...children) {
    const section = document.createElement('div');
    section.className = 'tabcloser-panel-section';
    section.append(...children);
    return section;
  }
  function paragraph(text, className) {
    const element = document.createElement('p');
    if (className) element.className = className;
    element.textContent = text;
    return element;
  }
  function messagePanel(text, title = 'Custos', kind = '') {
    closePanel();
    panel = document.createElement('section');
    panel.className = 'tabcloser-controls tabcloser-control-panel';
    isolateControls(panel);
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', title);
    const head = document.createElement('header');
    head.className = 'tabcloser-panel-head';
    const heading = document.createElement('strong');
    heading.textContent = title;
    head.append(heading, button('Close', closePanel));
    const label = kind ? paragraph(kind, 'tabcloser-kind') : null;
    panel.append(head, panelSection(...[label, paragraph(text)].filter(Boolean)));
    document.documentElement.appendChild(panel);
    forgetBack = closeOnBack(closePanel);
    panel.querySelector('button').focus({ preventScroll: true });
  }
  const perPostSec = source => source?.revealPerPostSec || (source?.postLimitMs ? source.postLimitMs / 1000 : 3);
  function renderAllowance(result, root) {
    const available = Math.floor(Math.min(result.dailyMs || 0, result.postMs || 0));
    allowanceText.textContent = result.revealDailySec <= 0
      ? 'Temporary reveals are off. Set a daily allowance in Custos settings.'
      : result.dailyMs < 1
        ? 'Daily allowance used up. Reveals return at local midnight.'
        : result.postMs < 1
          ? 'This post has used its ' + perPostSec(result) + ' seconds today. It can be revealed again after local midnight.'
          : seconds(available) + ' s left for this post · ' + seconds(result.dailyMs) + ' s left today · resets at local midnight';
    meter.style.width = (result.revealDailySec > 0 ? Math.min(100, (available / (result.postLimitMs || 3000)) * 100) : 0) + '%';
    holdButton.disabled = !statusIdFor(root) || result.revealDailySec <= 0 || available < 1;
  }
  async function updateAllowance(root) {
    const target = panel;
    const result = await send({ type: 'xControlGet', postId: statusIdFor(root) }).catch(() => null);
    if (target !== panel || !result?.ok || lease || holding) return;
    // Keep daily mark quota fresh across local midnight while the tab stays open.
    if (typeof result.safeMarksLeft === 'number') snapshot.safeMarksLeft = result.safeMarksLeft;
    if (typeof result.safeMarksPerDay === 'number') snapshot.safeMarksPerDay = result.safeMarksPerDay;
    if (Array.isArray(result.safeMarks)) snapshot.safeMarks = result.safeMarks;
    renderAllowance(result, root);
  }
  // Move only this strip. Scrolling a slide into view could scroll the page
  // too, and activating a photo link would leave the current reveal.
  function stepCarousel(strip, direction) {
    const view = strip.getBoundingClientRect();
    const center = view.left + view.width / 2;
    let step = Infinity;
    for (const slide of strip.children) {
      const rect = slide.getBoundingClientRect();
      const distance = direction * (rect.left + rect.width / 2 - center);
      if (rect.width && distance > 1) step = Math.min(step, distance);
    }
    if (Number.isFinite(step)) strip.scrollBy({ left: direction * step, behavior: 'instant' });
  }

  function openPanel(root) {
    const reason = explanation(root);
    messagePanel(reason.text, 'Why hidden?', reason.kind);
    panelRoot = root;
    const heading = document.createElement('h4');
    heading.textContent = 'Temporary reveal';
    const details = paragraph('Hold the button to show this post’s hidden media and text for up to ' + perPostSec(snapshot) + ' seconds a day. Videos stay paused. Let go or leave this tab to hide it again.', 'tabcloser-control-note');
    const strip = root.closest('.snap-x');
    if (strip && strip.scrollWidth > strip.clientWidth) {
      details.append(' Use the left and right arrow keys to change slides while holding.');
    }
    const track = document.createElement('div');
    track.className = 'tabcloser-meter';
    track.setAttribute('aria-hidden', 'true');
    meter = document.createElement('div');
    meter.style.width = '0%';
    track.appendChild(meter);
    allowanceText = paragraph('Checking allowance…', 'tabcloser-allowance');
    holdButton = button('Hold to reveal');
    holdButton.className = 'tabcloser-hold';
    holdButton.disabled = true;
    holdButton.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      event.preventDefault();
      holdButton.focus({ preventScroll: true });
      startReveal(root);
    });
    holdButton.addEventListener('pointerleave', stopReveal);
    // The browser answers a finger held still with its menu and text selection
    // after half a second, which would end the reveal.
    holdButton.addEventListener('touchstart', event => event.preventDefault(), { passive: false });
    holdButton.addEventListener('keydown', event => {
      if (strip && (event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !event.altKey && !event.metaKey && !event.ctrlKey) {
        if (!strip.contains(root) || strip.scrollWidth <= strip.clientWidth) return;
        event.preventDefault();
        stepCarousel(strip, event.key === 'ArrowLeft' ? -1 : 1);
        return;
      }
      if (![' ', 'Enter'].includes(event.key)) return;
      event.preventDefault();
      if (!event.repeat) startReveal(root);
    });
    holdButton.addEventListener('keyup', event => { if ([' ', 'Enter'].includes(event.key)) stopReveal(); });
    holdButton.addEventListener('blur', stopReveal);
    const reveal = panelSection(heading, details, track, allowanceText, holdButton);
    panel.appendChild(reveal);
    const markSection = notSensitiveSection(root);
    if (markSection) panel.appendChild(markSection);
    if (manuallyHidden(root)) {
      const scope = posts.has(statusIdFor(root)) ? 'post' : textHidden(root) ? 'text' : 'media';
      const key = scope !== 'media' ? statusIdFor(root) : stableMediaVerificationKey(root);
      const undo = button('Remove manual hide', async () => {
        const result = await send({ type: 'xControlRemove', scope, key }).catch(() => null);
        if (result?.ok) { applySnapshot(result); closePanel(); }
        else allowanceText.textContent = result?.error || 'Unable to remove this hide.';
      });
      undo.className = 'tabcloser-secondary';
      undo.disabled = snapshot.locked;
      undo.title = snapshot.locked ? 'X protection is locked' : '';
      reveal.appendChild(undo);
    }
    updateAllowance(root);
    allowanceTimer = setInterval(() => { if (!lease && !holding && panelRoot === root) updateAllowance(root); }, 1000);
  }
  // "Not sensitive" marks are offered only for an image, video, or GIF the
  // classifier hid. A mark takes effect a day later and only for borderline
  // detections; the background re-checks the media before accepting it.
  function notSensitiveSection(root) {
    if (manuallyHidden(root) || root.dataset.tabcloserMediaReason !== 'visual') return null;
    const decision = TabCloserXCoordinator.decisionFor(root);
    const key = stableMediaVerificationKey(root);
    const video = TabCloserXCoordinator.isVideoRoot(root);
    const noun = video ? 'video' : 'image';
    const markUrl = mediaElementsWithin(root, 'video').map(item => item.poster).find(Boolean) ||
      sourceValues(root).find(value => value && !value.startsWith('blob:'));
    if (!key || !markUrl || !/^https:\/\/pbs\.twimg\.com\//.test(markUrl)) return null;
    // An image hidden only by its post's video verdict is released through
    // that video's mark.
    if (!video && decision && decision.source !== 'image') return null;
    const heading = document.createElement('h4');
    heading.textContent = 'Not sensitive?';
    const status = paragraph('', 'tabcloser-control-note');
    status.setAttribute('role', 'status');
    const section = panelSection(heading, status);
    const pendingAt = markFor(root, safePending)?.activeAt;
    if (pendingAt) {
      status.textContent = 'Marked not sensitive. It will show from ' + formatLockDate(pendingAt) + '.';
      const cancel = button('Cancel mark', async () => {
        const result = await send({ type: 'xControlUnmarkSafe', key }).catch(() => null);
        if (result?.ok) applySnapshot(result);
        else status.textContent = result?.error || 'Unable to cancel the mark.';
      });
      cancel.className = 'tabcloser-secondary';
      section.appendChild(cancel);
      return section;
    }
    if (!(snapshot.safeMarksPerDay > 0)) {
      status.textContent = snapshot.allowanceLocked
        ? '“Not sensitive” marks are off, and a lock keeps them off' + (snapshot.allowanceLockUntil ? ' until ' + formatLockDate(snapshot.allowanceLockUntil) : '') + '.'
        : 'If this ' + noun + ' is harmless, you can turn on “Not sensitive” marks in Custos settings. A mark takes effect a day later.';
      return section;
    }
    if (!video && decision?.scores && !TabCloserXVerdict.markEligible(decision.scores)) {
      status.textContent = 'This detection is too confident to mark as not sensitive.';
      return section;
    }
    const left = snapshot.safeMarksLeft || 0;
    if (left <= 0) {
      status.textContent = 'No “Not sensitive” marks left today.';
      return section;
    }
    status.textContent = 'If the classifier got this wrong, mark it. Custos checks the ' + noun + ' again; it stays hidden for 24 hours, then shows on this device. ' +
      left + ' of ' + snapshot.safeMarksPerDay + ' marks left today.';
    const mark = button('Mark not sensitive…');
    mark.className = 'tabcloser-secondary';
    mark.addEventListener('click', async () => {
      // Two steps, like "Unblock now": the first click only asks.
      if (mark.dataset.confirm !== 'yes') {
        mark.dataset.confirm = 'yes';
        mark.textContent = 'Confirm: show it in 24 hours';
        return;
      }
      mark.disabled = true;
      status.textContent = 'Checking the ' + noun + ' again…';
      // The background samples the video file itself, so it needs its address.
      const videoSource = video ? await directVideoSourceForRoot(root, false).catch(() => null) : null;
      const result = await send({ type: 'xControlMarkSafe', key, url: markUrl, video, videoSource }).catch(() => null);
      if (result?.ok) {
        applySnapshot(result);
        messagePanel('Marked not sensitive. This ' + noun + ' will show from ' + formatLockDate(result.activeAt) +
          '. Undo it in “Why hidden?” or in Custos settings.', 'Custos');
        return;
      }
      if (!mark.isConnected) return;
      status.textContent = result?.error || 'Unable to save the mark.';
      mark.remove();
    });
    section.appendChild(mark);
    return section;
  }
  async function startReveal(root) {
    if (!holdButton || holdButton.disabled || holding || lease || document.visibilityState !== 'visible' || !document.hasFocus() || !root.isConnected || (root.dataset.tabcloserMediaState !== 'protected' && !textHidden(root) && !globalThis.TabCloserXProfile?.collapsed(root))) return;
    holding = true;
    const generation = ++requestGeneration;
    const page = location.href;
    const result = await send({ type: 'xControlRevealStart', postId: statusIdFor(root) }).catch(() => null);
    if (!result?.ok) {
      if (generation === requestGeneration) {
        holding = false;
        if (allowanceText && Number.isFinite(result?.dailyMs)) renderAllowance(result, root);
        else if (allowanceText) allowanceText.textContent = result?.error || 'Unable to start reveal.';
      }
      return;
    }
    if (!holding || generation !== requestGeneration || !root.isConnected || page !== location.href || document.visibilityState !== 'visible' || !document.hasFocus()) {
      holding = false;
      send({ type: 'xControlRevealEnd', token: result.token, postId: result.postId }).catch(() => {});
      return;
    }
    lease = result;
    // The background measures the reveal too. Neither goes by the time of day.
    revealDuration = result.durationMs;
    revealStarted = performance.now();
    revealPage = page;
    closeLightbox();
    if (revealDuration <= 0) { stopReveal(); return; }
    panel?.setAttribute('data-tabcloser-revealing', '');
    paintReveal();
    const postCapMs = result.postLimitMs || perPostSec(snapshot) * 1000;
    revealTimer = setInterval(() => {
      const rem = remainingReveal();
      if (!panelRoot?.isConnected || statusIdFor(panelRoot) !== lease?.postId || revealPage !== location.href || document.visibilityState !== 'visible' || !document.hasFocus() || rem <= 0) {
        stopReveal(); return;
      }
      if (allowanceText) allowanceText.textContent = 'Visible for ' + seconds(rem) + 's more';
      if (meter) meter.style.width = Math.min(100, (rem / postCapMs) * 100) + '%';
    }, 40);
  }
  function remainingReveal() {
    return lease ? Math.max(0, revealDuration - (performance.now() - revealStarted)) : 0;
  }
  function mark(element, attribute) {
    if (!element || element.hasAttribute(attribute)) return;
    element.style.setProperty('--tabcloser-peek-ms', remainingReveal() + 'ms');
    element.setAttribute(attribute, '');
    marked.add(element);
  }
  function paintReveal() {
    if (!lease || remainingReveal() <= 0) return;
    document.querySelectorAll('[data-tabcloser-media-state="protected"]').forEach(root => {
      if (statusIdFor(root) !== lease.postId) return;
      mark(root, 'data-tabcloser-revealed');
      mark(overlayFor(root), 'data-tabcloser-overlay-revealed');
      for (const player of mediaPlayersWithin(root)) blockMediaPlayback(player);
    });
    // A collapsed reply from a flagged account unfolds for the same lease.
    document.querySelectorAll('article[data-tabcloser-collapsed], [role="article"][data-tabcloser-collapsed]').forEach(article => {
      if (statusIdFor(article) === lease.postId) mark(article, 'data-tabcloser-collapse-revealed');
    });
    document.querySelectorAll('[data-tabcloser-hidden-text], .tabcloser-quote, .tabcloser-manual-text-notice').forEach(node => {
      if (statusIdFor(node) === lease.postId) mark(node, node.hasAttribute('data-tabcloser-hidden-text') ? 'data-tabcloser-text-revealed' : 'data-tabcloser-quote-revealed');
    });
  }
  function stopReveal() {
    holding = false; requestGeneration += 1;
    clearInterval(revealTimer); revealTimer = null;
    panel?.removeAttribute('data-tabcloser-revealing');
    for (const node of marked) {
      for (const name of ['data-tabcloser-revealed', 'data-tabcloser-overlay-revealed', 'data-tabcloser-text-revealed', 'data-tabcloser-quote-revealed', 'data-tabcloser-collapse-revealed']) node.removeAttribute(name);
      node.style.removeProperty('--tabcloser-peek-ms');
    }
    marked.clear();
    const previous = lease; lease = null;
    if (previous) send({ type: 'xControlRevealEnd', token: previous.token, postId: previous.postId })
      .catch(() => {}).finally(() => { if (panelRoot) updateAllowance(panelRoot); });
  }
  // Elements X added since the last refresh. A full refresh (new choices,
  // settings change) scans the document; otherwise only these are scanned.
  const pendingScan = new Set();
  let fullScan = true;
  function scanTargets() {
    if (fullScan) return [document];
    const connected = new Set();
    for (const node of pendingScan) if (node.isConnected) connected.add(node);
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
  // Whatever is hidden by hand belongs to a post, and statusIdFor goes by links,
  // wrappers, and the page's address. Where whole posts are added or changed, and
  // none of them is one of those, nothing needs a closer look. The rest, such as
  // the cells of a grid, gets one: there the link can be beside what was added.
  const namesPost = '[href*="/status/"], [data-href*="/status/"]';
  function mayHoldHidden(target) {
    const isHidden = address => !!address && hiddenPosts.has(statusIdFromHref(address));
    if (isHidden(location.pathname)) return true;
    let whole = null;
    for (let post = target.closest?.('article, [role="article"]'); post; post = post.parentElement?.closest('article, [role="article"]')) whole = post;
    if (!whole && !target.querySelector('article, [role="article"]')) return true;
    whole ??= target;
    const names = [...whole.querySelectorAll(namesPost)];
    for (let around = whole.closest?.(namesPost); around; around = around.parentElement?.closest(namesPost)) names.push(around);
    return names.some(element => isHidden(element.getAttribute('href')) || isHidden(element.getAttribute('data-href')));
  }
  function textsWithin(target) {
    const found = new Set(target.querySelectorAll ? [...target.querySelectorAll(postTextSelector)].filter(isPostText) : []);
    let own = target instanceof Element ? target.closest(postTextSelector) : null;
    while (own?.parentElement?.closest(postTextSelector)) own = own.parentElement.closest(postTextSelector);
    if (own) found.add(own);
    return found;
  }
  // Text and, with protection off, media that were hidden by hand are hidden
  // before they are painted. Their notices can wait for the refresh, and with
  // protection on the media is covered along with the rest.
  const needsManualCover = root => manuallyHidden(root) && (root.dataset.tabcloserMediaReason !== 'manual' || !overlayFor(root));
  function hideText(text) {
    text.dataset.tabcloserManualText = '';
    text.setAttribute('data-tabcloser-hidden-text', '');
    if (!manualTexts.has(text)) manualTexts.set(text, null);
  }
  function hideAtOnce(target) {
    if (!target.isConnected || !mayHoldHidden(target)) return;
    if (posts.size || texts.size) {
      for (const text of textsWithin(target)) if (textHidden(text)) hideText(text);
    }
    if ((posts.size || media.size) && document.documentElement.dataset.tabcloserXProtection === 'off') {
      for (const root of candidateRootsWithin(target)) if (needsManualCover(root)) setRootState(root, 'protected', 'manual');
    }
  }
  function refresh() {
    fullScan = true;
    runRefresh();
  }
  function runRefresh() {
    refreshTimer = null;
    const targets = scanTargets().filter(mayHoldHidden);
    const full = fullScan;
    fullScan = false;
    pendingScan.clear();
    for (const [text, notice] of manualTexts) {
      if (!text.isConnected || !textHidden(text)) {
        notice?.remove(); manualTexts.delete(text);
        delete text.dataset.tabcloserManualText;
        if (text.dataset.tabcloserQuoted !== 'yes') text.removeAttribute('data-tabcloser-hidden-text');
      }
    }
    if (posts.size || texts.size) {
      for (const text of targets.flatMap(target => [...textsWithin(target)])) {
        if (!textHidden(text)) continue;
        hideText(text);
        if (manualTexts.get(text)?.isConnected) continue;
        const notice = document.createElement('div');
        notice.className = 'tabcloser-controls tabcloser-manual-text-notice';
        notice.append('Text hidden by you. ', button('Why hidden?', () => openPanel(text)));
        isolateControls(notice);
        text.insertAdjacentElement('afterend', notice);
        manualTexts.set(text, notice);
      }
    }
    for (const root of [...manualRoots]) {
      if (!root.isConnected || !manuallyHidden(root)) {
        manualRoots.delete(root);
        if (root.isConnected) {
          setRootState(root, 'safe', 'manual-removed');
          delete root.dataset.tabcloserMediaState;
          delete root.dataset.tabcloserMediaReason;
          TabCloserXCoordinator.invalidate(root);
          discoverWithin(root);
        }
      }
    }
    if (posts.size || media.size) {
      const roots = new Set(targets.flatMap(target => candidateRootsWithin(target)));
      for (const root of roots) {
        if (!manuallyHidden(root)) continue;
        manualRoots.add(root);
        if (needsManualCover(root)) setRootState(root, 'protected', 'manual');
      }
    }
    // The coordinator decorates covers as it draws them; a full pass is only
    // a safety net for covers drawn before this script was ready.
    if (full) document.querySelectorAll('[data-tabcloser-media-state="protected"]').forEach(root => decorate(root, 'protected'));
    if (lease) {
      if (!panelRoot?.isConnected || revealPage !== location.href) stopReveal();
      else paintReveal();
    }
  }
  function applySnapshot(next) {
    stopReveal();
    if (panelRoot) closePanel();
    snapshot = next;
    setTrustedNow(next.trustedNow);
    posts = new Set(next.posts || []); texts = new Set(next.texts || []); media = new Set((next.media || []).map(canonicalKey));
    mediaPosts = new Set([...media].map(key => key.split('|')[0]));
    hiddenPosts = new Set([...posts, ...texts, ...mediaPosts]);
    const previousActive = safeActive;
    const marks = Array.isArray(next.safeMarks) ? next.safeMarks : [];
    safeActive = new Map(marks.filter(mark => mark.active).map(mark => [canonicalKey(mark.key), mark]));
    safePending = new Map(marks.filter(mark => !mark.active).map(mark => [canonicalKey(mark.key), mark]));
    refresh();
    refreshMarked(previousActive);
  }
  // Marks that just took effect or were removed. The cover stays up, as a
  // pending check, until the new verdict arrives.
  function refreshMarked(previousActive) {
    const changes = new Map();
    for (const [key, mark] of safeActive) if (!previousActive.has(key)) changes.set(key, { active: true, video: mark.video === true });
    for (const [key, mark] of previousActive) if (!safeActive.has(key)) changes.set(key, { active: false, video: mark.video === true });
    if (changes.size) TabCloserXCoordinator.marksChanged(changes);
  }
  document.addEventListener('contextmenu', event => {
    // Opening a context menu during a keyboard hold must end the reveal so the
    // revealed image cannot be saved or opened in a new tab.
    if (lease || holding) stopReveal();
    contextTarget = event.target instanceof Element ? event.target : event.target?.parentElement || null;
  }, true);
  document.addEventListener('pointerup', stopReveal, true);
  document.addEventListener('pointercancel', stopReveal, true);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'visible') stopReveal(); });
  window.addEventListener('blur', stopReveal);
  window.addEventListener('pagehide', stopReveal);
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && panel) { event.preventDefault(); closePanel(); } }, true);
  // What was right-clicked. With Shift held the browser shows its own menu, also
  // where X would show another (over a video), and tells the page nothing.
  function clickedElement({ targetElementId }) {
    const told = Number.isInteger(targetElementId) && browser.menus;
    const element = told ? browser.menus.getTargetElement(targetElementId) : contextTarget;
    return element?.isConnected ? element : null;
  }
  // Which manual hides make sense for what was right-clicked: none for media
  // that is already covered, or for post text that is already hidden or
  // replaced by a quote.
  function contextMenuState(message) {
    const target = clickedElement(message);
    const root = target && mediaRootAt(target);
    const media = !!root && !!stableMediaVerificationKey(root) && root.dataset.tabcloserMediaState !== 'protected';
    const article = target?.closest('article, [role="article"]');
    const statusId = target && statusIdFor(target);
    const texts = article && statusId ? [...article.querySelectorAll(postTextSelector)].filter(text => isPostText(text) && statusIdFor(text) === statusId) : [];
    const text = texts.some(item => !textHidden(item) && item.dataset.tabcloserQuoted !== 'yes' && !item.hasAttribute('data-tabcloser-hidden-text'));
    return { media, text };
  }
  browser.runtime.onMessage.addListener(message => {
    if (message?.type === 'xContextMenuState') return Promise.resolve(contextMenuState(message));
    if (message?.type === 'xControlsChanged') applySnapshot(message.snapshot);
    if (message?.type === 'xManualHideSelection') {
      const target = clickedElement(message);
      contextTarget = null;
      if (!target) { messagePanel('Right-click a post or its media first.'); return; }
      const root = mediaRootAt(target);
      const key = message.scope === 'text' ? statusIdFor(target) : root && stableMediaVerificationKey(root);
      if (!key || (message.scope === 'text' && !target.closest('article, [role="article"]'))) {
        messagePanel('Choose a post, image, or video with a stable X link. Avatars and profile banners are not supported by manual hiding yet.'); return;
      }
      send({ type: 'xControlHide', scope: message.scope, key }).then(result => {
        if (result?.ok) { applySnapshot(result); messagePanel('Saved. This ' + (message.scope === 'text' ? 'post’s text' : 'image or video') + ' will stay hidden. Manage manual hides in Custos settings.'); }
        else messagePanel(result?.error || 'Unable to save the manual hide.');
      }).catch(() => messagePanel('Unable to save the manual hide.'));
    }
  });
  new MutationObserver(mutations => {
    if (!posts.size && !texts.size && !media.size && !lease) return;
    let relevant = false;
    const changed = new Set();
    for (const mutation of mutations) {
      if (extensionOwnedElement(mutation.target)) continue;
      relevant = true;
      // A changed src/href can change a media identity; added nodes may be
      // new posts. Text-only churn (counters, times) needs no scan.
      // A changed link can mean X reused this post's element for another
      // post, and what is added to one can split the cell of the media beside
      // it: rescan the whole post, including its text.
      const nodes = mutation.type === 'attributes' ? [mutation.target] : mutation.addedNodes;
      for (const node of nodes) if (node instanceof Element && !extensionOwnedElement(node)) changed.add(node.closest('article, [role="article"]') || node);
    }
    if (!relevant) return;
    for (const target of changed) {
      hideAtOnce(target);
      pendingScan.add(target);
    }
    if (lease && (!panelRoot?.isConnected || statusIdFor(panelRoot) !== lease.postId || revealPage !== location.href)) stopReveal();
    if (refreshTimer == null && (pendingScan.size || lease)) refreshTimer = setTimeout(runRefresh, 50);
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset', 'poster', 'href'] });
  globalThis.TabCloserXInteractions = { manuallyHidden, markedNotSensitive, decorate, refresh, stopReveal, openPanel };
  send({ type: 'xControlGet' }).then(result => { if (result?.ok) applySnapshot(result); else refresh(); }).catch(() => refresh());
})();
