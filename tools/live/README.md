# Live check against X

`npm run live` runs Custos against the real x.com and reports whether the X protection still works. It needs no browser-control extension.

X changes its web client without notice. Late in 2026 it shipped a rewrite with no `data-testid` attributes, server-rendered posts, and GraphQL moved to `api.x.com`, and Custos stopped seeing posts. This check finds that kind of change in under a minute, and says which part broke.

There are two ways to run it:

- **Automated, logged out** (`npm run live`): a separate Zen (or Firefox) instance with a throwaway profile, driven over [WebDriver BiDi](https://w3c.github.io/webdriver-bidi/), which Gecko browsers speak natively. Nothing to click.
- **Signed in** (`npm run live -- attach`): in your everyday Zen, where you are already signed in to X, while you browse. Nothing is under remote control and you never sign in again.

Signing in to X in an automated browser is not an option: X refuses browsers under remote control (“Something went wrong”), and repeated attempts get sign-in blocked for a while (“Sorry, you are not allowed to log in at this time”).

Run `npm run build` once first (the check needs the generated classifier files).

## Automated, logged out

```sh
npm run live                               # check x.com/NASA
npm run live -- https://x.com/NASA/media   # check specific pages
npm run live -- --mobile                   # the same on X's website for phones
```

Your everyday Zen can stay open: the check starts a separate instance. Set `CUSTOS_BROWSER` to use another executable.

Logged out, X shows fewer posts and no sensitive media, so also run the signed-in check before a release.

## Signed in, in your everyday Zen

```sh
npm run live -- attach
```

It builds a test copy of Custos in `artifacts/live/attach-addon/`, starts a small report server on `127.0.0.1`, and prints these steps:

1. In `about:addons`, turn off Custos. Your rules and settings stay as they are, but while it is off they do not apply; the test copy protects X meanwhile.
2. In `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and choose `artifacts/live/attach-addon/manifest.json`.
3. Reload your X tabs and browse X as usual.

Each page is checked 12 seconds after it opens, again after you scroll, and when X opens a dialog such as its photo viewer, and the results print as you go. Press Ctrl+C when you are done, then turn Custos back on. The test copy goes away when you remove it in `about:debugging` or restart Zen.

Use `node tools/live/run.mjs attach labels` for X warnings alone or `node tools/live/run.mjs attach full` for warnings plus the local classifier. Check the printed settings before loading the temporary add-on.

In a report, `background.posts` keeps the search observation alongside recent viewer results. `possiblySensitive` is X's post field. `custosLabeled` describes that response alone. `authorFlag` gives the time and operation of a matching account warning seen since the document loaded. Under `page.media`, `labeledPost` and `labeledUrl` reflect what the tab knows across responses. A `labelOrigin` of `account` or `source` identifies a match across responses. The recorder keeps a bounded history in memory, so a missing entry cannot rule out an earlier warning.

The test copy is named “Custos (live test)” and has an ID and storage of its own, with the test settings below, plus what you would use while browsing: paintings over hidden media (`--blur` for the plain blur) and 30 seconds of temporary reveals a day. It never touches your installed Custos: Firefox deletes an add-on's data when a temporary add-on with the same ID is removed. It also has the `management` permission, which the packaged add-on does not, only to see whether your installed Custos is still on; both on one page would spoil the results, so that fails the check.

Run `npm run live -- attach` again any time. If the test copy did not change, the loaded one keeps working; if it did, the harness tells you to click **Reload** under it in `about:debugging`.

## Options

| Option | Meaning |
| --- | --- |
| `--settings=full\|labels\|off` | The test copy's settings. `full` (default) is X labels + classifier + profile protection. |
| `--wait=12` | Seconds to wait after a page opens. |
| `--scroll=2` | Automated: how many screens to scroll, so more posts load. |
| `--headed` | Automated: show the browser window (the default is headless). |
| `--mobile` | Automated: X's website as Firefox for Android gets it (its user agent, a phone's screen, touch). It shows the layout and the data X sends, not the speed or the media support of a real phone. |
| `--no-covers` | Automated: skip the cover check (see below). |
| `--covers` | Attach: run the cover check once per page. It covers every post's media until you reload the tab. |
| `--blur` | Attach: the plain blur instead of paintings. |
| `--capture` | Automated: also save X's API responses and the page markup in the report, for building test fixtures. |
| `--port=47321` | Attach: the report server's port. |
| `--reports=<n>` | Attach: stop after this many reports. |
| `--out=<dir>` | Where to write the report. |

## What it checks

Each page gets a screenshot (`NN.png`, or `NN.jpg` in attach mode), a screenshot after the cover check (`NN-covered.png`, automated), and a JSON report (`NN.json`) in `artifacts/live/<time>/`. The process exits with code 1 if any check fails.

- **Content scripts injected**: Custos's scripts run on the page. The check asks them, since X clears what others write on `<html>`.
- **Tab visible to Custos**: the add-on can address the tab. Zen opens its first window on a placeholder tab it hides from add-ons, so the automated check works in a tab of its own.
- **Other media visible** (with X labels only, or protection off): media without a Custos state is visible. Only the classifier hides media before it was checked.
- **X data read**: Custos recognized posts in X's data, from GraphQL responses or from the data X embeds in server-rendered pages. Posts on screen but none recognized means X changed its data format or where it sends it: compare the `--capture` output with `x-metadata.js`. When signed in, X can show a page from data it loaded earlier; that is a warning, not a failure, if the tab recognized posts since it loaded.
- **Media discovered**: every post image and video on screen (found by its `pbs.twimg.com` / `video.twimg.com` address, independent of X's markup) has a Custos state. Missing states mean X changed its markup: compare with `mediaRootFor` and `postMediaCandidateSelector` in `x-protection-v2.js`.
- **Media decided**: a warning while media in view is still waiting for the classifier. It stays hidden meanwhile; media further down is classified as it scrolls into view. "In view" means on screen and not clipped by a scrolling box, such as the carousel that holds a post's photos.
- **Covers**: the check pretends X labeled every post on screen as sensitive, then verifies that each post image in view is blurred or under a cover. This is the end-to-end test that hiding still lands on the right element.
- **No full-screen cover**: no Custos cover fills the screen. The report's `page.layers` lists X's dialogs and what is drawn at the middle of the screen (structure, sizes and effects, no text), and any media file placed directly in `<html>` or `<body>` (`topLevelMedia`), for when something covers the page.
- **Background errors**: errors logged by Custos's background script.
- **Installed Custos off** (attach): fails if your installed Custos runs on the page too.

## How it works

`run.mjs` copies the add-on to a temporary folder and adds two bridge scripts (`bridge-background.js`, `bridge-content.js`) and the test settings; the packaged add-on never contains them. The bridges apply the settings, record what Custos read and delivered to the page (counts and addresses only), and summarize the page.

In automated runs the harness asks the bridges through a `runtime.connect` port, and `bidi.mjs`, a small BiDi client with no dependencies, drives the browser. In attach mode the page side reports on its own and the background posts each report to the harness's server, which listens only on `127.0.0.1` and accepts only requests that carry the test copy's token (`artifacts/live/attach-token.txt`). Firefox suspends an idle background page; the bridge keeps its records in session storage, so a report after a pause is still complete.

## Chrome: timers, blocked sites and SafeSearch

`npm run build` also writes the Chrome version to `dist-chrome/`. It is not finished. This check tries what is there in a throwaway Chrome without a window. Every address leads to this computer, so nothing is asked of a real site. It takes about a minute:

```sh
node tools/live/chrome-check.mjs
```

- **Timers:** a limit that closes its tab on time, the block afterwards (no request reaches the site, also not from a frame), the end of the block, a page that wants to ask "Leave site?", a blocked page that Chrome loads ahead of time, a site that opens from what it stored in the browser, and limits and blocks with the background worker stopped in between.
- **Adult sites:** on after a new installation, no request to a listed site, the site's name on the block page, a similar name that is not listed, and off again.
- **SafeSearch:** the strictest setting on all four search engines, also where the address already has another one.

## Chrome: the label test

Firefox lets Custos read X's replies in the network layer. Chrome does not, so there a script inside X's own page has to read them. `chrome-labels/` is a small test extension that shows whether this works for signed-in visitors: whether it gets every reply (Chrome's own request counter checks it), whether `x-metadata.js` finds X's labels in them, whether they are known before the pictures are drawn, and whether X keeps working. It is not the Chrome version of Custos.

```sh
node tools/live/chrome-labels/selftest.mjs       # a stand-in for signed-in X, in a throwaway Chrome
node tools/live/chrome-labels/selftest.mjs late  # the same, with late delivery and a second run
node tools/live/chrome-labels/selftest.mjs x     # the real X, signed out
node tools/live/chrome-labels/run.mjs            # build the test, and receive its results
node tools/live/chrome-labels/analyse.mjs        # what the results say
```

For the signed-in test, load `artifacts/chrome-labels/extension` in the Chrome you use X in (`chrome://extensions`, **Developer mode**, **Load unpacked**) and follow its checklist. After a new build, click the reload button under it there, with **Developer mode** still on.

X looks as usual while it is installed: as with Custos's X labels alone, only the pictures and videos X marks as sensitive are blurred. X misses some, so once it marks a third of the posts in one reply, as in some searches, everything that comes after stays blurred until you go back to Home. A picture without any data from X stays blurred as well, and the results count it.

The test leaves X's sign-in pages alone, and reads nothing until someone is signed in. It notes counts, times, the names of data fields and scrambled numbers, no names, texts or addresses, and the results stay in `artifacts/chrome-labels/`.

## Privacy

Reports and screenshots in `artifacts/` show the pages you checked, including your timeline in attach mode. They never leave this computer, and Git ignores the folder.
