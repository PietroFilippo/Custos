# Custos privacy policy

*Last updated: 17 December 2026*

Custos does not collect, sell, or share any data. It has no account, no analytics, no telemetry, and no server of its own. Everything it does runs inside your browser.

## What stays on your device

Custos saves its settings in your browser's extension storage (`browser.storage.local`):

- site rules, the time counted on each site, cooldowns, and locks;
- the adult-site and SafeSearch settings;
- X protection settings, manual hides, “Not sensitive” marks, and the daily reveal usage;
- the last server time Custos has seen, which keeps locks from ending early when the system clock is moved.

While a site with a time limit is in front, Custos also keeps that site, its tab, and when counting started in the browser's session storage, which is cleared when the browser closes. On Android it also keeps a list there of the videos on X it has checked since Firefox was started, with their scores.

This data never leaves your browser. Removing the add-on deletes it.

## What is processed and then discarded

- **Media on X.** To check an image, Custos downloads it from X's media servers (`pbs.twimg.com`, and `*.video.pscp.tv` for the thumbnail of a live broadcast). To check a video, it also reads small parts of the video file (`video.twimg.com`), enough for a few frames; where that does not work, and when you mark a video “Not sensitive”, it loads the file as a player would. These are the pictures and videos the X page shows, mostly in a smaller size, requested without cookies. The on-device model scores them inside the extension. Pixels are discarded right away; scores are kept only in memory, in a short cache of recent results, and on Android, for videos, until the browser closes. Custos writes neither to disk and sends neither anywhere. Firefox may keep a downloaded picture in its own cache for a while, as it does with the pictures a page shows; for private windows Custos tells it not to.
- **X's own responses.** Custos reads X's sensitive-content labels and account flags from the responses X sends to the page. In that tab it matches post and account IDs, original posts, media addresses and video files so that a warning can apply even when it arrives separately. For profile protection it also uses account handles, pictures and banners, whether X flags the account or its name or bio has an explicit marker, whether you follow it, and your own handle. These matches stay in the tab's memory and disappear when you reload X.
- **Web addresses.** To apply your site timers and the adult-site block, Custos checks the address of the pages you open against your rules and against a list of adult domains bundled with the extension. Your browsing history is not recorded, and nothing is looked up online.
- **Server time.** Custos reads the `Date` header of responses your browser already receives. It sends no extra requests for this.

## Network requests

Custos itself only requests media files from X's media servers, for on-device checks. It loads no remote code. The adult-domain list and the classifier model are bundled with the extension and change only when the extension is updated.

The settings page has a link to Buy Me a Coffee, for those who want to support Custos. Nothing is loaded from that site or sent to it unless you open the link; there, its own privacy policy applies.

## Permissions

| Permission | Why Custos needs it |
|---|---|
| Access to all websites | Count time on the sites you add, close their tabs at the limit, block adult domains, enforce SafeSearch, and protect media on X. |
| `webRequest`, `webRequestBlocking` | Block adult domains, keep sites blocked by a timer from loading, and redirect search pages to SafeSearch before they load; read the `Date` header of responses. |
| `webRequestFilterResponse` | Read X's responses for sensitive-content labels and account flags. |
| `webNavigation`, `tabs` | Notice which site the focused tab shows, and send blocked sites to the block page. |
| `scripting` | Start X protection in X tabs that were already open when Custos started. On Android, ask the page of a site you limit or block whether it is on the screen. |
| `storage` | Save your settings on this device. |
| `alarms` | Close a site's tabs at its limit, save counted time, and apply “Not sensitive” marks on time. |
| `menus` | The right-click “Custos: hide…” items on X. |

## Contact

Questions or concerns: open an issue at <https://github.com/PietroFilippo/Custos/issues>.

If this policy changes, the new version will be published in this file with a new date.
