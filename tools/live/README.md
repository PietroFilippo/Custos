# Live check against X

`npm run live` runs Custos in a real Zen (or Firefox) against the real x.com and reports whether the X protection still works. It needs no browser-control extension: Gecko browsers speak [WebDriver BiDi](https://w3c.github.io/webdriver-bidi/) natively, and BiDi can install an unpacked add-on as a temporary add-on, as `about:debugging` does.

X changes its web client without notice. Late in 2026 it shipped a rewrite with no `data-testid` attributes, server-rendered posts, and GraphQL moved to `api.x.com`, and Custos stopped seeing posts. This check finds that kind of change in under a minute, and says which part broke.

## Usage

Run `npm run build` once first (the check needs the generated classifier files).

```sh
npm run live -- login                      # once: sign in to X in a dedicated test profile
npm run live                               # check x.com/home and x.com/NASA/media while signed in
npm run live -- https://x.com/NASA         # check specific pages
npm run live -- --anon https://x.com/NASA  # logged out, in a throwaway profile
```

`login` opens an ordinary Zen window, not one under remote control, because X's sign-in refuses automated browsers (“Something went wrong. Please try again.”). It starts from a new, empty test profile each time, since X's cookies from an automated session can make its sign-in page stop responding. Sign in, then close the window; the session stays in the test profile.

Without a signed-in test profile the check runs logged out. Logged out, X shows fewer posts and no sensitive media, so a signed-in run is the real test.

Options:

| Option | Meaning |
| --- | --- |
| `--anon` | Logged out, in a temporary profile. |
| `--headed` | Show the browser window (the default is headless). |
| `--settings=full\|labels\|off` | Custos settings for the run. `full` (default) is X labels + classifier + profile protection. |
| `--wait=12` | Seconds to wait after each page loads. |
| `--scroll=2` | How many screens to scroll, so more posts load. |
| `--no-covers` | Skip the cover check (see below). |
| `--capture` | Also save X's API responses and the page markup in the report, for building test fixtures. |
| `--out=<dir>` | Where to write the report. |

Your everyday Zen can stay open: the check starts a separate instance with its own profile. Set `CUSTOS_BROWSER` to use another executable.

## What it checks

Each page gets a screenshot (`NN.png`), a screenshot after the cover check (`NN-covered.png`), and a JSON report (`NN.json`) in `artifacts/live/<time>/`. The process exits with code 1 if any check fails.

- **Content scripts injected**: Custos's scripts run on the page.
- **Tab visible to Custos**: the add-on can address the tab. Zen opens its first window on a placeholder tab it hides from add-ons, so the check works in a tab of its own.
- **X data read**: Custos recognized posts in X's data, from GraphQL responses or from the data X embeds in server-rendered pages. Posts on screen but none recognized means X changed its data format or where it sends it: compare the `--capture` output with `x-metadata.js`.
- **Media discovered**: every post image and video on screen (found by its `pbs.twimg.com` / `video.twimg.com` address, independent of X's markup) has a Custos state. Missing states mean X changed its markup: compare with `mediaRootFor` and `postMediaCandidateSelector` in `x-protection-v2.js`.
- **Media decided**: a warning while media is still waiting for the classifier. It stays hidden meanwhile.
- **Covers**: the check pretends X labeled every post on screen as sensitive, then verifies that each post image in view is blurred or under a cover. This is the end-to-end test that hiding still lands on the right element.
- **Background errors**: errors logged by Custos's background script.

## How it works

`run.mjs` copies the add-on to a temporary folder and adds two bridge scripts (`bridge-background.js`, `bridge-content.js`) and the test settings. The copy is installed in the browser; the packaged add-on never contains the bridges. The bridges apply the settings, record what Custos delivered to the page (counts only), and answer the check's questions through a `runtime.connect` port. `bidi.mjs` is a small BiDi client with no dependencies.

## Privacy

`.live-profile/` holds the test profile with your X session cookies, and `artifacts/` holds screenshots and reports, which show your timeline when signed in. Both are ignored by Git; keep them on this computer. Use a dedicated or secondary X account if you prefer.
