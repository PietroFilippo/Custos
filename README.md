# Custos

*Custody of the eyes for Firefox, on computers and Android phones.* Custos sets time limits on distracting sites, blocks known adult websites, and hides sensitive media on X (Twitter) with an on-device classifier. Nothing you browse or see is sent anywhere.

*Formerly TabCloser.* Version **0.5.4**, Manifest V3, for Firefox 140 or later (142 or later on Android) and recent builds of Zen. See [Project status](docs/PROJECT_STATUS.md) for the state of development.

> **Custos is not perfect.** Automatic detection can hide harmless media and can miss sensitive media, and the adult-site list can block a harmless site or miss a new one. Custos lowers exposure; it cannot guarantee that nothing gets through.

## Features

- **Site timers.** A per-site limit that counts only while that site's tab is focused. At the limit its tabs close, and the site can stay blocked for a while. The block page has no unblock button.
- **Adult websites.** Blocks about 937,000 known pornography domains from a list bundled with the extension, with optional SafeSearch on Google, Bing, DuckDuckGo, and Brave Search.
- **X protection.** Hides sensitive images, GIFs, videos, and link-preview images on x.com, using X's own labels and a local adult-content classifier. Hidden media is blurred, or covered with a public-domain sacred painting.
- **Profile protection on X.** Optionally blurs profile pictures and banners, replaces the names of accounts X flags as sensitive with an alias, and folds their replies.
- **Locks.** Site timers, adult-site blocking, X protection, and the reveal allowance can be locked for an hour, a day, a week, 30 days, or until a date. While locked, the protection itself can only get stricter; SafeSearch, profile protection, and choices about how hidden content is shown stay editable.
- **Friction, not loopholes.** Brief hold-to-reveal with a small daily allowance, and “Not sensitive” marks for classifier mistakes that only take effect a day later.

A new installation starts with adult-site blocking and X protection on, the classifier at **Balanced**. Everything else is off until you choose it, and nothing is locked. An update never changes your settings.

## Install

- **Firefox Add-ons:** <https://addons.mozilla.org/firefox/addon/custos/>, on a computer or in Firefox for Android. On a phone the popup is in the Firefox menu: **Extensions** → **Custos**.
- **Development install (temporary):** run `npm ci` and `npm run build`, open `about:debugging` → **This Firefox** → **Load Temporary Add-on…**, and select `manifest.json` in this folder. The add-on unloads when the browser restarts; reload it from the same page after changing the source.

**Coming from TabCloser:** 0.5.0 renamed the add-on and gave it the permanent ID `custos@pietrofilippo` (previously `tabcloser@personal.local`). Firefox treats this as a new add-on, so settings, rules, locks, and manual hides do not carry over: remove TabCloser and set Custos up again. New settings (sacred art, profile protection, SafeSearch, “Not sensitive” marks) start off.

If Custos is not allowed in private windows, the popup and settings say so. Allow it in `about:addons` → Custos → **Run in Private Windows** to keep protection there. On a phone: Firefox menu → **Extensions** → **Manage extensions** → **Custos** → **Run in private browsing**.

## Using Custos

Click the toolbar icon for a status summary, and **Open settings** to change anything. The settings page starts with an at-a-glance summary of what is on and what is locked.

### Site timers

- Each rule has a domain, a limit in minutes, an optional block after the tabs close, and an enable switch. A rule for `twitter.com` also covers `mobile.twitter.com`. If both have enabled rules, the more specific domain controls the timer.
- Time counts only while the site's tab is focused; switching tabs or windows pauses it, and so does putting the computer to sleep. At the limit, every tab of that site closes, without the question whether to leave the page: a half-written text is lost there unless the site saves it as a draft. On a phone it counts only while the page is on the screen, and at the limit the page in front turns into the block page while the other tabs close.
- Cooldowns cover subdomains too: a subdomain cannot escape a blocked parent domain, and the latest expiry wins.
- Reset a timer or unblock a site early from settings. **Unblock now** asks for a second click. Deleting a site offers Undo for a few seconds.
- **Lock…** protects an enabled rule. While it is locked the rule can only get stricter: a lower limit, a longer block, or locking early unblock. Its domain, enable switch, deletion, and timer reset are unavailable. In a new rule **A lock also prevents “Unblock now”** is on, so its block cannot be ended early during a lock either; turn it off before locking to keep early unblocking.
- Addresses with a trailing dot (`x.com.`) load as the plain host, so they cannot escape timers, cooldowns, or X protection.

### Adult websites and SafeSearch

- **Block known adult websites** applies immediately to open tabs and to new navigation, including subdomains and embedded frames. Domains are matched at dot boundaries, never by keywords.
- The bundled [Block List Project pornography list](https://github.com/blocklistproject/Lists) holds **936,977 domains** after validation. Broad mixed-content platforms and public suffixes are removed. Matching happens on your device; there is no DNS service, online lookup, or automatic remote update. Source revision, date, hashes, and exclusions are in `data/adult-list.json`.
- **Enforce SafeSearch** (needs adult-site blocking) sends Google, Bing, DuckDuckGo, and Brave Search to their strictest filter, image and video search included. Other search engines are not covered.
- The lock keeps blocking on; SafeSearch stays editable during it. Expiry unlocks the setting; it does not turn protection off. If the bundled list ever fails to load, navigation is held and the popup shows **Check settings**.

### X protection

- Choose **Off**, **X labels only**, or **Labels + on-device classifier**. New installations start with labels and the **Balanced** classifier. Updates keep your level, sensitivity and locks. **Lock level…** keeps the level and sensitivity from being lowered.
- **X labels only** hides media when X flags the post, the media, or the account that posted or supplied it. Search results can arrive without an account warning. If X sends one later in the same tab, Custos covers matching media then, even during playback. Without a warning, media stays visible.
- **Labels + on-device classifier** uses the same warnings first. It keeps other media covered while the model checks it, including when X explicitly says a post is not sensitive. For videos it checks the thumbnail first. A strong enough result can hide the video immediately. Otherwise it can sample three to six frames over the video's length. For a thumbnail shown alone in a quoted post, the frames are checked only if it looks suspicious or when you open the video. **Balanced** (recommended) hides a video when one look is very sure or two agree. **Strict** acts on a single suspicious look, **Lenient** only on two strong ones. An image that cannot be checked stays covered and is retried. A video whose frames cannot be read, such as a live broadcast, is judged by its thumbnail.
- **Hidden media** stays in place, heavily blurred and darkened, with a **Sensitive media hidden** notice. The blur scales with the media, so the full-screen viewer is as unreadable as a thumbnail. **Cover hidden media with sacred art** shows a public-domain painting instead. Optional extras: replace the post text with a Catholic quote, prevent liking posts whose media is hidden, and **hide all of a post’s media when one is hidden**.
- **Hide all of a post’s media when one is hidden:** in a post with several images or videos, a classifier verdict on one hides the others too (X labels and confirmed video verdicts already hide the whole post). The post’s media stays covered until every item is checked, so a safe image never shows first. A quoted post counts as a separate post. If the item that hid the post is later released, for example by a “Not sensitive” mark, the others are checked again on their own.
- **Why hidden?** (or clicking blurred media) explains the reason: an X label, the classifier and its score, a manual hide, or a flagged account. Scores are model signals, not certainty.
- **Temporary reveals** are off by default. Set a daily allowance (for example 30 seconds), then hold **Hold to reveal** in Why hidden?. Each post gets 3 seconds a day by default (3 to 5 configurable), within a daily allowance of at most 50 seconds, shared across its images and all tabs. Letting go, switching tabs, navigating, or reaching the limit hides it again; videos stay paused and muted. Time is reserved before the reveal and refunded on an early release; a crash can use up the reservation. The allowance resets at local midnight.
- **Posts with several photos.** Use X’s arrows to choose a photo while the covers stay on. You can also use the left and right arrow keys while holding **Hold to reveal** in a carousel. Changing slides uses the same post allowance.
- **“Not sensitive” marks** are for classifier mistakes and are off by default. Choose up to 5 marks a day in settings; Why hidden? then offers **Mark not sensitive…** (two clicks) for an image, video, or GIF the classifier hid. To keep this from becoming a shortcut:
  - a mark takes effect **24 hours later**; the media stays hidden until then;
  - only borderline detections qualify. Custos checks the media itself and refuses confident detections: it re-scores an image, and for a video or GIF it re-scores the thumbnail and samples frames across the whole video (with center crops). X labels and manual hides cannot be marked;
  - a mark covers that one image or video, never the post or the account. When a video mark takes effect, the verdict that video gave its post is lifted and the post's other media is checked again on its own;
  - removing a mark never gives the day's mark back, and any mark can be removed at any time in settings, to hide the media again. While it still waits, Why hidden? can cancel it too.
- **Manual hides:** on a computer, right-click a post or its media and choose **Custos: hide this post’s text** or **hide this image / video**. On a video, hold Shift as you right-click, because X shows its own menu there. The menu only offers what is not hidden already: no media item for media that is covered, and no text item for text that is hidden or replaced by a quote. Choices are saved on this device and apply even when the level is Off. Remove them under **Manual hides** in settings or in Why hidden?.
- **Locks:** during an X lock, the level and sensitivity can only go up, manual hides cannot be removed, and the reveal allowance, time per post, and daily marks can only go down. How hidden posts are handled stays editable, because the media stays hidden either way: the painting cover, text replacement, like blocking, hiding a post’s other media, and all of profile protection. **Lock allowance…** locks only the reveal allowance, the time per post, and the daily marks, and can outlast the X lock. Locking 0 keeps reveals or marks off.

### Profile protection on X

Profile pictures are small face crops where the classifier cannot tell a suggestive photo from an ordinary selfie, so profile protection does not classify them. It works from **account flags**: accounts X itself marks as sensitive, plus, optionally, accounts whose name or bio contains an explicit marker (18+, NSFW, 🔞, OnlyFans, Fansly). A classifier verdict never flags an account. Flags live only in the X page's memory and are never saved, so a reload forgets them and a mistaken flag cannot censor an account for good.

- **Profile pictures and banners:** Off, *Flagged accounts only*, or *Everyone except accounts I follow*. In the everyone scope a picture stays blurred until X confirms you follow the account; your own picture never blurs.
- **Replace names and handles** (flagged accounts only): a plain *Hidden account* or a stable Catholic virtue alias such as *Temperance ✝*, in posts, lists, hover cards, mentions, the profile header and top bar, and the tab title. Their @handle, bio, and website are hidden too.
- **Collapse replies from flagged accounts:** on conversation pages their replies fold into one line. **Show…** opens Why hidden? and uses the same hold-to-reveal allowance.

Profile protection works even when the media level is Off. It stays editable during an X lock: it changes how accounts are shown, not whether media is hidden.

### Trusted time

Locks, cooldowns, the reveal day, and “Not sensitive” marks use a trusted time: the device clock, put right by the `Date` header of real server responses. Once a server time has been seen, moving the system clock does not end a lock early, with the browser closed or not: after a start, locks, allowances, and marks wait until a website confirms the time again. A slow clock does not make them last longer either, and a lock until a date ends when the device’s own clock shows that date. Cooldowns are less strict: Custos cannot always tell a clock set ahead from time that really passed while the browser was closed or the device slept, so a blocked site may open until the next website gives the time, and then closes again.

## Limitations

- **False positives and misses.** The classifier targets nudity, pornography, and sexualized imagery, whether photographed, drawn, or 3D-rendered. It can hide harmless media (swimwear, fitness, art, and most of all drawings that are suggestive but not explicit) and miss sensitive media, especially brief scenes in videos. [Measured results](model/README.md#how-well-it-works). Other sensitive categories depend on X's labels. X labels come from X or the poster and can be wrong too.
- **Known-domain blocking.** The adult-site list cannot know every adult page or new domain, and can include a harmless site. An unlocked setting can be turned off for a false positive; the block page never offers a bypass.
- **X only.** Media protection covers x.com and twitter.com, not embedded posts on other sites, media files opened directly, or alternative X front-ends. X changes its pages and responses from time to time, which can break detection until Custos is updated. Custos avoids depending on X's markup details where it can (it finds media by its address on X's media servers, and reads X's data wherever the page gets it), and a [live check](tools/live/README.md) shows quickly what a change broke.
- **Locks protect settings inside Custos.** They do not stop anyone from disabling or removing the add-on in the browser.
- **Phones.** Custos covers Firefox for Android, not X's own app or other browsers on the phone. There is no right-click menu, so nothing can be hidden by hand.
  - Until Firefox is restarted, the frames of at most 40 videos are checked, half of them kept for videos whose thumbnail looks suspicious; the others are judged by their thumbnail alone. Firefox for Android hands out video frames only in a roundabout way, which works 100 times; after that it plays no video at all. Mozilla is testing a change to this in Firefox Nightly. Once it reaches regular Firefox, the limit ends by itself.
  - Old tabs that Firefox has unloaded to save memory cannot be closed when a site's time is up. A site that is then blocked stays blocked in them.

## Privacy

Custos collects nothing. Settings, rules, locks, manual hides, marks, and reveal usage stay in your browser's extension storage. X media is scored on your device and discarded; account flags are kept only in page memory. The only network requests Custos makes are for media files from X's own servers. See the [privacy policy](PRIVACY.md) for details and a permission-by-permission explanation.

The classifier runs in a background worker, never on X's page: on the GPU through WebGL when available (8 to 17 ms per image on a desktop graphics card), otherwise through a bundled WebAssembly build (about 80 ms), and in plain JavaScript, which is slow, only as a last resort. Phones use WebAssembly, which is quicker there than the GPU (about 0.2 s per image on a mid-range phone, two at a time). Only media near the screen is checked, using small image variants. On a computer Custos reads just the parts of a video's file that hold the frames it needs, about 150 KB for a typical clip; on a phone a hidden player loads the video.

## Building from source

Requirements: Node.js 22 and npm 10 (any OS).

```sh
npm ci                  # exact dependency versions from package-lock.json
npm run build           # writes the extension to dist/ (and the generated files to the repo root)
npm test                # unit, DOM, and background tests
npm run lint:extension  # web-ext lint on dist/
npm run package         # artifacts/custos-<version>.zip, the file uploaded to AMO
npm run package:source  # artifacts/custos-<version>-source.zip, the source archive for review
npm run live            # run Custos in Zen or Firefox against the real x.com, logged out (tools/live/README.md)
npm run live -- attach  # the same signed in, in your everyday Zen while you browse X
```

`npm run build` bundles the classifier (`classifier-runtime.js`, `classifier-worker.js`) from `classifier-entry.js` and `classifier-worker-entry.js` with esbuild, copies the classifier's model from `model/` and the TensorFlow.js WebAssembly binaries from `node_modules`, writes `sacred-art-list.js` from `assets/sacred-art/CREDITS.json`, and re-encodes the paintings at JPEG quality 82. Every other file is copied with LF line endings and otherwise unchanged. No build step downloads anything.

Maintainers refresh the adult-domain snapshot with `npm run update:adult-list` (or `-- <upstream-commit-sha>` for a pinned revision), then review the metadata, run the tests, and rebuild. The update script uses the development dependency `tldts`, which is not shipped. Release steps are in the [release checklist](RELEASE_CHECKLIST.md).

## Project layout

| File | Role |
|------|------|
| `manifest.json` | Manifest V3, permissions, entry points |
| `background.js` | Timers, auto-close, blocking, SafeSearch, trusted time, X response reading, classifier requests, locks |
| `common.js`, `theme.css` | Shared helpers and the Lapis color tokens and components |
| `popup.*`, `options.*`, `blocked.*` | Toolbar popup, settings page, block page |
| `adult-sites.js`, `data/` | Local adult-domain matching and the bundled list |
| `classifier-entry.js`, `classifier-worker-entry.js` | Classifier sources (bundled by the build) |
| `model/` | The classifier's model, [where it comes from, what Custos changed, and how well it works](model/README.md) |
| `x-verdict.js` | Score thresholds, sensitivity presets, how a video's looks add up, “Not sensitive” eligibility |
| `x-metadata.js` | Reads X labels, account flags, and video sources from X's responses |
| `x-video-frames.js` | Reads single frames out of a video file on X's servers |
| `x-media-utils.js` | Small shared helpers: a cache of recent results, media addresses, the frame a `<video>` shows |
| `x-protection-v2.js`, `x-protection-v3.css` | Media discovery, classification queue, covers, paintings, painting viewer |
| `x-interactions.js` | Why hidden?, manual hides, hold-to-reveal, “Not sensitive” marks |
| `x-user-controls.js` | Saved manual hides, the shared reveal allowance, and marks |
| `x-profile-protection.js` | Session-only account flags, picture and banner blur, aliases, reply folding |
| `catholic-quotes.js`, `assets/sacred-art/` | Quotes and the public-domain paintings with their credits |
| `icons/` | Lowered-eye icon (`custos.svg`) with PNG exports |
| `scripts/` | Build, package, model conversion and evaluation, and list update scripts |
| `test/` | Automated tests (`npm test`) |
| `tools/live/` | Live check against x.com: automated over WebDriver BiDi (`npm run live`), or in your everyday Zen (`npm run live -- attach`); not packaged |

## License and credits

Custos is released under the [MIT License](LICENSE). It bundles an image classifier adapted from Owen Elliott's Image Safety Classifier (MIT), itself based on SwiftFormer (Apache-2.0), TensorFlow.js (Apache-2.0, with XNNPACK under BSD-3-Clause), and The Block List Project's list (Unlicense); the 361 paintings are public domain or CC0 from The Metropolitan Museum of Art, the Cleveland Museum of Art, the National Gallery of Art, and the Art Institute of Chicago. Details and license texts: [third-party notices](THIRD_PARTY_NOTICES.md) and `licenses/`.
