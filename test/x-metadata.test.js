const test = require('node:test');
const assert = require('node:assert/strict');
const {
  containsSensitivityMarker,
  extractDirectVideoSources,
  extractAgeVerificationTweetIds,
  extractSensitiveMedia,
  normalizeMediaUrl,
  summarizeSensitivitySignals,
} = require('../x-metadata.js');

test('extracts the lowest-bandwidth direct MP4 for an unlabeled VPN video', () => {
  const payload = {
    data: {
      result: {
        __typename: 'Tweet',
        rest_id: '2077422949787959667',
        legacy: {
          possibly_sensitive: false,
          extended_entities: {
            media: [{
              type: 'video',
              video_info: {
                variants: [
                  { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/amplify_video/207742/pl/master.m3u8' },
                  { bitrate: 2176000, content_type: 'video/mp4', url: 'https://video.twimg.com/amplify_video/207742/vid/high.mp4?tag=14' },
                  { bitrate: 256000, content_type: 'video/mp4', url: 'https://video.twimg.com/amplify_video/207742/vid/low.mp4?tag=14' },
                ],
              },
            }],
          },
        },
      },
    },
  };

  assert.deepEqual(extractDirectVideoSources(payload), {
    '2077422949787959667': 'https://video.twimg.com/amplify_video/207742/vid/low.mp4?tag=14',
  });
  assert.deepEqual(extractSensitiveMedia(payload), { urls: [], tweetIds: [] });
});

test('normalizes media URLs without transformation query strings', () => {
  assert.equal(normalizeMediaUrl('https://pbs.twimg.com/media/abc.jpg?format=webp&name=small'), 'https://pbs.twimg.com/media/abc');
  assert.equal(normalizeMediaUrl('not a URL'), null);
});

test('finds deeply nested sensitivity markers', () => {
  const value = { a: { b: { c: { d: { e: { possibly_sensitive: true } } } } } };
  assert.equal(containsSensitivityMarker(value), true);
});

test('extracts labeled tweet IDs and image/video URLs', () => {
  const payload = {
    data: {
      result: {
        rest_id: '123',
        legacy: {
          possibly_sensitive: true,
          extended_entities: {
            media: [{
              media_url_https: 'https://pbs.twimg.com/media/a.jpg?name=large',
              video_info: { variants: [{ url: 'https://video.twimg.com/ext_tw_video/a.mp4?tag=12' }] },
            }],
          },
        },
      },
    },
  };
  assert.deepEqual(extractSensitiveMedia(payload), {
    urls: ['https://pbs.twimg.com/media/a', 'https://video.twimg.com/ext_tw_video/a.mp4'],
    tweetIds: ['123'],
  });
});

test('does not label unrelated media from a sensitive sibling', () => {
  const payload = {
    items: [
      { rest_id: '1', legacy: { possibly_sensitive: true, entities: { media: [{ media_url_https: 'https://pbs.twimg.com/media/a.jpg' }] } } },
      { rest_id: '2', legacy: { possibly_sensitive: false, entities: { media: [{ media_url_https: 'https://pbs.twimg.com/media/b.jpg' }] } } },
    ],
  };
  assert.deepEqual(extractSensitiveMedia(payload), {
    urls: ['https://pbs.twimg.com/media/a'],
    tweetIds: ['1'],
  });
});

test('maps a VPN-stable sensitive author flag to the media tweet instead of emitting user IDs', () => {
  const payload = {
    data: {
      result: {
        __typename: 'Tweet',
        rest_id: '2077225687815950690',
        core: {
          user_results: {
            result: {
              __typename: 'User',
              rest_id: '2074572527796367360',
              legacy: { possibly_sensitive: true },
            },
          },
        },
        legacy: {
          possibly_sensitive: false,
          extended_entities: {
            media: [{ media_url_https: 'https://pbs.twimg.com/amplify_video_thumb/2077224740972863488/img/poster.jpg' }],
          },
        },
      },
      unrelated_user: {
        __typename: 'User',
        rest_id: '1169269936042205185',
        legacy: { possibly_sensitive: true },
      },
      text_only_tweet: {
        __typename: 'Tweet',
        rest_id: '2077225687815950691',
        core: {
          user_results: {
            result: {
              __typename: 'User',
              rest_id: '2074572527796367360',
              legacy: { possibly_sensitive: true },
            },
          },
        },
        legacy: {
          possibly_sensitive: false,
          full_text: 'A text-only post must not become sensitive media metadata.',
        },
      },
    },
  };

  assert.deepEqual(extractSensitiveMedia(payload), {
    urls: ['https://pbs.twimg.com/amplify_video_thumb/2077224740972863488/img/poster'],
    tweetIds: ['2077225687815950690'],
  });
});

test('a sensitive profile interstitial protects the author media tweet, other interstitials do not', () => {
  function payloadWithInterstitial(tweetId, interstitialType) {
    return {
      data: {
        result: {
          __typename: 'Tweet',
          rest_id: tweetId,
          core: {
            user_results: {
              result: {
                __typename: 'User',
                rest_id: '2074572527796367361',
                legacy: {
                  possibly_sensitive: false,
                  profile_interstitial_type: interstitialType,
                },
              },
            },
          },
          legacy: {
            possibly_sensitive: false,
            extended_entities: {
              media: [{ media_url_https: 'https://pbs.twimg.com/amplify_video_thumb/2077224740972863489/img/poster.jpg' }],
            },
          },
        },
      },
    };
  }

  assert.deepEqual(extractSensitiveMedia(payloadWithInterstitial('2077225687815950692', 'sensitive_media_warning')), {
    urls: ['https://pbs.twimg.com/amplify_video_thumb/2077224740972863489/img/poster'],
    tweetIds: ['2077225687815950692'],
  });
  assert.deepEqual(extractSensitiveMedia(payloadWithInterstitial('2077225687815950693', 'SensitiveMedia')), {
    urls: ['https://pbs.twimg.com/amplify_video_thumb/2077224740972863489/img/poster'],
    tweetIds: ['2077225687815950693'],
  });
  assert.deepEqual(extractSensitiveMedia(payloadWithInterstitial('2077225687815950694', 'fake_account')),
    { urls: [], tweetIds: [] });
  assert.deepEqual(extractSensitiveMedia(payloadWithInterstitial('2077225687815950695', '')),
    { urls: [], tweetIds: [] });
});

test('a re-shared video counts as labeled when X flags the account it came from', () => {
  const post = sourceUser => ({
    data: { result: {
      __typename: 'Tweet',
      rest_id: '300',
      core: { user_results: { result: { __typename: 'User', rest_id: '1', profile_metadata: { profile_interstitial_type: '' } } } },
      legacy: { possibly_sensitive: false, full_text: 'shared' },
      media_entities2: [{
        media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/200/pu/img/poster.jpg',
        additional_media_info: { source_user: { user_results: { result: { __typename: 'User', rest_id: '2', ...sourceUser } } } },
        video_info: { variants: [] },
      }],
    } },
  });
  for (const flagged of [
    { profile_metadata: { profile_interstitial_type: 'sensitive_media' } },
    { legacy: { profile_interstitial_type: 'sensitive_media' } },
    { legacy: { possibly_sensitive: true } },
  ]) {
    assert.deepEqual(extractSensitiveMedia(post(flagged)), {
      urls: ['https://pbs.twimg.com/ext_tw_video_thumb/200/pu/img/poster'],
      tweetIds: ['300'],
    });
  }
  assert.deepEqual(extractSensitiveMedia(post({ profile_metadata: { profile_interstitial_type: '' } })), { urls: [], tweetIds: [] });
});

test('returns no signal for unlabeled mature-looking media metadata', () => {
  const payload = { rest_id: '9', legacy: { entities: { media: [{ media_url_https: 'https://pbs.twimg.com/media/unlabeled.jpg' }] } } };
  assert.deepEqual(extractSensitiveMedia(payload), { urls: [], tweetIds: [] });
});

test('keeps a sensitive tweet ID when a visibility result omits inline media', () => {
  const payload = {
    data: {
      tweetResult: {
        result: {
          __typename: 'TweetWithVisibilityResults',
          tweet: {
            rest_id: '2075297812791591371',
            legacy: { possibly_sensitive: true },
          },
          limitedActionResults: { limited_actions: [{ action: 'DoNotAllow' }] },
        },
      },
    },
  };

  assert.deepEqual(extractSensitiveMedia(payload), {
    urls: [],
    tweetIds: ['2075297812791591371'],
  });
});

test('counts X’s own blur warning around a post, in either spelling of the field', () => {
  const wrapped = (id, visibility) => ({
    result: {
      __typename: 'TweetWithVisibilityResults',
      ...visibility,
      tweet: {
        __typename: 'Tweet',
        rest_id: id,
        legacy: { possibly_sensitive: false },
        media_entities2: [{ __typename: 'ApiMediaEntity', type: 'photo', media_url_https: `https://pbs.twimg.com/media/${id}.jpg` }],
      },
    },
  });
  const warning = { blurred_image_interstitial: { title: { text: 'a title' }, text: { text: 'a text' } } };
  const payload = {
    data: {
      entries: [
        wrapped('2075297812791591381', { media_visibility_results: warning }), // the client of late 2026
        wrapped('2075297812791591382', { mediaVisibilityResults: warning }), // the one before
        wrapped('2075297812791591383', { media_visibility_results: { blurred_image_interstitial: null } }),
        wrapped('2075297812791591384', { limited_action_results: { limited_actions: [{ limited_action_type: 'Reply' }] } }),
      ],
    },
  };

  assert.deepEqual(extractSensitiveMedia(payload), {
    urls: ['https://pbs.twimg.com/media/2075297812791591381', 'https://pbs.twimg.com/media/2075297812791591382'],
    tweetIds: ['2075297812791591381', '2075297812791591382'],
  });
});

test('treats an age-verification visibility prompt as sensitive only for its paired tweet', () => {
  const payload = {
    data: {
      entries: [
        {
          result: {
            mediaVisibilityResults: {
              blurred_image_interstitial: {
                interstitial_action: 'AgeVerificationPrompt',
              },
            },
            tweet: {
              rest_id: '2075297812791591371',
              legacy: {
                possibly_sensitive: false,
                extended_entities: {
                  media: [{ media_url_https: 'https://pbs.twimg.com/amplify_video_thumb/restricted.jpg' }],
                },
              },
            },
          },
        },
        {
          result: {
            tweet: {
              rest_id: '2075297812791591372',
              legacy: {
                possibly_sensitive: false,
                extended_entities: {
                  media: [{ media_url_https: 'https://pbs.twimg.com/amplify_video_thumb/safe.jpg' }],
                },
              },
            },
          },
        },
      ],
    },
  };

  assert.deepEqual(extractSensitiveMedia(payload), {
    urls: ['https://pbs.twimg.com/amplify_video_thumb/restricted'],
    tweetIds: ['2075297812791591371'],
  });
  assert.deepEqual(extractAgeVerificationTweetIds(payload), [
    '2075297812791591371',
  ]);
});

test('summarizes visibility signals without exposing post text or media URLs', () => {
  const payload = {
    data: {
      result: {
        __typename: 'TweetWithVisibilityResults',
        tweet: {
          rest_id: '2075297812791591371',
          core: {
            user_results: {
              result: {
                rest_id: '2039193487434719233',
                legacy: {
                  screen_name: 'private_author',
                  possibly_sensitive: true,
                  profile_interstitial_type: 'SensitiveMedia',
                },
              },
            },
          },
          legacy: {
            full_text: 'private fixture text',
            possibly_sensitive: true,
            extended_entities: {
              media: [{ media_url_https: 'https://pbs.twimg.com/media/private.jpg' }],
            },
          },
        },
        limitedActionResults: { limited_actions: [{ action: 'DoNotAllow' }] },
      },
    },
  };

  const summary = summarizeSensitivitySignals(payload, '2075297812791591371');
  assert.deepEqual(summary.candidates, [{
    id: '2075297812791591371',
    typename: null,
    mediaCount: 1,
    possiblySensitive: true,
    hasSensitiveWarning: false,
    authorId: '2039193487434719233',
    authorPossiblySensitive: true,
    authorProfileInterstitialType: 'SensitiveMedia',
    authorHasSensitiveWarning: false,
  }]);
  assert.ok(summary.fields.some(field => field.key === 'possibly_sensitive'));
  assert.ok(summary.fields.some(field => field.key === 'limitedActionResults'));
  assert.equal(JSON.stringify(summary).includes('private fixture'), false);
  assert.equal(JSON.stringify(summary).includes('private.jpg'), false);
  assert.equal(JSON.stringify(summary).includes('private_author'), false);
});

test('extracts account flags for profile protection without names, bios, or links', () => {
  const payload = { data: { timeline: [
    { tweet: { core: { user_results: { result: {
      __typename: 'User', rest_id: '111',
      core: { screen_name: 'Flagged_Acct', name: 'Private Name' },
      avatar: { image_url: 'https://pbs.twimg.com/profile_images/9001/abc_normal.jpg' },
      legacy: { possibly_sensitive: true, description: 'private bio', profile_banner_url: 'https://pbs.twimg.com/profile_banners/111/1700000000' },
      relationship_perspectives: { following: false },
    } } } } },
    { user_results: { result: {
      rest_id: '222',
      legacy: { screen_name: 'legacy_marker', name: 'Spicy 🔞', profile_image_url_https: 'https://abs.twimg.com/sticky/default_profile_images/default_profile_normal.png', following: true },
    } } },
    { user_results: { result: {
      __typename: 'User', rest_id: '333', core: { screen_name: 'linked', name: 'Plain' },
      legacy: { description: 'see link', entities: { url: { urls: [{ expanded_url: 'https://onlyfans.com/someone' }] } } },
      profile_interstitial_type: 'sensitive_media',
    } } },
    { user_results: { result: { __typename: 'User', rest_id: '444', core: { screen_name: 'ordinary', name: 'Only fans of jazz, 2018+ shows' }, legacy: {} } } },
    { user_results: { result: { __typename: 'UserUnavailable', core: { screen_name: 'gone' } } } },
  ] } };
  const accounts = Object.fromEntries(require('../x-metadata.js').extractAccounts(payload).map(account => [account.handle, account]));
  assert.deepEqual(accounts.flagged_acct, {
    id: '111', handle: 'flagged_acct', flagged: true, marker: false, following: false,
    avatarKey: '/profile_images/9001/', bannerKey: '/profile_banners/111/',
  });
  assert.equal(accounts.legacy_marker.marker, true, 'the 🔞 marker counts');
  assert.equal(accounts.legacy_marker.flagged, false);
  assert.equal(accounts.legacy_marker.following, true, 'legacy following flag is read');
  assert.equal(accounts.legacy_marker.avatarKey, null, 'shared default avatars never identify an account');
  assert.equal(accounts.linked.flagged, true, 'a sensitive profile interstitial flags the account');
  assert.equal(accounts.linked.marker, true, 'an OnlyFans link counts as a marker');
  assert.equal(accounts.ordinary.marker, false, 'ordinary phrases are not markers');
  assert.equal(accounts.gone, undefined, 'unavailable users are skipped');
  const serialized = JSON.stringify(Object.values(accounts));
  for (const secret of ['Private Name', 'private bio', 'Spicy', 'onlyfans.com', 'see link']) {
    assert.equal(serialized.includes(secret), false, secret + ' must not leave the extractor');
  }
});

test('multi-video posts map each video by its poster and never by the post alone', () => {
  const metadata = require('../x-metadata.js');
  const video = (poster, url) => ({ media_url_https: poster, video_info: { variants: [{ content_type: 'video/mp4', bitrate: 256000, url }] } });
  const payload = { data: { tweet: { rest_id: '900', legacy: { full_text: 'two videos', extended_entities: { media: [
    video('https://pbs.twimg.com/amplify_video_thumb/1/img/a.jpg', 'https://video.twimg.com/amplify_video/1/vid/a.mp4'),
    video('https://pbs.twimg.com/amplify_video_thumb/2/img/b.jpg?name=small', 'https://video.twimg.com/amplify_video/2/vid/b.mp4'),
  ] } } }, single: { rest_id: '901', legacy: { full_text: 'one gif', extended_entities: { media: [
    video('https://pbs.twimg.com/tweet_video_thumb/G.jpg', 'https://video.twimg.com/tweet_video/G.mp4'),
  ] } } } } };
  const sources = metadata.directVideoSources(payload);
  assert.equal(sources.byTweet['900'], undefined, 'a two-video post has no single source');
  assert.equal(sources.byTweet['901'], 'https://video.twimg.com/tweet_video/G.mp4');
  assert.deepEqual(sources.byPoster['https://pbs.twimg.com/amplify_video_thumb/2/img/b'], { url: 'https://video.twimg.com/amplify_video/2/vid/b.mp4', tweetId: '900' });
  assert.equal(sources.byPoster['https://pbs.twimg.com/amplify_video_thumb/1/img/a'].url, 'https://video.twimg.com/amplify_video/1/vid/a.mp4');
  assert.deepEqual(metadata.extractDirectVideoSources(payload), sources.byTweet);
});

test('diagnostics copy enum-like values but never free text', () => {
  const metadata = require('../x-metadata.js');
  const summary = metadata.summarizeSensitivitySignals({ data: { tweet: { rest_id: '1', legacy: {
    sensitive_media_warning: 'Content warning: @alice said private post text', profile_interstitial_type: 'SensitiveMedia',
  } } } });
  const serialized = JSON.stringify(summary);
  assert.equal(serialized.includes('alice'), false);
  assert.equal(serialized.includes('private post text'), false);
  assert.ok(serialized.includes('SensitiveMedia'), 'enum tokens stay readable');
  assert.ok(serialized.includes('string(46)'), 'free text is reduced to its length');
});

// X's late-2026 web client: media moved to media_entities2 (legacy.entities
// only keeps link stubs), a user's flags sit at the user's root or in
// profile_metadata, and pictures are avatar/banner.image_url.
const tweet2026 = ({ id, sensitive = false, user = {} }) => ({
  __typename: 'Tweet',
  rest_id: id,
  core: { user_results: { result: { __typename: 'User', rest_id: '42', core: { name: 'Someone', screen_name: 'someone' }, ...user } } },
  legacy: {
    possibly_sensitive: sensitive,
    entities: { media: [{ expanded_url: `https://x.com/someone/status/${id}/photo/1` }] },
  },
  media_entities2: [{
    __typename: 'ApiMediaEntity',
    media_url_https: `https://pbs.twimg.com/media/P${id}.jpg`,
    type: 'photo',
  }],
});

test('X 2026 data: a sensitive post’s media is read from media_entities2', () => {
  assert.deepEqual(extractSensitiveMedia({ data: { post: tweet2026({ id: '1001', sensitive: true }) } }), {
    urls: ['https://pbs.twimg.com/media/P1001'],
    tweetIds: ['1001'],
  });
  assert.deepEqual(extractSensitiveMedia({ data: { post: tweet2026({ id: '1002' }) } }), { urls: [], tweetIds: [] });
});

test('X 2026 data: an author flagged at the user root or by profile_metadata labels their media posts', () => {
  assert.deepEqual(extractSensitiveMedia({ data: { post: tweet2026({ id: '1003', user: { possibly_sensitive: true } }) } }).tweetIds, ['1003']);
  assert.deepEqual(extractSensitiveMedia({ data: { post: tweet2026({ id: '1004',
    user: { profile_metadata: { profile_interstitial_type: 'sensitive_media' } } }) } }).tweetIds, ['1004']);
  assert.deepEqual(extractSensitiveMedia({ data: { post: tweet2026({ id: '1005',
    user: { profile_metadata: { profile_interstitial_type: 'fake_account' } } }) } }).tweetIds, []);
});

test('X 2026 data: accounts carry picture keys from avatar and banner image_url', () => {
  const metadata = require('../x-metadata.js');
  const [account] = metadata.extractAccounts({ data: { user: { __typename: 'User', rest_id: '77', possibly_sensitive: true,
    core: { name: 'Name', screen_name: 'Some_One' },
    avatar: { image_url: 'https://pbs.twimg.com/profile_images/123/abc_normal.jpg' },
    banner: { image_url: 'https://pbs.twimg.com/profile_banners/77/1700000000' },
    relationship_perspectives: { following: false } } } });
  assert.deepEqual(account, { id: '77', handle: 'some_one', flagged: true, marker: false, following: false,
    avatarKey: '/profile_images/123/', bannerKey: '/profile_banners/77/' });
});

test('image URLs from X’s data and from its pages normalize to the same key', () => {
  for (const url of ['https://pbs.twimg.com/media/ABC.jpg', 'https://pbs.twimg.com/media/ABC.jpg?name=large',
    'https://pbs.twimg.com/media/ABC?format=jpg&name=small', 'https://pbs.twimg.com/media/ABC?format=webp&name=900x900']) {
    assert.equal(normalizeMediaUrl(url), 'https://pbs.twimg.com/media/ABC', url);
  }
  assert.equal(normalizeMediaUrl('https://video.twimg.com/amplify_video/1/vid/a.mp4?tag=12'), 'https://video.twimg.com/amplify_video/1/vid/a.mp4',
    'video files keep their extension');
});

test('server-rendered pages: payloads are read from the string literals of inline scripts', () => {
  const metadata = require('../x-metadata.js');
  const payload = { data: { post: tweet2026({ id: '1006', sensitive: true }) } };
  // As X streams them: a JSON string inside a JavaScript string literal.
  const script = '($R=>$R[25].next($R[26]={kind:1,requestId:2,value:' + JSON.stringify(JSON.stringify(payload)) + '}))($R["tsr"]);';
  const found = metadata.extractEmbeddedPayloads(script);
  assert.equal(found.length, 1);
  assert.deepEqual(found[0], payload);
  assert.equal(metadata.countTweets(found[0]), 1);
  assert.deepEqual(metadata.extractEmbeddedPayloads(JSON.stringify(payload)), [payload], 'a plain JSON script also counts');
  assert.deepEqual(metadata.extractEmbeddedPayloads('window.x = "{\\"other\\":1}"; console.log("data")'), [], 'unrelated scripts give nothing');
});

test('GraphQL bodies: one document, multipart parts, or one document per line', () => {
  const metadata = require('../x-metadata.js');
  assert.deepEqual(metadata.parseGraphqlBody('{"data":{"a":1}}'), [{ data: { a: 1 } }]);
  const multipart = '\r\n---\r\ncontent-type: application/json\r\n\r\n{"data":{"a":1}}\r\n---\r\ncontent-type: application/json\r\n\r\n{"incremental":[{"data":{"b":2}}]}\r\n-----\r\n';
  assert.deepEqual(metadata.parseGraphqlBody(multipart), [{ data: { a: 1 } }, { incremental: [{ data: { b: 2 } }] }]);
  assert.deepEqual(metadata.parseGraphqlBody('{"data":{"a":1}}\n{"data":{"b":2}}\n'), [{ data: { a: 1 } }, { data: { b: 2 } }]);
  assert.deepEqual(metadata.parseGraphqlBody('not json'), []);
});

test('the signed-in account’s handle is read from viewer data only', () => {
  const metadata = require('../x-metadata.js');
  assert.equal(metadata.extractViewerHandle({ data: { viewer: { user_results: { result: { __typename: 'User', core: { screen_name: 'Me_Myself' } } } } } }), 'me_myself');
  assert.equal(metadata.extractViewerHandle({ data: { user: { __typename: 'User', core: { screen_name: 'someone' } } } }), null);
});

test('single-pass extractPayloadBundle matches all individual extractors', () => {
  const metadata = require('../x-metadata.js');
  const payload = {
    data: {
      viewer: { user_results: { result: { __typename: 'User', rest_id: '1', core: { screen_name: 'Viewer_One' } } } },
      entries: [
        tweet2026({ id: '2001', sensitive: true, user: { possibly_sensitive: true, avatar: { image_url: 'https://pbs.twimg.com/profile_images/77/a.jpg' } } }),
        {
          result: {
            mediaVisibilityResults: { blurred_image_interstitial: { interstitial_action: 'AgeVerificationPrompt' } },
            tweet: {
              __typename: 'Tweet',
              rest_id: '2002',
              legacy: {
                possibly_sensitive: false,
                extended_entities: {
                  media: [{
                    media_url_https: 'https://pbs.twimg.com/amplify_video_thumb/2002/img/p.jpg',
                    video_info: { variants: [{ content_type: 'video/mp4', bitrate: 256000, url: 'https://video.twimg.com/amplify_video/2002/vid/low.mp4' }] },
                  }],
                },
              },
            },
          },
        },
      ],
    },
  };
  const bundle = metadata.extractPayloadBundle(payload, { includeAccounts: true, includeAgeVerification: true });
  assert.deepEqual({ urls: bundle.urls, tweetIds: bundle.tweetIds }, metadata.extractSensitiveMedia(payload));
  assert.deepEqual(bundle.videoSources, metadata.directVideoSources(payload));
  assert.equal(bundle.tweets, metadata.countTweets(payload));
  assert.deepEqual(bundle.accounts, metadata.extractAccounts(payload));
  assert.equal(bundle.viewerHandle, metadata.extractViewerHandle(payload));
  assert.deepEqual(bundle.ageVerificationTweetIds, metadata.extractAgeVerificationTweetIds(payload));
});

test('X 2026 data: flagged User objects emit flaggedAuthorIds, resolve same-payload slim tweets, and preserve source refs on re-shared videos', () => {
  const metadata = require('../x-metadata.js');
  const userByScreenName = {
    data: {
      user: {
        result: {
          __typename: 'User',
          rest_id: '1619309316330213378',
          possibly_sensitive: true,
          profile_metadata: { profile_interstitial_type: 'sensitive_media' },
        },
      },
      benign_user: {
        result: {
          __typename: 'User',
          rest_id: '999999999999999999',
          profile_metadata: { profile_interstitial_type: 'fake_account' },
        },
      },
    },
  };
  const userBundle = metadata.extractPayloadBundle(userByScreenName);
  assert.deepEqual(userBundle.flaggedAuthorIds, ['1619309316330213378']);
  assert.deepEqual(userBundle.tweetIds, []);

  // UserOriginalsTimeline carries slim User objects (no possibly_sensitive or
  // profile_metadata) plus late-2026 source_status_id_str / source_user_results.
  const timeline = {
    data: {
      entries: [
        {
          __typename: 'Tweet',
          rest_id: '2131037322166546591',
          core: { user_results: { result: { __typename: 'User', rest_id: '1619309316330213378' } } },
          legacy: { possibly_sensitive: false },
          media_entities2: [{
            media_url_https: 'https://pbs.twimg.com/amplify_video_thumb/2130369/img/clip.jpg',
            source_status_id_str: '2130369973575135583',
            source_user_results: { result: { __typename: 'User', rest_id: '2125744992048050176' } },
            type: 'video',
            video_info: { variants: [] },
          }],
        },
        {
          __typename: 'Tweet',
          rest_id: '2131037322166546592',
          core: { user_results: { result: { __typename: 'User', rest_id: '1619309316330213378' } } },
          legacy: { possibly_sensitive: false, full_text: 'text only post' },
        },
      ],
    },
  };
  const timelineBundle = metadata.extractPayloadBundle(timeline);
  assert.deepEqual(timelineBundle.tweetIds, []);
  assert.deepEqual(timelineBundle.mediaTweets, [{
    id: '2131037322166546591',
    authors: ['1619309316330213378', '2125744992048050176'],
    sources: ['2130369973575135583'],
    urls: ['https://pbs.twimg.com/amplify_video_thumb/2130369/img/clip'],
  }]);

  // When both User and slim Tweet arrive in the same payload, the media tweet
  // is promoted immediately while the text-only tweet stays untouched.
  const combined = metadata.extractPayloadBundle({ data: { u: userByScreenName.data, t: timeline.data } });
  assert.deepEqual(combined.tweetIds, ['2131037322166546591']);
  assert.deepEqual(combined.urls, ['https://pbs.twimg.com/amplify_video_thumb/2130369/img/clip']);
  assert.deepEqual(combined.mediaTweets, []);
  assert.deepEqual({ urls: combined.urls, tweetIds: combined.tweetIds }, metadata.extractSensitiveMedia({ data: { u: userByScreenName.data, t: timeline.data } }));
});
