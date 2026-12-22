(function initXMetadata(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.TabCloserXMetadata = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createXMetadata() {
  // X's data names an image with its file extension (".../media/abc.jpg")
  // while its pages ask for the same file by format (".../media/abc?format=jpg"),
  // so the extension is dropped on X's image host to give both one key.
  const imageExtension = /\.(?:jpe?g|png|webp|gif)$/i;
  function normalizeMediaUrl(value) {
    try {
      const url = new URL(value);
      const path = url.hostname === 'pbs.twimg.com' ? url.pathname.replace(imageExtension, '') : url.pathname;
      return url.origin + path;
    } catch {
      return null;
    }
  }

  // X's client of late 2026 writes this field with underscores.
  const visibilityResults = node => node.media_visibility_results ?? node.mediaVisibilityResults;

  function containsAgeVerificationPrompt(value, depth = 0, seen = new Set()) {
    if (!value || typeof value !== 'object' || depth > 8 || seen.has(value)) return false;
    seen.add(value);
    if (value.interstitial_action === 'AgeVerificationPrompt') return true;
    return Object.values(value).some(child => containsAgeVerificationPrompt(child, depth + 1, seen));
  }

  function containsSensitivityMarker(value, depth = 0, seen = new Set()) {
    if (!value || typeof value !== 'object' || depth > 8 || seen.has(value)) return false;
    seen.add(value);
    // A re-shared video ("From …") names the account it came from; that
    // account's own flag counts the same as the poster's.
    if (hasDirectSensitivityMarker(value) || hasSensitiveProfileInterstitial(value) ||
        value.interstitial_action === 'AgeVerificationPrompt') return true;
    return Object.values(value).some(child => containsSensitivityMarker(child, depth + 1, seen));
  }

  function tweetIdFromNode(node) {
    const legacy = node?.legacy && typeof node.legacy === 'object' ? node.legacy : node;
    const value = node?.rest_id || legacy?.id_str || node?.id_str;
    return value == null ? null : String(value);
  }

  function authorResultFromTweetNode(node) {
    return node?.core?.user_results?.result ||
      node?.author_results?.result ||
      node?.user_results?.result;
  }

  function authorIdFromTweetNode(node) {
    const legacy = node?.legacy && typeof node.legacy === 'object' ? node.legacy : node;
    const userResult = authorResultFromTweetNode(node);
    const value = legacy?.user_id_str ||
      node?.user_id_str ||
      userResult?.rest_id ||
      userResult?.legacy?.id_str;
    return value == null ? null : String(value);
  }

  const hasMediaFile = item => !!item && typeof item === 'object' &&
    (typeof item.media_url_https === 'string' || typeof item.media_url === 'string' || !!item.video_info);

  // X has kept a post's media in several places: legacy.extended_entities
  // (the old web client), and media_entities2 beside a stub legacy.entities
  // list that holds only links (the client X shipped in late 2026). The first
  // list whose items carry media files wins; any other "media" array of the
  // post with media files is a fallback for the next rename.
  function mediaFromTweetNode(node) {
    if (!node || typeof node !== 'object') return undefined;
    const legacy = node.legacy && typeof node.legacy === 'object' ? node.legacy : node;
    const lists = [
      legacy.extended_entities?.media, node.media_entities2, node.media_entities,
      legacy.media_entities2, node.extended_entities?.media, legacy.entities?.media, node.entities?.media,
    ];
    let firstList;
    for (let i = 0; i < lists.length; i += 1) {
      const list = lists[i];
      if (!Array.isArray(list)) continue;
      if (!firstList) firstList = list;
      if (list.some(hasMediaFile)) return list;
    }
    for (const key in node) {
      const value = node[key];
      if (Array.isArray(value) && /media/i.test(key) && value.some(hasMediaFile)) return value;
    }
    return firstList;
  }

  function isTweetNode(node, media, pairedTweet = false) {
    const legacy = node?.legacy && typeof node.legacy === 'object' ? node.legacy : node;
    return pairedTweet ||
      Array.isArray(media) ||
      /^Tweet/.test(node?.__typename || '') ||
      !!node?.core?.user_results ||
      legacy?.conversation_id_str != null ||
      legacy?.full_text != null;
  }

  function authorHasSensitivityMarker(node) {
    return userIsFlagged(authorResultFromTweetNode(node));
  }

  // X stamps accounts that habitually post mature media with a profile-level
  // interstitial. Unlike mediaVisibilityResults, this is author account state,
  // not per-viewer visibility, so it survives VPN exit regions that omit the
  // per-tweet interstitial metadata.
  function hasSensitiveProfileInterstitial(value) {
    return !!value && typeof value === 'object' &&
      typeof value.profile_interstitial_type === 'string' &&
      /sensitive/i.test(value.profile_interstitial_type);
  }

  // An account's own flags: on the user object itself, in its legacy block
  // (the old web client), or in profile_metadata (the late-2026 client).
  function userIsFlagged(user) {
    if (!user || typeof user !== 'object') return false;
    const places = [user, user.legacy, user.profile_metadata, user.profile_interstitial]
      .filter(place => place && typeof place === 'object');
    return places.some(place => hasDirectSensitivityMarker(place) || hasSensitiveProfileInterstitial(place));
  }

  // X has named the per-media warning sensitive_media_warning and
  // ext_sensitive_media_warning; any truthy *sensitive_media_warning counts.
  function hasDirectSensitivityMarker(value) {
    if (!value || typeof value !== 'object') return false;
    if (value.possibly_sensitive === true || !!value.sensitive_media_warning) return true;
    for (const key in value) {
      if (key.endsWith('sensitive_media_warning') && value[key]) return true;
    }
    return false;
  }

  const diagnosticKeyPattern = /sensitive|adult|nudity|visibility|interstitial|limited|withheld|restriction|tombstone/i;

  function summarizeDiagnosticValue(value) {
    if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
    // Only enum-like tokens are copied; free text (which could quote a post
    // or a username) is reduced to its length.
    if (typeof value === 'string') return /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : 'string(' + value.length + ')';
    if (Array.isArray(value)) return 'array(' + value.length + ')';
    return 'object(' + Object.keys(value).slice(0, 10).join(',') + ')';
  }

  // Privacy-preserving diagnostics: report only structural tweet IDs, type
  // names, media counts, and fields whose names indicate visibility/safety.
  // Never include post text, usernames, or raw media URLs.
  function summarizeSensitivitySignals(payload, targetTweetId = null) {
    const candidates = [];
    const fields = [];
    const seen = new Set();
    const target = targetTweetId == null ? null : String(targetTweetId);

    function inspect(node, path = '$', depth = 0) {
      if (!node || typeof node !== 'object' || depth > 12 || seen.has(node)) return;
      seen.add(node);
      const legacy = node.legacy && typeof node.legacy === 'object' ? node.legacy : node;
      const id = node.rest_id || legacy.id_str || node.id_str;
      const media = mediaFromTweetNode(node);
      if (id && (!target || String(id) === target) && candidates.length < 20) {
        const authorResult = authorResultFromTweetNode(node);
        const authorLegacy = authorResult?.legacy && typeof authorResult.legacy === 'object'
          ? authorResult.legacy
          : authorResult;
        candidates.push({
          id: String(id),
          typename: typeof node.__typename === 'string' ? node.__typename : null,
          mediaCount: Array.isArray(media) ? media.length : 0,
          possiblySensitive: legacy.possibly_sensitive ?? node.possibly_sensitive ?? null,
          hasSensitiveWarning: !!(legacy.sensitive_media_warning || node.sensitive_media_warning),
          authorId: authorIdFromTweetNode(node),
          authorPossiblySensitive: authorResult?.possibly_sensitive ?? authorLegacy?.possibly_sensitive ?? null,
          authorProfileInterstitialType: authorResult?.profile_metadata?.profile_interstitial_type ??
            authorLegacy?.profile_interstitial_type ?? null,
          authorHasSensitiveWarning: !!authorLegacy?.sensitive_media_warning,
        });
      }

      for (const [key, child] of Object.entries(node)) {
        const childPath = path + '.' + key;
        if (diagnosticKeyPattern.test(key) && fields.length < 40) {
          fields.push({ path: childPath, key, value: summarizeDiagnosticValue(child) });
        }
        if (child && typeof child === 'object') inspect(child, childPath, depth + 1);
      }
    }

    inspect(payload);
    return {
      targetTweetId: target,
      topLevelKeys: payload && typeof payload === 'object' ? Object.keys(payload).slice(0, 20) : [],
      candidates,
      fields,
    };
  }

  // Explicit self-descriptions that adult accounts advertise in a name or bio.
  // Opt-in, and only ever combined with X's own account flag in the UI.
  const explicitMarkerPattern = /🔞|\bnsfw\b|\bonlyfans\b|\bfansly\b|(?:^|[^\d])18\s?\+/iu;
  const explicitLinkHostPattern = /(?:^|\.)(?:onlyfans\.com|fansly\.com)$/i;
  const handlePattern = /^[A-Za-z0-9_]{1,15}$/;

  // Profile pictures are matched across every X surface by their image path;
  // shared default avatars never identify an account.
  function profileImageKey(value) {
    try {
      const match = new URL(value).pathname.match(/^\/profile_images\/(\d+)\//);
      return match ? '/profile_images/' + match[1] + '/' : null;
    } catch {
      return null;
    }
  }

  function profileBannerKey(value) {
    try {
      const match = new URL(value).pathname.match(/^\/profile_banners\/(\d+)\//);
      return match ? '/profile_banners/' + match[1] + '/' : null;
    } catch {
      return null;
    }
  }

  function explicitLink(value) {
    try {
      return explicitLinkHostPattern.test(new URL(value).hostname);
    } catch {
      return false;
    }
  }

  function accountFromUser(node) {
    if (node.__typename && node.__typename !== 'User') return null;
    const legacy = node.legacy && typeof node.legacy === 'object' ? node.legacy : null;
    const core = node.core && typeof node.core === 'object' ? node.core : null;
    const handle = core?.screen_name ?? legacy?.screen_name;
    if (typeof handle !== 'string' || !handlePattern.test(handle)) return null;
    const id = node.rest_id ?? legacy?.id_str;
    const name = String(core?.name ?? legacy?.name ?? '');
    const bio = String(legacy?.description ?? node.profile_bio?.description ?? '');
    const entities = [legacy?.entities, node.profile_bio?.entities].filter(Boolean);
    const links = [legacy?.url, node.website?.url, node.website?.expanded_url,
      ...entities.flatMap(group => [...(group.url?.urls || []), ...(group.description?.urls || [])])]
      .map(link => (typeof link === 'string' ? link : link?.expanded_url))
      .filter(link => typeof link === 'string');
    const following = node.relationship_perspectives?.following ?? legacy?.following;
    return {
      id: id == null ? null : String(id),
      handle: handle.toLowerCase(),
      flagged: userIsFlagged(node),
      marker: explicitMarkerPattern.test(name + '\n' + bio) || links.some(explicitLink),
      following: typeof following === 'boolean' ? following : null,
      avatarKey: profileImageKey(node.avatar?.image_url ?? legacy?.profile_image_url_https),
      bannerKey: profileBannerKey(node.banner?.image_url ?? legacy?.profile_banner_url),
    };
  }

  // Account signals for profile protection. Names, bios, and links are only
  // read to compute the marker flag; they never leave this function.
  function extractAccounts(payload, limit = 2000) {
    const accounts = new Map();
    const seen = new Set();

    function inspect(node) {
      if (!node || typeof node !== 'object' || seen.has(node) || accounts.size >= limit) return;
      seen.add(node);
      const account = accountFromUser(node);
      if (account) {
        const previous = accounts.get(account.handle);
        accounts.set(account.handle, previous ? {
          id: previous.id ?? account.id,
          handle: account.handle,
          flagged: previous.flagged || account.flagged,
          marker: previous.marker || account.marker,
          following: previous.following ?? account.following,
          avatarKey: previous.avatarKey ?? account.avatarKey,
          bannerKey: previous.bannerKey ?? account.bannerKey,
        } : account);
      }
      for (const child of Object.values(node)) {
        if (child && typeof child === 'object') inspect(child);
      }
    }

    inspect(payload);
    return [...accounts.values()];
  }

  // The signed-in account, from a viewer query ({ data: { viewer…: … } }),
  // so finding it never depends on X's page markup.
  function extractViewerHandle(payload) {
    for (const container of [payload?.data, payload]) {
      if (!container || typeof container !== 'object' || Array.isArray(container)) continue;
      for (const [key, value] of Object.entries(container)) {
        if (!/^viewer/i.test(key) || !value || typeof value !== 'object') continue;
        const seen = new Set();
        let found = null;
        (function inspect(node, depth) {
          if (found || !node || typeof node !== 'object' || depth > 6 || seen.has(node)) return;
          seen.add(node);
          const account = accountFromUser(node);
          if (account) { found = account.handle; return; }
          for (const child of Object.values(node)) inspect(child, depth + 1);
        })(value, 0);
        if (found) return found;
      }
    }
    return null;
  }

  function extractAgeVerificationTweetIds(payload) {
    const tweetIds = new Set();
    const seen = new Set();

    function inspect(node) {
      if (!node || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);
      if (containsAgeVerificationPrompt(visibilityResults(node))) {
        const tweetId = tweetIdFromNode(node.tweet);
        if (tweetId) tweetIds.add(tweetId);
      }
      for (const child of Object.values(node)) {
        if (child && typeof child === 'object') inspect(child);
      }
    }

    inspect(payload);
    return [...tweetIds];
  }

  function variantRank(variant) {
    const bitrate = Number(variant?.bitrate);
    return Number.isFinite(bitrate) && bitrate >= 0 ? bitrate : Number.MAX_SAFE_INTEGER;
  }

  function isDirectMp4(variant) {
    if (!variant?.url || typeof variant.url !== 'string') return false;
    if (variant.content_type === 'video/mp4') return true;
    try {
      return new URL(variant.url).pathname.toLowerCase().endsWith('.mp4');
    } catch {
      return false;
    }
  }

  function collectNodeVideoSources(tweetId, media, selected, videosByTweet, byPoster) {
    for (let i = 0; i < media.length; i += 1) {
      const item = media[i];
      const variants = item?.video_info?.variants;
      if (!Array.isArray(variants) || !variants.length) continue;
      let best = null;
      for (let j = 0; j < variants.length; j += 1) {
        const variant = variants[j];
        if (!isDirectMp4(variant)) continue;
        const rank = variantRank(variant);
        if (!best || rank < best.rank) best = { rank, url: variant.url };
      }
      if (!best) continue;
      // Each video is identified by its poster, which the page shows too.
      const poster = normalizeMediaUrl(item.media_url_https || item.media_url || '');
      let tweetVideos = videosByTweet.get(tweetId);
      if (!tweetVideos) {
        tweetVideos = new Set();
        videosByTweet.set(tweetId, tweetVideos);
      }
      tweetVideos.add(poster || best.url);
      if (poster) byPoster[poster] = { url: best.url, tweetId };
      const previous = selected.get(tweetId);
      if (!previous || best.rank < previous.rank) selected.set(tweetId, best);
    }
  }

  function buildDirectVideoResult(selected, videosByTweet, byPoster) {
    // A tweet-level source is only safe for single-video posts: in a
    // multi-video post it would lend one video's frames to the other.
    const byTweet = {};
    for (const [tweetId, value] of selected) {
      if (videosByTweet.get(tweetId)?.size === 1) byTweet[tweetId] = value.url;
    }
    return { byTweet, byPoster };
  }

  function directVideoSources(payload) {
    const selected = new Map();
    const videosByTweet = new Map();
    const byPoster = {};
    const seen = new Set();

    function inspect(node) {
      if (!node || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          const child = node[i];
          if (child && typeof child === 'object') inspect(child);
        }
        return;
      }
      const tweetId = tweetIdFromNode(node);
      if (tweetId) {
        const media = mediaFromTweetNode(node);
        if (isTweetNode(node, media) && Array.isArray(media) && media.length) {
          collectNodeVideoSources(tweetId, media, selected, videosByTweet, byPoster);
        }
      }
      for (const key in node) {
        const child = node[key];
        if (child && typeof child === 'object') inspect(child);
      }
    }

    inspect(payload);
    return buildDirectVideoResult(selected, videosByTweet, byPoster);
  }

  function isUserNode(node, typename = typeof node?.__typename === 'string' ? node.__typename : '') {
    if (!node || typeof node !== 'object') return false;
    if (typename === 'User') return true;
    if (typename) return false;
    return !!(node.core?.screen_name || node.legacy?.screen_name || node.profile_metadata || node.profile_interstitial);
  }

  function userIdFromNode(node) {
    const value = node?.rest_id ?? node?.legacy?.id_str;
    return value == null ? null : String(value);
  }

  function mediaUrlsFromList(media) {
    const out = new Set();
    for (let i = 0; i < media.length; i += 1) {
      const item = media[i];
      for (const raw of [item?.media_url_https, item?.media_url, item?.video_info?.poster]) {
        const normalized = normalizeMediaUrl(raw);
        if (normalized) out.add(normalized);
      }
      const variants = item?.video_info?.variants;
      if (Array.isArray(variants)) {
        for (let j = 0; j < variants.length; j += 1) {
          const normalized = normalizeMediaUrl(variants[j]?.url);
          if (normalized) out.add(normalized);
        }
      }
    }
    return [...out];
  }

  function sourceRefsFromMedia(media) {
    const userIds = new Set();
    const statusIds = new Set();
    for (let i = 0; i < media.length; i += 1) {
      const item = media[i];
      if (!item || typeof item !== 'object') continue;
      const sourceStatus = item.source_status_id_str ?? item.additional_media_info?.source_status_id_str;
      if (sourceStatus != null && /^\d{5,30}$/.test(String(sourceStatus))) statusIds.add(String(sourceStatus));
      const sourceUser = item.source_user_results?.result ||
        item.additional_media_info?.source_user?.user_results?.result;
      const sourceUserId = sourceUser ? userIdFromNode(sourceUser) : null;
      if (sourceUserId) userIds.add(sourceUserId);
    }
    return { userIds: [...userIds], statusIds: [...statusIds] };
  }

  // Fused single-pass extractor for GraphQL and server-rendered payloads:
  // gathers sensitive labels, flagged author IDs, media-tweet attribution
  // links (for cross-response author/source correlation), direct video
  // sources, tweet counts, accounts, viewer handle, and optional
  // age-verification prompts in one traversal.
  function extractPayloadBundle(payload, {
    includeAccounts = false,
    includeAgeVerification = false,
    accountLimit = 2000,
    tweetLimit = 1000,
  } = {}) {
    const urls = new Set();
    const tweetIds = new Set();
    const flaggedAuthorIds = new Set();
    const pendingMediaTweets = [];
    const selectedVideos = new Map();
    const videosByTweet = new Map();
    const byPoster = {};
    const accounts = includeAccounts ? new Map() : null;
    const ageVerificationTweetIds = includeAgeVerification ? new Set() : null;
    const seen = new Set();
    let tweets = 0;

    function addUrl(value) {
      const normalized = normalizeMediaUrl(value);
      if (normalized) urls.add(normalized);
    }

    function inspect(node, inheritedSensitive = false, pairedTweet = false) {
      if (!node || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          const child = node[i];
          if (child && typeof child === 'object') inspect(child, false, false);
        }
        return;
      }

      const typename = typeof node.__typename === 'string' ? node.__typename : '';
      const legacy = node.legacy && typeof node.legacy === 'object' ? node.legacy : node;
      const tweetId = tweetIdFromNode(node);

      if (tweets < tweetLimit && typename.startsWith('Tweet') && (node.rest_id || node.legacy?.id_str)) {
        tweets += 1;
      }

      if (isUserNode(node, typename)) {
        const userId = userIdFromNode(node);
        if (userId && userIsFlagged(node)) flaggedAuthorIds.add(userId);
      }

      if (accounts && accounts.size < accountLimit && (!typename || typename === 'User') &&
          (node.core?.screen_name || node.legacy?.screen_name)) {
        const account = accountFromUser(node);
        if (account) {
          const previous = accounts.get(account.handle);
          accounts.set(account.handle, previous ? {
            id: previous.id ?? account.id,
            handle: account.handle,
            flagged: previous.flagged || account.flagged,
            marker: previous.marker || account.marker,
            following: previous.following ?? account.following,
            avatarKey: previous.avatarKey ?? account.avatarKey,
            bannerKey: previous.bannerKey ?? account.bannerKey,
          } : account);
        }
      }

      // Only scan media arrays on objects that could carry tweet/media metadata.
      const mayBeTweet = !!tweetId || pairedTweet || typename.startsWith('Tweet') ||
        !!node.media_entities2 || !!node.media_entities || !!legacy.extended_entities || !!legacy.entities;
      const media = mayBeTweet ? mediaFromTweetNode(node) : undefined;
      const hasMedia = Array.isArray(media) && media.length > 0;
      const tweetNode = isTweetNode(node, media, pairedTweet);

      if (tweetId && tweetNode && hasMedia) {
        collectNodeVideoSources(tweetId, media, selectedVideos, videosByTweet, byPoster);
      }

      if (tweetNode) {
        const authorSensitive = hasMedia && authorHasSensitivityMarker(node);
        const sensitive = inheritedSensitive ||
          hasDirectSensitivityMarker(node) ||
          hasDirectSensitivityMarker(legacy) ||
          authorSensitive ||
          (hasMedia && media.some(item => containsSensitivityMarker(item)));
        if (sensitive) {
          if (tweetId) tweetIds.add(tweetId);
          if (hasMedia) {
            for (const normalized of mediaUrlsFromList(media)) urls.add(normalized);
          }
        } else if (tweetId && hasMedia && pendingMediaTweets.length < 500) {
          const authorId = authorIdFromTweetNode(node);
          const { userIds, statusIds } = sourceRefsFromMedia(media);
          const authors = authorId ? [authorId, ...userIds.filter(id => id !== authorId)] : userIds;
          if (authors.length || statusIds.length) {
            pendingMediaTweets.push({
              id: tweetId,
              authors,
              sources: statusIds,
              urls: mediaUrlsFromList(media),
            });
          }
        }
      }

      // X's own blur over the media of the post inside this node.
      const mvr = visibilityResults(node);
      let pairedTweetSensitive = false;
      if (mvr && typeof mvr === 'object') {
        pairedTweetSensitive = !!mvr.blurred_image_interstitial || containsSensitivityMarker(mvr);
        if (ageVerificationTweetIds && containsAgeVerificationPrompt(mvr)) {
          const id = tweetIdFromNode(node.tweet);
          if (id) ageVerificationTweetIds.add(id);
        }
      }

      for (const key in node) {
        const child = node[key];
        if (child && typeof child === 'object') {
          if (key === 'tweet') inspect(child, pairedTweetSensitive, true);
          else inspect(child, false, false);
        }
      }
    }

    inspect(payload);

    // Resolve same-payload author flags and source-status labels onto media
    // tweets (e.g., when X sends profile_metadata on a User object elsewhere
    // in the response while omitting it on each tweet's slim user_results).
    let remaining = pendingMediaTweets;
    for (let pass = 0; pass < 3 && remaining.length; pass += 1) {
      let promoted = false;
      const next = [];
      for (let i = 0; i < remaining.length; i += 1) {
        const entry = remaining[i];
        if (tweetIds.has(entry.id)) continue;
        const matched = entry.authors.some(id => flaggedAuthorIds.has(id)) ||
          entry.sources.some(id => tweetIds.has(id));
        if (matched) {
          tweetIds.add(entry.id);
          for (let j = 0; j < entry.urls.length; j += 1) urls.add(entry.urls[j]);
          promoted = true;
        } else {
          next.push(entry);
        }
      }
      remaining = next;
      if (!promoted) break;
    }

    return {
      urls: [...urls],
      tweetIds: [...tweetIds],
      flaggedAuthorIds: [...flaggedAuthorIds],
      mediaTweets: remaining,
      videoSources: buildDirectVideoResult(selectedVideos, videosByTweet, byPoster),
      tweets,
      accounts: accounts ? [...accounts.values()] : [],
      viewerHandle: includeAccounts ? extractViewerHandle(payload) : null,
      ageVerificationTweetIds: ageVerificationTweetIds ? [...ageVerificationTweetIds] : [],
    };
  }

  function extractDirectVideoSources(payload) {
    return directVideoSources(payload).byTweet;
  }

  function extractDirectVideoSourcesByPoster(payload) {
    return directVideoSources(payload).byPoster;
  }

  function extractSensitiveMedia(payload) {
    const bundle = extractPayloadBundle(payload);
    return { urls: bundle.urls, tweetIds: bundle.tweetIds };
  }

  // A GraphQL response body: one JSON document, or incremental delivery
  // (@defer/@stream) as multipart/mixed parts or newline-delimited JSON.
  function parseGraphqlBody(text) {
    if (typeof text !== 'string') return [];
    const trimmed = text.trim();
    if (!trimmed) return [];
    try {
      return [JSON.parse(trimmed)];
    } catch {
      // Not a single document; try parts.
    }
    const payloads = [];
    for (const part of trimmed.split(/^--.*$/m)) {
      const headerEnd = part.search(/\r?\n\r?\n/);
      const body = (/^\s*[{[]/.test(part) || headerEnd < 0 ? part : part.slice(headerEnd)).trim();
      if (!body) continue;
      try {
        payloads.push(JSON.parse(body));
        continue;
      } catch {
        // Maybe one JSON document per line.
      }
      for (const line of body.split(/\r?\n/)) {
        if (!/^\s*[{[]/.test(line)) continue;
        try { payloads.push(JSON.parse(line)); } catch { /* not JSON */ }
      }
    }
    return payloads;
  }

  function unescapeJsString(raw) {
    return raw.replace(/\\(?:x([0-9a-fA-F]{2})|u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|(\r\n|[\s\S]))/g, (match, hex, point, unit, char) => {
      if (hex) return String.fromCharCode(parseInt(hex, 16));
      if (point) return String.fromCodePoint(Math.min(parseInt(point, 16), 0x10ffff));
      if (unit) return String.fromCharCode(parseInt(unit, 16));
      switch (char) {
        case 'n': return '\n';
        case 'r': return '\r';
        case 't': return '\t';
        case 'b': return '\b';
        case 'f': return '\f';
        case 'v': return '\v';
        case '0': return '\0';
        case '\r\n': case '\n': case '\r': case '\u2028': case '\u2029': return ''; // line continuations
        default: return char;
      }
    });
  }

  const maxEmbeddedScriptLength = 16 * 1024 * 1024;
  const embeddedStartPattern = /"\{\\"(?:data|errors)\\":/g;

  // Server-rendered X pages carry GraphQL results inside inline scripts, as
  // JSON held in a JavaScript string literal (the late-2026 client streams
  // them with seroval: value:"{\"data\":…}"). Any double-quoted literal whose
  // content is a GraphQL result counts, whatever surrounds it, so another
  // serializer still works; so does a script that is plain JSON.
  function extractEmbeddedPayloads(scriptText) {
    if (typeof scriptText !== 'string' || scriptText.length > maxEmbeddedScriptLength) return [];
    const payloads = [];
    const trimmed = scriptText.trim();
    if (/^\{[\s\S]*"(?:data|errors)"/.test(trimmed.slice(0, 200))) {
      try { payloads.push(JSON.parse(trimmed)); } catch { /* not plain JSON */ }
    }
    embeddedStartPattern.lastIndex = 0;
    let match;
    while ((match = embeddedStartPattern.exec(scriptText))) {
      const start = match.index + 1;
      let end = start;
      while (end < scriptText.length && scriptText[end] !== '"') end += scriptText[end] === '\\' ? 2 : 1;
      if (end >= scriptText.length) break;
      try {
        payloads.push(JSON.parse(unescapeJsString(scriptText.slice(start, end))));
      } catch {
        // A literal that only looked like a result.
      }
      embeddedStartPattern.lastIndex = end + 1;
    }
    return payloads;
  }

  // Whether a payload holds any posts at all; the background reports this so
  // a format change shows up as "posts arrived but none were recognized".
  function countTweets(payload, limit = 1000) {
    let count = 0;
    const seen = new Set();
    (function inspect(node) {
      if (!node || typeof node !== 'object' || seen.has(node) || count >= limit) return;
      seen.add(node);
      if (/^Tweet/.test(node.__typename || '') && (node.rest_id || node.legacy?.id_str)) count += 1;
      for (const child of Object.values(node)) if (child && typeof child === 'object') inspect(child);
    })(payload);
    return count;
  }

  return {
    containsSensitivityMarker,
    countTweets,
    extractEmbeddedPayloads,
    extractViewerHandle,
    parseGraphqlBody,
    userIsFlagged,
    extractAccounts,
    extractAgeVerificationTweetIds,
    extractDirectVideoSources,
    extractDirectVideoSourcesByPoster,
    extractPayloadBundle,
    directVideoSources,
    extractSensitiveMedia,
    normalizeMediaUrl,
    summarizeSensitivitySignals,
  };
});
