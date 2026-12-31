# Project status — 21 December 2026

## Current milestone: 0.5.5

0.5.5 answers a change in X's website; nothing else changes.

- **Pictures and videos in posts stayed invisible** with **X labels only** and with X protection **Off**. Custos's stylesheet goes by the mode that its script writes on `<html>`. X's client now clears every attribute there but its own when it takes over the page, about two seconds into loading, and without the mode the stylesheet hides all media that has no verdict, as it should with the classifier only. Custos puts its marks back at once, before the page is drawn again. With the classifier on, only the greyed-out like button was missing.
- X now sends a signed-out page as an empty shell, and its posts come through GraphQL. Custos reads them there.
- **The live check missed this.** With labels only it took media without a Custos state for fine, seen or not, and it knew from a mark of its own on `<html>`, which X clears as well, whether Custos's scripts had run. Now it asks the scripts, and it fails when media that Custos has no reason to hide is invisible.

### Validation of 0.5.5 (19 December 2026)

- All 421 automated tests pass, and `npm run lint:extension` reports no errors, warnings, or notices. The three new tests fail without the fix.
- In throwaway profiles of Zen 1.27.1b, signed out on X, all 11 post pictures of a profile page were invisible in 0.5.4 with labels only and with protection off. In 0.5.5 they show in all three modes, on a profile and on a post. With labels only and with the classifier, posts that the check labels are still covered. The layout for phones was checked with labels only.
- Open: whether X clears `<html>` for signed-in visitors too. In the signed-in reports up to 17 December, and on two pages in Chrome on 21 December, it did not.

## In progress: Custos for Chrome

Both packages come from this tree: `npm run build` writes `dist/` for Firefox and `dist-chrome/`. The Chrome one has the same files, a manifest derived from Firefox's (`scripts/chrome-manifest.mjs`), a worker that loads the same background scripts, and `chrome/platform.js` with what Chrome does another way. It needs Chrome 153, the first with alarms shorter than half a minute. Nothing of it is in the Firefox package.

- **X's labels can be read while signed in.** In the second signed-in run of the test extension (21 December) it read all 70 replies, knew all 159 marked pictures before they entered the page, and X worked as usual. No account-level warning came up, so matching one across replies is proven only on a stand-in. X leaves as much unmarked in Chrome as in Firefox, so the classifier has to be on here too.
- **Timers, blocks and locks work.** The backup alarm is set to the exact second. A timed block stands as a rule of the browser, which also counts while the worker sleeps; an alarm takes it away at the end. The websites' time comes from an event that tells which answers are from the cache. Chrome runs a page's listeners in the order they came, so keeping it from asking "Leave site?" needs a way of its own.
- **Tried in Chrome 159** (`tools/live/chrome-check.mjs`): limits of 5 and 40 seconds held to 0.2 seconds, the longer one with the worker stopped twice, and blocks ended less than 0.1 seconds late. In private windows, once the user allows Custos there, limits and blocks hold as well; a blocked site shows Chrome's own error page instead of Custos's. A page that hangs at its limit stays open until it reacts, and does not hold up the rest.
- **The adult list and SafeSearch work, as rules that come with the package** (`scripts/chrome-rules.mjs`, written to `dist-chrome/rules/` by the build). The whole list is one rule for pages and one for frames, about 40 MB of JSON, and Chrome takes two to three seconds to read it once, at the installation. The worker switches the rules with the settings, and again after an update, over which Chrome forgets them. The rule cannot tell the block page which site it was, so the worker does; the package therefore needs no store ID and works in any store. In real Chrome no request reached a listed site, also with the worker stopped, and all four search engines got their strictest setting. Weaker than in Firefox: searches that DuckDuckGo's HTML and Lite pages send as a form stay as they are.
- **Still missing:** X's replies, the classifier, the right-click menu, and texts that name Firefox.

## Previous milestone: 0.5.2

0.5.2 makes Custos work properly in Firefox for Android, and new installations start protected. AMO had offered Custos to phones since 0.5.0 by accident, without anybody having tried it. Version 0.5.1 was tried on a real phone first (Galaxy A35, Android 16, Firefox 162): timers, adult-site blocking, and the covers on X mostly worked; holding to reveal, the frames of videos, and timers in the background did not.

What is different in Firefox for Android (checked on the phone or in Mozilla's source):

- There is no `windows`, `menus`, `idle`, or `VideoDecoder`. Custos recognises a phone by the missing `browser.windows`.
- The tab selected last is always “active”, also under the home screen, the list of tabs, or another app. Only the page knows: `document.visibilityState`. A page that another app opened is never active, is visible, and cannot be closed by an add-on.
- Closing the last tab freezes Firefox (bug 1814148). About ten seconds after Firefox is left, Android freezes it, and `performance.now()` stands still while the phone sleeps.
- A video drawn into a 2D canvas comes out transparent, without an error (bugs 1526207 and 2096937). Firefox Nightly 164 has a change that ends this; when regular Firefox gets it is open (bug 2103142). WebGL gets the frame, but every video it reads takes one of 100 places of the whole browser until Firefox restarts; with none left no video plays in any tab. Only one WebGL context may read a given video (bug 2101923), and “seeked” can come before the frame is there.
- The popup opens as a whole page, and `openOptionsPage()` opens one more tab each time.
- X's video viewer on phones (`/<user>/status/<id>/mediaviewer`) is a list of videos from several posts, without links to them; the address names the one on the screen.

Changes on phones:

- **Timers:** Custos asks the pages of limited and blocked sites whether they are on the screen, and they tell when that changes, also where another add-on hides that event from them to keep videos playing. At the limit the page in front, or inside another app, shows the block page, and the other tabs close. “Close this tab” leaves Firefox an empty tab where it was the last one, and says how to leave a page that cannot be closed.
- **Hold to reveal:** Firefox answers a finger held still with its own menu after half a second, which ended every reveal; the button now keeps the touch to itself. While it is held, the panel turns see-through, because it covers half of the screen.
- **Video frames** are read through WebGL where a canvas stays empty, and an empty frame is never judged. Custos stops at 40 videos until Firefox restarts, keeps 20 of them for videos whose thumbnail looks suspicious, and judges the rest by their thumbnail. A video that does not load costs none of them. What was seen in a video is kept until then too, so that a video met again, after a reload or a change of the settings, is neither read twice nor shown.
- **X's viewers:** each video in the phone viewer goes by its own post, known from X's data, so a label, a manual hide, or a mark no longer lands on the video that happens to be on the screen. A covered photo can be swiped away in X's photo viewer, where a tap on it leaves X's buttons as they are. With a finger on a cover, X's timeline can be pulled down to refresh it and X's video viewer pulled shut. All of this also works if the cover goes away under the finger because its media turned out harmless. X's elements hear of the real touches for that, while the post and its photo do not, so a long press on a cover does not open X's menu for the photo beneath it.
- **Back** closes the panel or the painting first, one at a time.
- **Classifier:** WebAssembly in a worker, and a second worker while the first is busy. A phone's GPU is slower (250 ms instead of 200 ms a picture) and some calculate wrongly without saying so. A timeline with 24 pictures is checked in 2.4 s instead of 5.8 s.
- **Popup, settings, and block page** fit the screen, name Android's menus, and have buttons large enough for a finger. The buttons of the lock dialog stand apart: a lock cannot be taken back. “Open settings” goes back to the settings tab that is open.

Changes everywhere:

- **On from the start:** a new installation has adult-site blocking on, and X protection at labels + classifier, Balanced. SafeSearch and all the rest stay off, and nothing is locked. An update changes no setting, nor does installing again over settings that are still there.
- **Settings in two tabs:** each save sends the whole list of sites, so an older tab undid what a newer one had changed. A save now compares first, and shows the present list instead. A refused change is explained in the card that was edited, not only at the top of the page.
- **Numbers of a locked site** count once the field is left, or its tab or the whole browser is closed. Before, the 3 on the way to 30 minutes was saved, and a locked limit cannot go up again.
- **Cooldowns go on during sleep** on phones, and on computers whose browser clock stops then, which is all but Windows. There a clock set ahead can open a blocked site until the next website gives the time, and then it closes again. Locks still wait for a website to confirm the time.
- **Bios of flagged accounts** are hidden in the profile header that X sends to phones, too.
- **Private windows:** a picture checked for a private window no longer ends up in Firefox's cache on the disk. The background page that downloads it is never private itself, so it has to ask for that.

Known limits on phones:

- X's own app and other browsers are not covered. Without a right-click menu nothing can be hidden by hand.
- Of a video beyond the 40, a scene that its thumbnail does not show is missed.
- Tabs that Firefox has unloaded do not show up for an add-on, so they stay in the list when a site's time is up. A block holds in them.
- Reader View cannot be asked whether it is on the screen. While its tab is the selected one, time on Firefox's own home screen counts too, and leaving Firefox costs up to 40 seconds.

## Previous milestone: 0.5.1

0.5.1 restores X protection after X's late-2026 rewrite of its web client, and adds a live check that runs Custos in Zen against the real x.com (`npm run live`, see `tools/live/README.md`). Before the fix, that check found that Custos read no posts from X's data and tracked none of the post media on screen (a profile, a video post, a photo post, a news account).

What X changed (observed on x.com, 13–14 December 2026):

- The new client renders without `data-testid` attributes. A post is a `div[role="article"][data-href="/<user>/status/<id>"]` around an `<article role="none">`; its parts carry ids ending in `-author`, `-text`, `-attachments`, and `-counts`; the like button is `[data-engagement-action="like"] > button[aria-pressed]`; the profile name is an `h1`.
- The first screen of posts is rendered on the server. Its data arrives in inline scripts that run and remove themselves, so there is no GraphQL response for it. Later pages use GraphQL, which moved to `api.x.com/graphql/<id>/<Operation>`.
- Post media moved to `media_entities2` (`legacy.entities.media` keeps only link stubs). An account's `possibly_sensitive` sits at the user's root, interstitials in `profile_metadata`, and pictures in `avatar.image_url` and `banner.image_url`.
- Images on the page use `?format=jpg` where X's data says `.jpg`.
- A photo's own wrapper is `inert`, and the photo link is a sibling `a.absolute.inset-0.z-10` drawn over it. X acts when the pointer goes down, not on the click; a press on a photo opens X's photo viewer.

Open:

- The private corpus gate. It needs the pictures on disk, and the adult ones used here were scored in memory and not kept. By the same rule, Balanced hides 145 of those 148, or 97.97%; the gate asks for 98%.

Known limits:

- With X labels only, an element that X reuses for another post keeps its cover.
- X tabs that are open when protection is switched on, or when Custos is installed or updated, need a reload. Until then X's labels are missing for the posts they already show; the classifier checks those posts all the same. The settings page says so when protection is switched on.
- A live broadcast is judged by its thumbnail at the moment it is checked, not by what it shows later.
- A player is shown after three failed checks, so that a check that keeps failing never hides a video for good. It is checked once more when it plays. A player without a thumbnail, in a post with several videos, cannot be told apart from the others and ends there too; none was seen on X.
- A video hidden by hand stays in view if X's player shows another picture than the one it was hidden by; none was seen on X.
- Lenient misses more: it hides 134 of the 148 adult pictures, and shows one 2D video that Balanced and Strict hide.
- When Firefox replaces Custos with a new version, it first takes away the old one's styles. Hidden media in an open X tab then shows for about 0.15 s, until the new version covers it.
- A mark made in 0.5.0 on a video with a thumbnail its author chose holds for that picture only, because 0.5.0 never looked at the video's frames. The video is hidden again if its frames call for it, and can be marked again.

## Limits

- A page whose own listener comes before Custos's (registered for the capturing phase) still asks “Leave page?” in Firefox when its limit is reached. Nothing waits for it, and Custos tries again each time its tab is used.
- No domains or media are sent to a classification/list service. Media pixels, scores, and account flags stay transient; manual choices, locks, and reveal usage stay in local extension storage. Only the maintainer update command downloads the upstream list.
- The domain list cannot identify every adult page or newly created domain. SafeSearch covers four engines only. The settings lock does not prevent browser-level add-on disabling/removal or a user editing their own profile.

## Release

0.5.5 is public on addons.mozilla.org since 19 December 2026 (tag `v0.5.5`), as an update of the listed add-on, with the source archive. The signed files were tested in Firefox 162.0.1: the update from 0.5.4 keeps rules, settings and locks, post media shows again on X with labels only and with protection off, and a fresh install starts protected.

0.5.4 is public on addons.mozilla.org since 17 December 2026 (tag `v0.5.4`), as an update of the listed add-on, with the source archive and an updated privacy policy. 0.5.3 was public from 16 December 2026 (tag `v0.5.3`).

## Recommended next steps

1. Run the live check signed in whenever X looks different (`npm run live -- attach`, then browse the home timeline, a Media search and a profile's media tab with videos opened from the grid, a post, and your own profile), and add fixtures for anything it finds (`--capture` on a logged-out run, or a page's JSON report).
2. Smoke-test in Zen against live X, signed in: aliases in posts, user cells, hover cards, and profile headers, collapsed replies, the blur in the photo viewer, and link-preview cards. The live check covers discovery and covers; these need a look.
3. Collect more adult videos and drawings that slip through or are wrongly hidden (the live report now lists every look and score), and measure both missed content and false positives before further threshold changes. The drawn adult test set has only 28 pictures. Keep private media out of Git.
4. Consider further gaps: embedded tweets on other sites (content scripts run only in top-level X frames), direct `pbs.twimg.com` / `video.twimg.com` media opened in a tab, and alternative X front-ends.
5. Once Mozilla lets the change that Firefox Nightly 164 tests (`gfx.video.force-aimage-reader-android`) into regular Firefox (bug 2103142, no version set), check on a phone that a canvas gets a video's frames. Custos then reads them without WebGL by itself, and the limit of 40 videos no longer applies; the README, the store texts, and the block of code around `mayReadVideo()` can lose their notes about it once older versions have gone.
6. The package is 47 MB, nearly all of it paintings. As WebP they would look the same at about 29 MB for everything, which matters most to phones on mobile data.
