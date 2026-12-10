# Nano Banana Redo

Two zero-backend web apps built on Google's Gemini image models (the "Nano Banana"
family), modeled after the Google AI Studio UI:

1. **Generator** (`nano-banana.html` / `index.html`) — **Abigail Chase** fan-art
   generation with auto-retry until the target image count is reached.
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

## Retry behavior

| Outcome | Counts against the attempts cap | Action |
|---|---|---|
| Image(s) returned | yes | collect, continue until target |
| Safety/moderation block (`PROHIBITED_CONTENT`, `IMAGE_SAFETY`, …) | yes | retry immediately |
| Response with no image (text refusal) | yes | retry immediately |
| 429 rate limit | no | wait (honors server `retryDelay`, else exponential backoff), retry |
| 5xx / network error | no | exponential backoff, retry (gives up after 6 consecutive) |
| 400/401/403/404 (bad key, no model access) | — | abort with a clear message |

The **Stop** button aborts instantly, including mid-request and mid-backoff; collected
images are kept.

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
