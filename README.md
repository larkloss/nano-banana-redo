# Nano Banana Redo

Two zero-backend web apps built on Google's Gemini image models (the "Nano Banana"
family), modeled after the Google AI Studio UI:

1. **Generator** (`nano-banana.html` / `index.html`) — fan-art generation, one
   **subject** (character) at a time, with auto-retry until the target image count is
   reached.
2. **Region editor** (`nano-banana-edit.html` / `edit.html`) — 局部重绘: upload an
   image, select region(s) with rectangle/ellipse/lasso tools, and have the model
   re-render only that region — everything outside stays pixel-identical.

Its core feature is an **auto-retry engine**: when a generation fails (safety/moderation
block, empty response, transient API error), it automatically re-runs until the target
number of images is collected — no human intervention needed.

## Quick start — no install needed

Download [`nano-banana.html`](./nano-banana.html) (generator) or
[`nano-banana-edit.html`](./nano-banana-edit.html) (region editor) — each is one
self-contained file, all JS/CSS inlined — and double-click to open in your browser.
That's it — no npm, no server.

Paste your [Google AI Studio API key](https://aistudio.google.com/apikey) into the
**API key** field in the right-hand settings panel, enter your prompt, and hit **Run**.

To use it from any device with your prompts, settings and reference photos synced, deploy
it to Cloudflare Workers behind a password — free, see [DEPLOY.md](./DEPLOY.md). Every push
to `main` redeploys it automatically.

## Quick start — with npm

```bash
npm install
npm run dev
```

> The API key is stored in your browser's localStorage and sent directly from the browser
> to the Gemini API. This is fine for personal/local use — never deploy this app publicly
> with your key baked in.

## Features

- **Subjects**: the tabs above the prompt say who the pictures are of. Each subject has
  its own prompt — the modules with their variants, and the plain prompt — and its own
  reference photos; choosing another tab swaps all of them. "+ New subject" starts one
  empty or with a copy of the current subject's prompt (reference photos are never
  copied); a subject can be renamed, and any but the first deleted (its prompt and photos
  go with it; pictures already made stay). What the app held before there were subjects is
  the first one, "Abigail". Model, sizes, keys and the gallery are shared; a picture is
  saved under the name of the subject it was made for. The tabs are locked during a run
  and while the edit studio is open.
  Every subject is stored as entries of its own (there is no stored list), so two devices
  — or two tabs — that each make a subject keep both, and a deleted subject leaves a mark
  that carries the deletion to the other devices. Where one device deleted a subject and
  another changed it, the question which version wins is answered for the whole subject
  (name, prompt and photos together); any other question is about the one thing it names
  (the name, the prompt or the photos), and leaves what the other device did to the rest.
  Subjects follow the cloud sync; the settings file carries their prompts and the
  deletions (no photos), and does not take away a subject that only the browser has. With
  two tabs open on one settings file, the tab an edit is made in writes the file. Which
  tab a browser is on is its own, and is not synced.
- **Models**: Nano Banana 3 (`gemini-nano-banana-3`, the default), Nano Banana 2.1
  (`gemini-nano-banana-2.1`), Nano Banana Pro (`gemini-3-pro-image-preview`)
- **System instructions**: optional AI Studio-style instruction box below the model
  selector, sent as `systemInstruction` with every attempt (auto-falls back to prepending
  it to the prompt if a model rejects the field)
- **Aspect ratio**: Auto (model decides / follows reference) or explicit — 1:1, 2:3, 3:2,
  3:4, 4:3, 4:5, 5:4, 9:16, 16:9, 21:9 (+ 1:4, 4:1, 1:8, 8:1 on Gemini 3.x)
- **Image size**: 1K / 2K / 4K (Gemini 3.x models; hidden for 2.5)
- **Output format**: PNG (as returned by the API) or JPG (converted client-side via canvas)
- **Reference images**: optional, up to 6 — drag & drop onto the prompt area or click "+";
  sent as inline image parts before the text prompt for character consistency
- **Target count + attempts cap**: pick how many images you want (1–12); the engine keeps
  rerunning failed attempts until it collects that many or hits the configurable max-attempts
  safety cap (so a permanently blocked prompt can't burn quota forever)
- **Dual-lane parallel generation**: add an optional second API key and two requests run
  concurrently, sharing the same target count and attempts cap. Each lane backs off
  independently on rate limits, and if one key dies (invalid/blocked) the other lane keeps
  going. Note: Gemini rate limits are per Google Cloud *project*, so the two keys must come
  from different projects to actually double throughput
- **Gallery**: lightbox view, per-image download, download-all as zip
- **Edit studio's model**: the studio starts on Nano Banana 3 at the High thinking level,
  whatever the main page draws with and thinks at. The thinking level is the studio's own
  choice (remembered once changed there); the model menu switches the model for the chain,
  and a chain opened again goes on with the model of its last edit. Only where Nano Banana 3
  cannot be asked from the browser (no Google key and no Vertex AI set up) does the studio
  start on the main page's model. "+ <subject>'s reference photos" sends the photos of the
  subject the main page is on; an edit tried again sends the ones it was first sent with
- **Paint area** (edit studio, Nano Banana 3): brush over what should change and say what to
  do there; only the painted area is taken from the model's answer, the rest of the picture
  stays the original, pixel for pixel
- **Zoom**: the large view and the edit studio's stage have − / + / Fit / 100% buttons;
  Ctrl/⌘ + wheel or a pinch zooms about the pointer, a drag pans. Zoom is display only
- **Light on memory**: while the tab is open, pictures are kept in the browser's own storage
  for the page (IndexedDB — on your device, never uploaded) instead of in memory, and lists
  and cards show reduced copies; the large view, downloads and what is sent to the model are
  always the picture itself. The stored pictures are deleted when the gallery is cleared or
  the tab is closed (left-overs are removed the next time the app starts)
- Settings, prompt, and API key persist across reloads (localStorage)

## Vertex AI access (Google Cloud)

Google's picture models can also be reached through **Vertex AI** in your own Google Cloud
project instead of with a Gemini API key: choose **Vertex AI (Google Cloud)** under *API keys*
in the settings panel. Requests then go straight from the browser to Vertex AI, signed in with
your Google account, and three more settings appear under *Picture*: **People** (adults and
children / adults only / let the model decide), **Prominent people** (allowed / blocked) and
**Content filters** (off / Google's default). They are sent with every picture request —
generations, studio edits and painted edits. OpenAI's and xAI's models, "find the object" and the video page are
not affected; they keep using their keys.

One-time setup (the panel has the same steps, with the address to copy):

1. In the Google Cloud console, pick or create a project with billing and enable the
   **Vertex AI API** (the console may call it "Gemini platform API"; its fixed name is
   `aiplatform.googleapis.com`). The project's ID — not its name — goes into the panel.
2. Give your Google account the role `roles/aiplatform.user` in that project (shown as "Agent
   Platform User", formerly "Vertex AI User"). A project's owner already has it; anyone else
   also needs "Service Usage Consumer".
3. In the same project, under *APIs & Services → Credentials* (the console asks you to set
   up the consent screen first: any app name, your e-mail), create an **OAuth client ID**
   of the type *Web application*, with the address of the hosted page as an *Authorised
   JavaScript origin*. The client ID goes into the panel; no client secret is needed.
4. The consent screen: with the audience *Internal* (possible when the project belongs to an
   organisation) nothing more is needed; while it is *External* and in *Testing*, add your
   Google account as a test user (Google then asks for your consent again every seven days).
   The first time, Google's window may say "Google hasn't verified this app": choose Continue.
5. Allow pop-ups for the site, so that a long run can renew the sign-in on its own.

Good to know:

- It only works on the hosted site: Google does not sign in a page opened from disk.
- If this browser is signed in to more than one Google account, fill in the account's e-mail
  in the panel: otherwise the hourly renewal stops at "choose an account" and the run waits.
- If Google's sign-in window shows an error instead of a sign-in, the error names the cause:
  `origin_mismatch` (the page's address is not among the client's authorised JavaScript
  origins), `invalid_client` (the client ID is wrong), `access_denied` (the consent screen is
  in Testing and the account is not a test user), `org_internal` (the audience is Internal
  and the account is not in the organisation). The panel's guide lists them too.
- The two people settings are permissions, not exemptions: Google's filters still apply. When
  Google says which filter turned a picture down (children, prominent people), the page says
  so. If a model refuses the request over "Prominent people: Allowed" or over the request for
  a lossless PNG, the page sends it again without that field (leaving the first out means
  "allowed" as well) and carries on.
- "Adults and children" may need Google to approve the project for it; if pictures with
  children keep being refused, that is why.
- **Content filters** are Google's `safetySettings`: hate, harassment, sexually explicit and
  dangerous content, judged in the text and in the picture — eight filters. "Off" (the
  default here) sends each as `OFF`; "Google's default" says nothing about them. Under the
  setting the panel checks what the next request says — all three settings — against the
  least restrictive there is, and shows what the last request Google took said, field by
  field. A model that refuses `OFF` is asked again with `BLOCK_NONE`, then without the
  picture categories, then without the setting; the tab remembers what the model took (for
  the project ID in use), the panel and the studio's Vertex note say so in amber, and a
  button asks with `OFF` again. Other models used from the tab (in the studio, say) are
  listed with what their next request says. While a run or a studio edit is under way the
  three settings — and opening a settings file — are locked: it keeps what it started with.
  "Took" means Google did not turn the request away — a picture can still be refused: nobody
  can turn off Google's filters for child safety, for personal data and for what its policy
  forbids outright (sexually explicit pictures among it), or the model's own refusals. With
  a Gemini API key none of this is sent.
- With more than one request at a time, a studio edit and a run for a single picture are sent
  that many times at once — you get, and pay for, that many results.
- Signing in from the deployed site works. Should the sign-in window ever say the origin is
  not allowed although the address is listed exactly, the first thing to relax is the
  Worker's `Referrer-Policy: same-origin` header (`worker/index.ts`), to
  `strict-origin-when-cross-origin`.
- 4K pictures are asked for as a stream, as Google advises for large pictures; the picture is
  the same.
- Google signs a page in for about an hour at a time. The page renews the sign-in in its
  last minutes, while requests go on with the current one; if the browser holds the sign-in
  window back until the sign-in has run out, the run pauses and a banner asks for one click —
  nothing is lost, and Stop still works.
- Changing the client ID, or choosing "Gemini API key", signs the page out of Google. While
  a run or a studio edit is under way these settings are locked: it ends on the project and
  sign-in it started with. Other open tabs of the site follow the settings — a tab in the
  middle of a run or an edit when that has ended.
- The project ID and client ID are kept in this browser only and are never synced. The
  sign-in itself is not stored anywhere: it lives in the tab's memory and goes to Google only.

## Retry behavior

| Outcome | Counts against the attempts cap | Action |
|---|---|---|
| Image(s) returned | yes | collect, continue until target |
| Safety/moderation block (`PROHIBITED_CONTENT`, `IMAGE_SAFETY`, …) | yes | retry immediately |
| Response with no image (text refusal) | yes | retry immediately |
| 429 rate limit | no | wait (honors server `retryDelay`, else exponential backoff), retry |
| 5xx / network error | no | exponential backoff, retry (gives up after 6 consecutive) |
| No answer within the limit (see below) | no | give the request up, back off, send it again (gives up after 3 in a row) |
| 400/401/403/404 (bad key, no model access) | — | abort with a clear message |

The **Stop** button aborts instantly, including mid-request and mid-backoff; collected
images are kept.

A request that is on its way is shown as that — "waiting for the answer · 1:42", and with
Vertex AI, painted edits, Grok and GPT Image "the answer is arriving" once it comes in — so a
long wait does not look like a page that hangs. A request has no end of its own in a browser,
so on the generator and in the editor each one gets a limit:

- Five minutes without an answer for a picture; eight for a 4K picture (Google asks for at
  least five there), for GPT Image and for Grok at 2k; fifteen for an Omni video, which is
  made before the request is answered at all.
- A large request — reference photos go out as they are — gets a minute more for every 3 MB,
  because a browser does not say how much of a request has left.
- It is a limit on silence wherever the page reads the answer itself (Vertex AI, painted
  edits, Grok, GPT Image, the download of an Omni video): every piece that arrives starts the
  wait afresh, so an answer that is coming in slowly is never thrown away. With a Gemini API
  key Google's library reads the answer, and the page cannot watch it: there the limit covers
  the whole exchange, and is longer for it — seven minutes, seventeen for 4K.
- A request that runs into the limit is given up and sent again, without costing a try. After
  three in a row that key (or Vertex AI request lane) stops and says so; the limit is generous
  on purpose, because a request the page gave up on may still be finished — and billed.
- A look at how far an Omni video is, or its download, is asked for again by itself rather
  than having the video made anew.
- The wait for a Google sign-in is not part of it (the banner covers that — also when it is
  Google's sign-in script that has not loaded yet).
- `?answerLimit=<seconds>` in the address sets another limit, to try things out.

The separate video page (Veo) does not have these limits yet.

## How the region editor works

The Gemini API has no native mask/inpainting parameter, so the editor implements it:

1. Your selection (rectangle/ellipse/lasso shapes, unioned) is rasterized into a
   black/white mask; the model receives `[original image, mask image, instruction]`
   and is told to re-render only the white region.
2. The returned image is scaled to the original size, then **auto-aligned**: nano
   banana outputs are often shifted a few pixels, so a coarse-to-fine grid search
   over the outside-mask pixels estimates the translation (a documented quirk that
   Photoshop users fix with Auto-Align Layers).
3. The aligned result is composited through an **inward-feathered** mask: alpha is
   exactly 0 outside the selection, so outside pixels are bit-for-bit the original;
   the feather ramp hides the seam at the boundary.
4. Results where the model returned the image unchanged (another documented quirk)
   or changed the framing are detected automatically and retried, like moderation
   failures, up to the attempts cap.

Accepted edits become the new base image, so edits can be chained (with Back history).
The whole pipeline runs in browser Canvas — no server, no Python.

## Mock mode (no quota needed)

Append `?mock=1` to the URL to swap the API for a scripted fake, so you can watch the
retry engine work without spending API quota. The generator cycles success → moderation
block → 429 with retryDelay → safety block → empty response → success. The editor cycles
a real masked edit with a deliberate (+5, −3)px misalignment (exercising the aligner
end-to-end) → unchanged-image no-op → 429 → clean edit.

## Scripts

```bash
npm run dev               # dev server (generator at /, editor at /edit.html)
npm run build             # type-check + production build of both pages (dist/)
npm run build:single      # rebuild the self-contained nano-banana.html
npm run build:single:edit # rebuild the self-contained nano-banana-edit.html
npm run build:singles     # rebuild both single-file artifacts
npm run lint              # eslint
npm run preview           # serve the production build
```
