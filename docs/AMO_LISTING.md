# addons.mozilla.org listing

Copy for the Custos listing and the notes for Mozilla's reviewers. Keep it in step with the README when features change.

These texts are for 0.5.2 and go online together with it. Online until then are those of commit `8f536cd`: the same, but with an “optional” classifier and without the paragraphs about phones and about what is on from the start.

## Basics

- **Name:** Custos – Porn Blocker & NSFW Filter (the listing name; the add-on itself is still called Custos in Firefox). A plain name rarely comes up in search, so the subtitle carries the words people search for. AMO allows up to 50 characters. After uploading a new version, check the listing name is unchanged; if an upload ever resets it to the manifest's name, set it again in the Developer Hub.
- **Slug:** `custos`. Both versions were submitted through the API (`web-ext sign --channel listed --amo-metadata`): 0.5.0 on 6 October 2026 from tag `v0.5.0`, and 0.5.1 on 16 December 2026 from tag `v0.5.1`, with new descriptions and screenshots 1, 4, 5, and 6. The upload does not set the privacy policy, the contributions URL, or the screenshots; they have their own API calls (or use the Developer Hub). The API takes roughly one screenshot per hour.
- **Categories:** Privacy & Security; Social & Communication
- **Tags:** content blocker, privacy, social media, twitter (AMO accepts only tags from its fixed list)
- **Compatibility:** Firefox 140 or later, and Firefox for Android 142 or later. The `gecko_android` key in the manifest makes AMO list the add-on for Android; the choice cannot be changed in the Developer Hub or through the API. Until 0.5.1 that was an accident: the key was only there to keep `web-ext lint` quiet about `data_collection_permissions`. 0.5.2 is the first version tested on a phone and made to work there.
- **License:** MIT
- **Homepage:** <https://github.com/PietroFilippo/Custos>
- **Support site:** <https://github.com/PietroFilippo/Custos/issues>
- **Contributions URL:** <https://buymeacoffee.com/custosaddon> (API field `contributions_url`; AMO accepts the address only without `www.`). The page must be public first: Buy Me a Coffee hides it until payouts are set up.
- **Privacy policy:** [PRIVACY.md](../PRIVACY.md), with its headings as bold lines and the permissions table as a list. AMO drops headings and shows a table as raw text.
- **Icon:** upload `icons/icon-128.png` under Images in the Developer Hub. AMO does not take the listing icon from the manifest's SVG; without an upload it shows a default puzzle piece.

## How AMO's search reads these texts

AMO finds an add-on only when **all** the words somebody types stand in the same text: the name, the summary, or the description (read in AMO's source and tested against its search in December 2026). Tags, screenshot captions, and release notes are not searched. A visitor's search reads the English texts and the ones in the visitor's language; “block”, “blocks”, and “blocking” count as one word, “blocker” as another, and in Portuguese “bloqueie” finds “bloquear” while “bloqueia” does not. So keep the words people search for together in the summary, and only use words that are true. On 16 December 2026 the texts were rewritten with that in mind (no new version needed), and within minutes the listing came up for searches it had been missing from: “adult content blocker” 7th of 50, “adult website blocker” 3rd of 46, “porn addiction” 9th of 19, “bloqueador de conteúdo adulto” 1st of 5; “adult content” went from 78th to 22nd.

## Summary (250 characters max)

> A porn and adult content blocker with locks you can't undo in a weak moment. Blocks about 937,000 adult websites, limits your time on distracting ones, and hides or blurs NSFW media on X (Twitter). Nothing you browse leaves your browser.

## Description

> Custos (Latin for “guardian”) is a porn blocker and website blocker that helps you keep custody of the eyes while you browse. It is for people who want to quit porn or stop a porn addiction, and for anyone who wants a cleaner browser. It is a tool for self-control, not a treatment.
>
> **Adult websites.** Block adult content from about 937,000 known pornography sites, using a list bundled with the add-on, and keep Google, Bing, DuckDuckGo, and Brave Search on SafeSearch. Matching happens on your device.
>
> **Site timers.** Give a site a time limit that counts only while its tab is focused. At the limit its tabs close, and it can stay blocked for a while. The block page has no unblock button.
>
> **X (Twitter) protection.** Hide sensitive images, GIFs, videos, and link previews using X's own labels and an on-device classifier. Hidden media is blurred, or covered with a public-domain sacred painting, and one hidden item can hide the rest of the post. “Why hidden?” explains every decision.
>
> **Profile protection.** Blur the profile pictures and banners of accounts X marks as sensitive (or of everyone you don't follow), replace their names with an alias, and fold their replies.
>
> **On your phone too.** Custos works in Firefox for Android. It protects x.com in Firefox, not the X app, and it can check fewer videos than on a computer.
>
> **Ready when you install it.** Adult-site blocking and X protection start on; timers and everything else wait for you. Nothing is locked until you lock it.
>
> **Catholic, if you like.** The paintings are sacred art, and the text of a hidden post can give way to a Catholic quote. Both are off until you turn them on, and you don't have to be Christian to use Custos.
>
> **Locks.** Lock site timers, adult-site blocking, X protection, and the reveal allowance for an hour, a day, a week, 30 days, or until a date. While locked, the protection itself can only get stricter, and how hidden content is shown stays your choice. Changing the system clock does not end a lock early.
>
> **Friction instead of loopholes.** A brief hold-to-reveal with a small daily allowance, and “Not sensitive” marks for classifier mistakes that only take effect a day later.
>
> **Private by design.** No account, no analytics, no server. Media is checked on your device and discarded; settings stay in your browser.
>
> **Please note:** automatic detection is not perfect. It can hide harmless media and miss sensitive media, and the domain list can block a harmless site or miss a new one. Custos lowers exposure; it cannot guarantee that nothing gets through.
>
> Open source (MIT): https://github.com/PietroFilippo/Custos

## Portuguese (pt-BR) listing

AMO search only matches a listing in the language it is written in, so the listing also has a Brazilian Portuguese version. The extension's interface stays in English, and the description says so.

### Name

> Custos – Bloqueador de Pornografia e Filtro NSFW

### Summary

> Bloqueador de pornô e conteúdo adulto: bloqueie 937 mil sites de pornografia, limite o tempo em sites que distraem e esconda ou desfoque mídia NSFW no X (Twitter). As travas não cedem num momento de fraqueza. Nada do que você acessa sai do navegador.

### Description

> Custos (do latim, “guardião”) é um bloqueador de pornografia e de sites que ajuda você a guardar os olhos enquanto navega. É para quem quer parar de ver pornografia ou vencer o vício em pornografia, e para quem só quer um navegador mais limpo. É uma ferramenta de autocontrole, não um tratamento.
>
> **Sites adultos.** Bloqueie o conteúdo adulto de cerca de 937 mil sites de pornografia (pornô) conhecidos, com uma lista que vem com a extensão, e mantenha o Google, o Bing, o DuckDuckGo e o Brave Search no SafeSearch. A verificação acontece no seu dispositivo.
>
> **Limites de tempo por site.** Defina um limite de uso para um site, contado só enquanto a aba dele está em foco. Ao chegar ao limite, as abas fecham e o site pode ficar bloqueado por um tempo. A página de bloqueio não tem botão de desbloqueio.
>
> **Proteção no X (Twitter).** Esconda imagens, GIFs, vídeos e prévias de links sensíveis usando os próprios rótulos do X e um classificador que roda no seu dispositivo. A mídia escondida fica desfocada ou coberta por uma pintura sacra de domínio público, e um item escondido pode esconder o resto do post. O painel “Why hidden?” explica cada decisão.
>
> **Proteção de perfis.** Desfoque as fotos de perfil e as capas de contas que o X marca como sensíveis (ou de todas as que você não segue), troque os nomes delas por um apelido e recolha as respostas delas.
>
> **No celular também.** O Custos funciona no Firefox para Android. Ele protege o x.com no Firefox, não o aplicativo do X, e consegue examinar menos vídeos do que no computador.
>
> **Pronto ao instalar.** O bloqueio de sites adultos e a proteção no X já vêm ligados; os limites de tempo e o resto esperam por você. Nada fica travado até você travar.
>
> **Católico, se você quiser.** As pinturas são de arte sacra, e o texto de um post escondido pode dar lugar a uma citação católica. As duas opções vêm desligadas, e você não precisa ser cristão para usar o Custos.
>
> **Travas.** Trave os limites de tempo, o bloqueio de sites adultos, a proteção no X e a cota de revelação por uma hora, um dia, uma semana, 30 dias ou até uma data. Enquanto travada, a proteção só pode ficar mais rígida, e a forma como o conteúdo escondido aparece continua sendo escolha sua. Mudar o relógio do sistema não encerra uma trava antes da hora.
>
> **Atrito em vez de brechas.** Uma revelação rápida segurando um botão, com uma pequena cota diária, e marcações “Not sensitive” (não sensível) para erros do classificador, que só passam a valer um dia depois.
>
> **Privado por design.** Sem conta, sem telemetria, sem servidor. A mídia é verificada no seu dispositivo e descartada; as configurações ficam no seu navegador.
>
> **Atenção:** a detecção automática não é perfeita. Ela pode esconder mídia inofensiva e deixar passar mídia sensível, e a lista de domínios pode bloquear um site inofensivo ou não conhecer um site novo. O Custos reduz a exposição; não garante que nada passe.
>
> A interface da extensão está em inglês.
>
> Código aberto (MIT): https://github.com/PietroFilippo/Custos

## Release notes for 0.5.2

### English

> Custos now works properly in Firefox for Android. It could be installed there before, but had never been tested on a phone.
>
> - On phones: holding the reveal button works, video frames are really checked, a site's time counts only while its page is on the screen, and a site whose time is up shows the block page instead of leaving Firefox without a tab. The popup and settings fit the screen, and pictures on X are checked about twice as fast.
> - On phones Custos can check the frames of up to 40 videos until you restart Firefox; it judges the others by their thumbnail. Mozilla is testing a change in Firefox that would end this limit.
> - New installations start with adult-site blocking and X protection on. If you already use Custos, your settings stay as they are.
> - Two settings tabs open at once no longer overwrite each other's changes, and a refused change is explained next to the site it is about.
> - Pictures checked for a private window no longer stay in Firefox's cache.

### Portuguese (pt-BR)

> O Custos agora funciona direito no Firefox para Android. Antes já era possível instalá-lo lá, mas ele nunca tinha sido testado em um celular.
>
> - No celular: segurar o botão de revelar funciona, os quadros dos vídeos são examinados de verdade, o tempo de um site só conta enquanto a página está na tela, e um site cujo tempo acabou mostra a página de bloqueio em vez de deixar o Firefox sem nenhuma aba. O popup e as configurações cabem na tela, e as imagens no X são verificadas cerca de duas vezes mais rápido.
> - No celular, o Custos consegue examinar no máximo 40 vídeos até você reiniciar o Firefox; os outros são avaliados pela miniatura. A Mozilla está testando uma mudança no Firefox que acabaria com esse limite.
> - Instalações novas já começam com o bloqueio de sites adultos e a proteção no X ligados. Se você já usa o Custos, suas configurações continuam como estão.
> - Duas abas de configurações abertas ao mesmo tempo não sobrescrevem mais as mudanças uma da outra, e uma mudança recusada é explicada ao lado do site em questão.
> - As imagens verificadas para uma janela privativa não ficam mais no cache do Firefox.

## Screenshots to upload

The files are in [docs/screenshots/](screenshots/), 1280×800, in upload order. They are rendered from the extension's real pages with sample settings and fictional accounts; the photos in posts are CC0 paintings from the Art Institute of Chicago (Monet, *Water Lily Pond*; Salomon van Ruysdael, *River Landscape with a View of Naarden*). The X page is a stand-in without X branding. Captions:

1. `1-x-why-hidden.png`: Hidden media stays in place, blurred, and “Why hidden?” explains the decision. A brief hold-to-reveal and delayed “Not sensitive” marks are optional.
2. `2-x-sacred-art.png`: Optionally cover hidden media with a public-domain sacred painting. Replies from accounts X flags as sensitive fold into one line under an alias.
3. `3-popup.png`: The toolbar popup shows what is on, what is locked, and the timer for the current site.
4. `4-settings-overview.png`: Settings start with an at-a-glance summary. Site timers count only while the tab is focused, and locks keep rules from being loosened.
5. `5-settings-x-protection.png`: X labels alone, or labels plus an on-device classifier with three sensitivities. While locked, the level can only go up.
6. `6-settings-hidden-media.png`: Choose how hidden media looks and behaves, set a small daily reveal allowance, and allow “Not sensitive” marks for classifier mistakes.
7. `7-block-page.png`: A blocked site shows when it becomes available again. The page has no unblock button.

## Notes for reviewers

> **Source code.** The upload contains code bundled by esbuild (`classifier-runtime.js`, `classifier-worker.js`: `@tensorflow/tfjs-core`, `@tensorflow/tfjs-converter`, and the WebGL/WASM/CPU backends from TensorFlow.js 4.22.0, loading the image classifier in `model/`). The model is data, not code: a SwiftFormer-XS from <https://huggingface.co/OwenElliott/image-safety-classifier-xs> (MIT), converted by `scripts/convert-model.mjs`; details in `model/README.md`. The source archive is the tagged repository. To reproduce the package: Node.js 22, npm 10, `npm ci`, `npm run package`; the result is `artifacts/custos-<version>.zip`. Paintings are re-encoded (JPEG 82) if smaller, `sacred-art-list.js` is generated from `assets/sacred-art/CREDITS.json`, and the files in `wasm/` come unchanged from the npm package `@tensorflow/tfjs-backend-wasm`. Every other file is copied with LF line endings. No build step downloads anything.
>
> **Permissions.** Host access to all sites: site timers and adult-domain blocking apply to any site the user adds or the bundled list contains; the `Date` header of HTTPS responses is read so that changing the system clock does not end a lock. `webRequestBlocking`: block adult domains, enforce active site-timer cooldowns (subframes too), and redirect search pages to SafeSearch before they load. `webRequestFilterResponse`: read X's GraphQL responses (on `x.com`, `api.x.com`, `twitter.com`, and `api.twitter.com`) for X's own sensitive-media labels and account flags; responses are passed through unchanged. A content script reads the data in server-rendered X pages. `scripting`: start the content scripts in X tabs that were open before the add-on started; on Android (no `windows` API), ask the page of a limited or blocked site whether it is visible. `menus`: “Custos: hide…” items on X. `alarms`: closing a site's tabs at its limit, saving counted time, and delayed marks.
>
> **CSP.** `wasm-unsafe-eval` is required by the bundled TensorFlow.js WebAssembly backend (`wasm/`), used on phones and while WebGL is unavailable or starting. No remote code is loaded; model, WebAssembly binaries, and domain list are packaged.
>
> **Data.** No data is collected or transmitted (`data_collection_permissions: none`). The only requests the add-on makes are for media files on X's servers (`pbs.twimg.com`, `video.twimg.com`, and `*.video.pscp.tv` for thumbnails of live broadcasts), fetched without credentials and classified locally. For a video, `x-video-frames.js` reads the MP4 index and a few key frames with byte-range requests and decodes them with WebCodecs; if that fails, on Android (no WebCodecs), and for “Not sensitive” marks, a hidden `<video>` loads the file.
>
> **Testing.** Both protections are on after a new installation. X protection: open x.com/NASA (no login); media blurs until checked. Adult blocking: open any domain from `data/adult-domains.txt.gz`. Site timers: add a site in settings. In Firefox for Android, the popup is under Extensions in the menu.
