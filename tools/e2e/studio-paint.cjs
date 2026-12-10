// End-to-end check of painted edits in the edit studio (Nano Banana 3's hard
// mask-based editing), in the built app with the model's answers faked: the
// paint tool at any zoom, what is sent, and that the kept picture is the
// original everywhere outside the painted area whatever the answer was.
//
//   npm run build:single                      (the page under test)
//   (cd tools/compositor-bench && python sim.py)   (the pictures it uses, once)
//   node tools/e2e/studio-paint.cjs [--shots[=folder]]
//
// Exits with status 1 if a check fails. --shots saves two screenshots
// (painting while zoomed in, a finished painted edit) to tools/e2e/shots/ or
// the folder given.
//
// The answers are made in a second, empty page from what the app sent: the
// base image with the masked area turned green (an answer that keeps to the
// mask), or changed in the ways a real answer might be — everywhere, as a
// JPEG, at another size, in another shape. Nothing here talks to the real
// model: what it answers to a masked edit (which size, which shape, whether
// it takes the request for a lossless answer) is not known from here, so the
// app's handling of each possibility is what is checked.
const { chromium } = require('playwright')
const fs = require('fs')
const path = require('path')
const B = path.join(__dirname, '..', 'compositor-bench', 'cases') + path.sep
const APP = 'file://' + path.join(__dirname, '..', '..', 'nano-banana.html')
const shotsArg = process.argv.find((a) => a === '--shots' || a.startsWith('--shots='))
const SHOTS = shotsArg ? (shotsArg.includes('=') ? path.resolve(shotsArg.split('=')[1]) : path.join(__dirname, 'shots')) : null
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true })
const shot = (p, name) => (SHOTS ? p.screenshot({ path: path.join(SHOTS, name) }) : null)
const b64 = (c, f) => fs.readFileSync(B + c + '/' + f).toString('base64')
const meta = (c) => JSON.parse(fs.readFileSync(B + c + '/meta.json'))
let pass = 0, fail = 0
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : '')); ok ? pass++ : fail++ }
const near = (a, b, tol) => Math.abs(a - b) <= tol
const r2 = (v) => Math.round(v * 100) / 100
const r4 = (v) => Math.round(v * 10000) / 10000

const NB3 = 'gemini-nano-banana-3'
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${NB3}:generateContent`
const DLG = '[role=dialog]'
const STAGE = `${DLG} [data-zoom-pane]`
const PIC = `${STAGE} img:not([aria-hidden])`
const PAINT = `${DLG} svg[data-paint]`
const GREEN = [0, 200, 80]
// The brush sizes on offer, as a share of the picture's shorter side
const BRUSH = { XS: 0.006, S: 0.02, M: 0.045, L: 0.09 }
// The 2K sizes Nano Banana 3 draws (Google's table), and the limits of a base image
const MODEL_2K = ['2048x2048', '1024x4096', '4096x1024', '704x5632', '5632x704', '1664x2496', '2496x1664', '1752x2336', '2336x1752', '1817x2272', '2272x1817', '1530x2720', '2720x1530', '3061x1312']
const patches = (w, h) => Math.ceil(w / 32) * Math.ceil(h / 32)
const withinLimits = (w, h) => Math.min(w, h) >= 512 && Math.max(w / h, h / w) <= 8 && patches(w, h) <= 4096

// ---- The second page: makes answers, and reads what was sent ----------------
async function makeHelper(browser) {
  const h = await browser.newPage()
  await h.evaluate((GREEN) => {
    const decode = async (data, mime = 'image/png') => createImageBitmap(await (await fetch(`data:${mime};base64,${data}`)).blob())
    const pixels = (bm) => { const c = new OffscreenCanvas(bm.width, bm.height); const x = c.getContext('2d'); x.drawImage(bm, 0, 0); return x.getImageData(0, 0, bm.width, bm.height) }
    const encode = async (canvas, type = 'image/png', quality) => {
      const bytes = new Uint8Array(await (await canvas.convertToBlob({ type, quality })).arrayBuffer())
      let s = ''
      for (let at = 0; at < bytes.length; at += 0x8000) s += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
      return btoa(s)
    }
    // Distance from a pixel's centre to the line a brush was dragged along
    const distance = (pts) => (x, y) => {
      let best = Infinity
      const px = x + 0.5, py = y + 0.5
      for (let i = 0; i < pts.length; i++) {
        const [ax, ay] = pts[i], [bx, by] = pts[Math.min(i + 1, pts.length - 1)]
        const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy
        const t = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0
        best = Math.min(best, Math.hypot(px - ax - t * dx, py - ay - t * dy))
      }
      return best
    }
    window.tools = {
      // An answer to (base, mask), in one of the ways named above
      async answer({ base, baseMime, mask, mode, size }) {
        const [bm, mm] = [await decode(base, baseMime), await decode(mask)]
        const W = bm.width, H = bm.height
        const img = pixels(bm), m = pixels(mm).data, d = img.data
        for (let i = 0; i < d.length; i += 4) {
          if (mode === 'everywhere') { d[i] = 255 - d[i]; d[i + 1] = 255 - d[i + 1]; d[i + 2] = 255 - d[i + 2] }
          if (mode === 'red') { d[i] = 255; d[i + 1] = 0; d[i + 2] = 0 }
          else if (m[i] > 127) { d[i] = GREEN[0]; d[i + 1] = GREEN[1]; d[i + 2] = GREEN[2]; d[i + 3] = 255 }
        }
        const full = new OffscreenCanvas(W, H)
        full.getContext('2d').putImageData(img, 0, 0)
        if (mode === 'on-white') {
          // The same answer with every clear part filled white (a model that hands back an opaque picture)
          const flat = new OffscreenCanvas(W, H), x = flat.getContext('2d')
          x.fillStyle = '#fff'; x.fillRect(0, 0, W, H); x.drawImage(full, 0, 0)
          return { data: await encode(flat), mimeType: 'image/png' }
        }
        if (mode === 'jpeg') return { data: await encode(full, 'image/jpeg', 0.9), mimeType: 'image/jpeg' }
        if (mode === 'model-shape' || mode === 'fixed') {
          // A model that only draws in its own shapes: the one nearest to
          // what it was sent, at its 1K size — or always the one size given
          const SIZES = [[1024, 1024], [512, 2048], [2048, 512], [352, 2816], [2816, 352], [832, 1248], [1248, 832], [864, 1152], [1152, 864], [895, 1120], [1120, 895], [756, 1344], [1344, 756], [1493, 640]]
          const [ow, oh] = size || SIZES.map(([w, h]) => [w, h, Math.abs(Math.log(w / h / (W / H)))]).sort((a, b) => a[2] - b[2])[0]
          const out = new OffscreenCanvas(ow, oh), x = out.getContext('2d')
          x.imageSmoothingQuality = 'high'
          x.drawImage(full, 0, 0, W, H, 0, 0, ow, oh)
          return { data: await encode(out), mimeType: 'image/png', size: [ow, oh] }
        }
        const scale = mode === 'half' ? 0.5 : mode === 'double' ? 2 : 1
        const cut = mode === 'wrong-shape' ? 0.7 : 1
        if (scale === 1 && cut === 1) return { data: await encode(full), mimeType: 'image/png' }
        const out = new OffscreenCanvas(Math.round(W * scale * cut), Math.round(H * scale))
        const x = out.getContext('2d')
        x.imageSmoothingQuality = 'high'
        x.drawImage(full, 0, 0, W * cut, H, 0, 0, out.width, out.height)
        return { data: await encode(out), mimeType: 'image/png' }
      },
      async small(width, height) {
        const c = new OffscreenCanvas(width, height), x = c.getContext('2d')
        x.fillStyle = '#446'; x.fillRect(0, 0, width, height); x.fillStyle = '#fc6'; x.fillRect(40, 40, width / 2, height / 2)
        return encode(c)
      },
      // Line art: black lines and screentone dots on white, like a comic page
      async lineart(W, H) {
        const c = new OffscreenCanvas(W, H), x = c.getContext('2d')
        x.fillStyle = '#fff'; x.fillRect(0, 0, W, H)
        x.strokeStyle = '#000'; x.lineWidth = 6
        let seed = 7
        const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
        for (let i = 0; i < 900; i++) { x.beginPath(); x.moveTo(rnd() * W, rnd() * H); x.bezierCurveTo(rnd() * W, rnd() * H, rnd() * W, rnd() * H, rnd() * W, rnd() * H); x.stroke() }
        x.fillStyle = '#000'
        for (let y = 0; y < H / 2; y += 14) for (let xx = 0; xx < W / 2; xx += 14) { x.beginPath(); x.arc(xx + (y / 14 % 2) * 7, y, 4, 0, 7); x.fill() }
        return encode(c)
      },
      // A picture with transparency: clear in one third, half see-through in
      // another (with colour stored under the clear pixels, as files have)
      async clear(W, H) {
        const c = new OffscreenCanvas(W, H), x = c.getContext('2d')
        const img = x.createImageData(W, H), d = img.data
        for (let y = 0; y < H; y++) for (let xx = 0; xx < W; xx++) {
          const i = (y * W + xx) * 4
          d[i] = (xx * 7) & 255; d[i + 1] = (y * 5) & 255; d[i + 2] = ((xx + y) * 3) & 255
          d[i + 3] = xx < W / 3 ? 0 : xx < (2 * W) / 3 ? 8 + ((xx + y) % 120) : 255
        }
        x.putImageData(img, 0, 0)
        return encode(c)
      },
      // A base image, held against the picture it was made from: how many of
      // its pixels are see-through at all, and how many are not the picture
      // laid on white (to a level, for rounding)
      async onWhite({ base, baseMime, original }) {
        const [bm, om] = [await decode(base, baseMime), await decode(original)]
        const b = pixels(bm).data, o = pixels(om).data
        let clear = 0, off = 0, wasClear = 0
        for (let i = 0; i < b.length; i += 4) {
          if (b[i + 3] < 255) clear++
          const a = o[i + 3] / 255
          if (o[i + 3] < 255) wasClear++
          for (let c = 0; c < 3; c++) if (Math.abs(b[i + c] - (o[i + c] * a + 255 * (1 - a))) > 1.5) { off++; break }
        }
        return { size: [bm.width, bm.height], same: bm.width === om.width && bm.height === om.height, clear, off, wasClear }
      },
      // What was sent, measured: sizes, whether the mask is pure black and
      // white with white exactly where the brush went, and where in the
      // picture the base image comes from (`original`: the picture, when the
      // base image may be a part of it)
      async sent({ base, baseMime, mask, maskMime, stroke, picture, original }) {
        const [bm, mm] = [await decode(base, baseMime), await decode(mask, maskMime)]
        const m = pixels(mm).data, W = mm.width, H = mm.height
        let white = 0, impure = 0, x0 = W, y0 = H, x1 = -1, y1 = -1
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4
          const on = m[i] === 255 && m[i + 1] === 255 && m[i + 2] === 255 && m[i + 3] === 255
          const off = m[i] === 0 && m[i + 1] === 0 && m[i + 2] === 0 && m[i + 3] === 255
          if (!on && !off) impure++
          if (on) { white++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y }
        }
        const out = { base: [bm.width, bm.height], mask: [W, H], white, impure, box: [x0, y0, x1 + 1, y1 + 1] }
        // Where the brush went, in picture pixels
        const unit = Math.min(picture[0], picture[1]), r = stroke.r * unit
        const pts = stroke.points.map((pt) => [pt.x * picture[0], pt.y * picture[1]])
        let origin = [0, 0], scale = [1, 1]
        if (original) {
          // The base image is a part of the picture: its place is where the
          // painted box says it is, and every pixel of it must be the
          // picture's own there
          const om = await decode(original), o = pixels(om).data, bd = pixels(bm).data
          const sx0 = Math.min(...pts.map((q) => q[0])) - r, sy0 = Math.min(...pts.map((q) => q[1])) - r
          let found = null
          for (let oy = Math.round(sy0 - y0) - 2; oy <= Math.round(sy0 - y0) + 2 && !found; oy++) for (let ox = Math.round(sx0 - x0) - 2; ox <= Math.round(sx0 - x0) + 2 && !found; ox++) {
            if (ox < 0 || oy < 0 || ox + bm.width > om.width || oy + bm.height > om.height) continue
            let same = true
            for (let y = 0; y < bm.height && same; y += 7) for (let x = 0; x < bm.width; x += 5) {
              const i = (y * bm.width + x) * 4, j = ((y + oy) * om.width + x + ox) * 4
              if (bd[i] !== o[j] || bd[i + 1] !== o[j + 1] || bd[i + 2] !== o[j + 2]) { same = false; break }
            }
            if (same) found = [ox, oy]
          }
          out.origin = found
          if (found) {
            origin = found
            let differing = 0
            for (let y = 0; y < bm.height; y++) for (let x = 0; x < bm.width; x++) {
              const i = (y * bm.width + x) * 4, j = ((y + origin[1]) * om.width + x + origin[0]) * 4
              if (bd[i] !== o[j] || bd[i + 1] !== o[j + 1] || bd[i + 2] !== o[j + 2] || bd[i + 3] !== o[j + 3]) differing++
            }
            out.baseDiffers = differing
          }
        } else {
          scale = [W / picture[0], H / picture[1]]
        }
        const dist = distance(pts.map(([x, y]) => [(x - origin[0]) * scale[0], (y - origin[1]) * scale[1]]))
        const rr = r * scale[0]
        let wrong = 0
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const on = m[(y * W + x) * 4] === 255, dd = dist(x, y)
          if ((dd < rr - 1.5 && !on) || (dd > rr + 1.5 && on)) wrong++
        }
        out.wrong = wrong
        return out
      },
    }
  }, GREEN)
  return h
}

// ---- The app, with a picture in the gallery and the studio open on it -------
// `first`: the picture the "generate" request gets (base64 PNG). Painted
// requests are answered from `script` (one entry per request, in order; an
// answer that keeps to the mask when it has run out).
async function open(browser, helper, first, { viewport = { width: 1440, height: 950 }, touch = false, kase = null, settings = {}, mock = false, noWorkers = false } = {}) {
  const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch })
  const p = await context.newPage()
  // (a browser setup in which background threads can't be started)
  if (noWorkers) await p.addInitScript(() => { window.Worker = class { constructor() { throw new Error('no workers here') } } })
  const errors = []
  p.on('pageerror', (e) => errors.push(e.message))
  // (a refused request the test asked for shows up as a console error too)
  p.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()))
  const calls = { plain: [], paint: [], script: [], hung: [] }
  await p.route('https://generativelanguage.googleapis.com/**', async (route) => {
    const request = route.request()
    const body = request.postDataJSON()
    const parts = body?.contents?.[0]?.parts || []
    const json = (payload, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) })
    const picture = (data, mimeType = 'image/png', before = []) => json({ candidates: [{ content: { parts: [...before, { inlineData: { mimeType, data } }] }, finishReason: 'STOP' }] })
    if (!parts.some((part) => part.imageMetadata)) {
      calls.plain.push({ url: request.url(), body })
      return picture(calls.plain.length === 1 ? first : b64(kase, 'result.png'))
    }
    calls.paint.push({ url: request.url(), method: request.method(), headers: request.headers(), body })
    const next = calls.script.shift() || calls.always || { mode: 'inside' }
    if (next.status) return json({ error: { code: next.status, message: next.message, status: next.name, ...(next.details ? { details: next.details } : {}) } }, next.status)
    if (next.block) return json({ promptFeedback: { blockReason: next.block } })
    if (next.finish) return json({ candidates: [{ content: { parts: [] }, finishReason: next.finish }] })
    if (next.hang) return new Promise((resolve) => calls.hung.push(() => route.abort().catch(() => undefined).then(resolve)))
    const [base, mask] = parts
    const made = (mode) => helper.evaluate((a) => window.tools.answer(a), { base: base.inlineData.data, baseMime: base.inlineData.mimeType, mask: mask.inlineData.data, mode, size: next.size })
    const answer = await made(next.mode)
    // The model's thinking comes as parts of its own, which are not results
    const before = next.thoughts ? [{ text: 'Thinking about the mug…', thought: true }, { inlineData: (await made('red')), thought: true }] : []
    return picture(answer.data, answer.mimeType, before)
  })
  await p.goto(APP + (mock ? '?mock=1' : ''))
  await p.evaluate(({ settings, mock }) => {
    localStorage.clear()
    if (!mock) localStorage.setItem('nbr.apiKey', 'g')
    localStorage.setItem('nbr.settings.v1', JSON.stringify({ targetCount: 1, prompt: 'x', attemptsCap: 6, ...settings }))
    localStorage.setItem('nbr.capDefault50', '1')
    localStorage.setItem('nbr.promptModules.v1', JSON.stringify({ mode: 'simple', modules: [] }))
  }, { settings, mock })
  await p.reload()
  await p.click('button:has-text("Generate 1 image")')
  await p.waitForSelector('main img[alt^="Generated"]')
  await p.locator('button:has-text("✏️ Edit")').first().click()
  await p.waitForSelector(`${DLG} svg`)
  await p.waitForFunction((sel) => { const i = document.querySelector(sel); return i && i.complete && i.getBoundingClientRect().width > 0 }, PIC)
  await frame(p)
  return { p, calls, errors, context }
}
const frame = (p) => p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
// The picture's box on screen, and the pane's scroll position
const view = (p) => p.evaluate(({ STAGE, PIC }) => {
  const pane = document.querySelector(STAGE), r = document.querySelector(PIC).getBoundingClientRect()
  return { x: r.x, y: r.y, w: r.width, h: r.height, left: pane.scrollLeft, top: pane.scrollTop, label: (pane.parentElement.querySelector('[role=group][aria-label=Zoom] span') || {}).textContent }
}, { STAGE, PIC })
const onScreen = (v, fx, fy) => ({ x: v.x + fx * v.w, y: v.y + fy * v.h })
const tool = (p, name) => p.locator(`${DLG} [role=group][aria-label=Tool] button`, { hasText: name })
const brushButton = (p, name) => p.locator(`${DLG} [data-paint-tools] button`, { hasText: new RegExp(`^${name}$`) })
const strokes = (p) => p.evaluate((sel) => JSON.parse(document.querySelector(sel)?.getAttribute('data-paint') || 'null'), PAINT)
// How the app says, before Apply, it would send what is painted now ({ x, y, width, height, sendWidth, sendHeight, whole } or { problem }), and the line it shows by Apply when that is smaller than the part itself
const planOf = (p) => p.evaluate((DLG) => JSON.parse(document.querySelector(`${DLG} [data-paint-plan]`)?.getAttribute('data-paint-plan') || 'null'), DLG)
const saidAhead = (p) => p.evaluate((DLG) => document.querySelector(`${DLG} [data-paint-ahead]`)?.innerText || '', DLG)
const asideNote = (p) => p.locator(`${DLG} [data-paint-aside]`)
// Picture points in the 220×80 px block at the picture's top-left corner that the pointer can't reach because the tool switch is over them
const underSwitch = (p) => p.evaluate(({ STAGE, PIC }) => {
  const r = document.querySelector(PIC).getBoundingClientRect(), stage = document.querySelector(STAGE).parentElement.getBoundingClientRect()
  let n = 0
  for (let dy = 1; dy < 80; dy += 2) for (let dx = 1; dx < 220; dx += 2) {
    const x = r.x + dx, y = r.y + dy
    if (x < stage.left || y < stage.top || x >= stage.right || y >= stage.bottom) continue
    if (document.elementFromPoint(x, y)?.closest('[role=group][aria-label=Tool]')) n++
  }
  const g = document.querySelector('[role=dialog] [role=group][aria-label=Tool]').getBoundingClientRect()
  return { blocked: n * 4, overStage: !(g.right <= stage.left || g.left >= stage.right || g.bottom <= stage.top || g.top >= stage.bottom) }
}, { STAGE, PIC })
const arrowsShown = (p) => p.locator(`${DLG} g[data-mark-x]`).count()
const applyButton = (p) => p.locator(`${DLG} button:has-text("Apply edit")`)
const zoomButton = (p, label) => p.locator(`${DLG} [role=group][aria-label=Zoom] button[aria-label^="${label}"]`)
// Drags the mouse from one screen point to another (a brush stroke, while the paint tool is on)
async function drag(p, from, to, { steps = 8, button = 'left', hold = false } = {}) {
  await p.mouse.move(from.x, from.y)
  await p.mouse.down({ button })
  await p.mouse.move(to.x, to.y, { steps })
  if (!hold) await p.mouse.up({ button })
  await frame(p)
}
// Paints from one picture point to another (fractions) and returns the stroke as stored
async function paint(p, from, to) {
  const v = await view(p)
  await drag(p, onScreen(v, from[0], from[1]), onScreen(v, to[0], to[1]))
  const all = await strokes(p)
  return all[all.length - 1]
}
// The turns in the thread: how many, and what the last one says
const thread = (p) => p.evaluate((DLG) => {
  const turns = [...document.querySelectorAll(`${DLG} section:nth-of-type(2) .space-y-4 > .space-y-2`)]
  return { count: turns.length, text: turns.length ? turns[turns.length - 1].innerText : '' }
}, DLG)
async function finished(p, count, timeout = 120000) {
  await p.waitForFunction(({ DLG, count }) => {
    const turns = [...document.querySelectorAll(`${DLG} section:nth-of-type(2) .space-y-4 > .space-y-2`)]
    return turns.length >= count && !/Working on it|Finding the object/.test(turns[turns.length - 1].innerText)
  }, { DLG, count }, { timeout })
  return (await thread(p)).text
}
async function apply(p, instruction) {
  const before = (await thread(p)).count
  await p.locator(`${DLG} textarea`).last().fill(instruction)
  await applyButton(p).click()
  return finished(p, before + 1)
}
const selectVersion = async (p, alt) => { await p.locator(`${DLG} section:nth-of-type(1) button:has(img[alt="${alt}"])`).first().click(); await frame(p) }
const hasVersion = (p, alt) => p.evaluate(({ DLG, alt }) => [...document.querySelectorAll(`${DLG} section img`)].some((i) => i.alt === alt), { DLG, alt })

// Two versions (by alt text) compared pixel by pixel, all four channels,
// against where the brush went: differences outside the painted area, and
// what the painted area's inside (past the blend at its edge) became
// `sent`: the mask as it was sent ({ mask: base64 PNG, rect: [x, y, w, h] of
// the part in the picture }) — then every changed pixel is also held against
// it exactly: `stray` counts changed pixels the mask said to preserve (the
// mask enlarged to the part, when it was sent smaller), `unpasted` white
// ones that stayed as they were
async function compare(p, a, b, stroke, tolerance = 12, sent = null) {
  return p.evaluate(async ({ a, b, stroke, GREEN, DLG, tolerance, sent }) => {
    const imgs = [...document.querySelectorAll(`${DLG} section img`)]
    const url = (alt) => { const i = imgs.find((i) => i.alt === alt); return i.dataset.full || i.src }
    const blob = await (await fetch(url(b))).blob()
    const head = [...new Uint8Array(await blob.slice(0, 8).arrayBuffer())]
    const [A, C] = [await createImageBitmap(await (await fetch(url(a))).blob()), await createImageBitmap(blob)]
    const px = (bm) => { const cv = new OffscreenCanvas(bm.width, bm.height); const x = cv.getContext('2d'); x.drawImage(bm, 0, 0); return x.getImageData(0, 0, bm.width, bm.height).data }
    const W = A.width, H = A.height
    const out = { source: [W, H], result: [C.width, C.height], type: blob.type, png: head.join(',') === '137,80,78,71,13,10,26,10', bytes: blob.size }
    if (C.width !== W || C.height !== H) return out
    const pa = px(A), pc = px(C), unit = Math.min(W, H), r = stroke.r * unit
    let white = null
    if (sent) {
      const M = await createImageBitmap(new Blob([Uint8Array.from(atob(sent.mask), (ch) => ch.charCodeAt(0))], { type: 'image/png' }))
      const pm = px(M), [rx, ry, rw, rh] = sent.rect
      white = (x, y) => {
        if (x < rx || y < ry || x >= rx + rw || y >= ry + rh) return false
        const mx = Math.floor(((x - rx + 0.5) * M.width) / rw), my = Math.floor(((y - ry + 0.5) * M.height) / rh)
        return pm[(my * M.width + mx) * 4] > 127
      }
    }
    const pts = stroke.points.map((pt) => [pt.x * W, pt.y * H])
    const dist = (x, y) => {
      let best = Infinity
      const qx = x + 0.5, qy = y + 0.5
      for (let i = 0; i < pts.length; i++) {
        const [ax, ay] = pts[i], [bx, by] = pts[Math.min(i + 1, pts.length - 1)]
        const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy
        const t = len ? Math.max(0, Math.min(1, ((qx - ax) * dx + (qy - ay) * dy) / len)) : 0
        best = Math.min(best, Math.hypot(qx - ax - t * dx, qy - ay - t * dy))
      }
      return best
    }
    // The blend at the paint's edge is at most this deep (see paintEdit.ts)
    const feather = Math.max(2, 0.006 * unit)
    let changed = 0, outside = 0, furthest = 0, deep = 0, deepChanged = 0, deepGreen = 0, deepNear = 0, stray = 0, unpasted = 0
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4
      const differs = pa[i] !== pc[i] || pa[i + 1] !== pc[i + 1] || pa[i + 2] !== pc[i + 2] || pa[i + 3] !== pc[i + 3]
      if (white) { const on = white(x, y); if (differs && !on) stray++; if (!differs && on) unpasted++ }
      if (differs) {
        changed++
        const d = dist(x, y)
        if (d > r + 1.5) outside++
        if (d - r > furthest) furthest = d - r
      }
    }
    const bx0 = Math.max(0, Math.floor(Math.min(...pts.map((q) => q[0])) - r)), bx1 = Math.min(W, Math.ceil(Math.max(...pts.map((q) => q[0])) + r))
    const by0 = Math.max(0, Math.floor(Math.min(...pts.map((q) => q[1])) - r)), by1 = Math.min(H, Math.ceil(Math.max(...pts.map((q) => q[1])) + r))
    for (let y = by0; y < by1; y++) for (let x = bx0; x < bx1; x++) {
      if (dist(x, y) > r - feather - 2) continue
      const i = (y * W + x) * 4
      deep++
      if (pa[i] !== pc[i] || pa[i + 1] !== pc[i + 1] || pa[i + 2] !== pc[i + 2]) deepChanged++
      if (pc[i] === GREEN[0] && pc[i + 1] === GREEN[1] && pc[i + 2] === GREEN[2] && pc[i + 3] === 255) deepGreen++
      if (Math.abs(pc[i] - GREEN[0]) <= tolerance && Math.abs(pc[i + 1] - GREEN[1]) <= tolerance && Math.abs(pc[i + 2] - GREEN[2]) <= tolerance) deepNear++
    }
    return { ...out, changed, outside, furthest: Math.round(furthest * 100) / 100, deep, deepChanged, deepGreen, deepNear, ...(white ? { stray, unpasted } : {}) }
  }, { a, b, stroke, GREEN, DLG, tolerance, sent })
}
const kept = (c) => `${c.result?.join('×')} ${c.type}, ${c.changed} px changed, ${'stray' in c ? `${c.stray} of them black in the mask that was sent (${c.unpasted} white ones unchanged)` : `${c.outside} of them outside the paint (furthest ${c.furthest}px past its edge)`}, inside: ${c.deepChanged}/${c.deep} changed, ${c.deepGreen} exactly the answer’s`
// The picture is its source everywhere outside the paint, a lossless PNG of
// the source's size. With the mask that was sent at hand, "outside" is exact:
// not one pixel that is black in it has changed. (Without it, by where the
// brush went, to a pixel and a half.)
const untouchedOutside = (c) => c.png && c.type === 'image/png' && c.result[0] === c.source[0] && c.result[1] === c.source[1] && ('stray' in c ? c.stray === 0 : c.outside === 0) && c.changed > 0
// The mask of a painted request, for `compare` (`rect`: where the part that was sent lies in the picture)
const maskOf = (call, rect) => ({ mask: call.body.contents[0].parts[1].inlineData.data, rect })
const sizeOfPart = (helper, part) => helper.evaluate(async ({ data, mime }) => { const bm = await createImageBitmap(await (await fetch(`data:${mime};base64,${data}`)).blob()); return [bm.width, bm.height] }, { data: part.inlineData.data, mime: part.inlineData.mimeType })

;(async () => {
  const browser = await chromium.launch()
  const helper = await makeHelper(browser)

  // ---- 1. A 900×600 picture: the tool, the brush at any zoom, what is sent, what is kept
  {
    const kase = 'C-remove-spoon__mild', m = meta(kase), first = b64(kase, 'orig.png')
    const { p, calls, errors } = await open(browser, helper, first, { kase, settings: { systemInstruction: 'Always paint everything purple.', groundWebSearch: true, groundImageSearch: true } })

    // The tool switch, and which model it needs
    check('the studio opens on Nano Banana 3 with the arrows tool on', (await p.locator('#studio-model').inputValue()) === NB3 && (await tool(p, 'Arrows').getAttribute('aria-pressed')) === 'true' && (await p.locator(PAINT).count()) === 0)
    check('the paint tool is offered with Nano Banana 3', await tool(p, 'Paint area').isEnabled())
    const place = await underSwitch(p)
    check('the tool switch sits under the stage: no part of it is over the picture', !place.overStage && place.blocked === 0, JSON.stringify(place))
    await p.locator('#studio-model').selectOption('gemini-nano-banana-2.1')
    const off = { disabled: await tool(p, 'Paint area').isDisabled(), title: await tool(p, 'Paint area').getAttribute('title') }
    check('with another model it is shown disabled, saying it needs Nano Banana 3', off.disabled && /Nano Banana 3/.test(off.title), off.title)
    await p.locator('#studio-model').selectOption(NB3)

    // An arrow first: it must be put aside while painting, and come back
    const v0 = await view(p)
    const tip = onScreen(v0, m.marks[0].x, m.marks[0].y)
    await p.mouse.click(tip.x, tip.y)
    await p.keyboard.type('remove this')
    check('an arrow is placed with the arrows tool', (await arrowsShown(p)) === 1)
    await tool(p, 'Paint area').click()
    await p.waitForSelector(PAINT)
    const composer = await p.evaluate((DLG) => {
      const text = document.querySelector(DLG).innerText
      const refs = [...document.querySelectorAll(`${DLG} label`)].find((l) => /reference photos/.test(l.textContent))
      const boxes = document.querySelectorAll(`${DLG} textarea`)
      return {
        arrowRows: /only around arrows|find the object/.test(text), inputs: document.querySelectorAll(`${DLG} input[type=text]`).length,
        placeholder: boxes[boxes.length - 1].placeholder, boxes: boxes.length,
        refsDisabled: refs.querySelector('input').disabled, refsTitle: refs.title,
      }
    }, DLG)
    check('while painting, the arrow is not shown', (await arrowsShown(p)) === 0)
    check('… and the composer is one instruction box for the painted area', composer.boxes === 1 && /inside the painted area/.test(composer.placeholder) && !composer.arrowRows, JSON.stringify(composer))
    check('… with reference photos shown disabled, saying why', composer.refsDisabled && /not sent with painted edits/.test(composer.refsTitle), composer.refsTitle)
    check('Apply waits for something painted and an instruction', await applyButton(p).isDisabled())

    // A stroke at fit: lands under the pointer, with the brush the control promises
    const v1 = await view(p)
    const unit1 = Math.min(v1.w, v1.h)
    const hoverAt = onScreen(v1, 0.5, 0.3)
    await p.mouse.move(hoverAt.x, hoverAt.y)
    await frame(p)
    const ring = () => p.evaluate((sel) => { const c = document.querySelector(sel + ' [data-paint-ring]'); if (!c) return null; const r = c.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, r: r.width / 2 } }, PAINT)
    const ring1 = await ring()
    check('a ring under the pointer shows the brush: M is 4.5% of the shorter side', ring1 && near(ring1.r, BRUSH.M * unit1, 0.5) && near(ring1.x, hoverAt.x, 0.5) && near(ring1.y, hoverAt.y, 0.5), ring1 && `radius ${r2(ring1.r)}px on a ${r2(unit1)}px side`)
    const midpoint = onScreen(v1, 0.5, 0.5), far = onScreen(v1, 0.5, 0.85)
    const clip = (pt) => p.screenshot({ clip: { x: Math.round(pt.x) - 2, y: Math.round(pt.y) - 2, width: 4, height: 4 } })
    const [midBefore, farBefore] = [await clip(midpoint), await clip(far)]
    const s1 = await paint(p, [0.4, 0.45], [0.6, 0.55])
    const ends = s1 && [s1.points[0], s1.points[s1.points.length - 1]]
    check('a drag paints one stroke, from where the pointer went down to where it was let go', (await strokes(p)).length === 1 && near(ends[0].x, 0.4, 0.5 / v1.w) && near(ends[0].y, 0.45, 0.5 / v1.h) && near(ends[1].x, 0.6, 0.5 / v1.w) && near(ends[1].y, 0.55, 0.5 / v1.h), ends && `${r4(ends[0].x)},${r4(ends[0].y)} → ${r4(ends[1].x)},${r4(ends[1].y)}`)
    check('… stored with the brush size and as paint', s1.r === BRUSH.M && s1.erase === false, `r ${s1.r}`)
    await p.mouse.move(far.x + 150, far.y)
    await frame(p)
    check('the painted area is tinted on the picture, and only there', !(await clip(midpoint)).equals(midBefore) && (await clip(far)).equals(farBefore))

    // Sizes, eraser, undo, clear
    await brushButton(p, 'L').click()
    await p.mouse.move(hoverAt.x, hoverAt.y); await frame(p)
    const ringL = await ring()
    await brushButton(p, 'XS').click()
    await p.mouse.move(hoverAt.x + 2, hoverAt.y); await frame(p)
    const ringXS = await ring()
    await brushButton(p, 'S').click()
    await p.mouse.move(hoverAt.x + 1, hoverAt.y); await frame(p)
    const ringS = await ring()
    check('L is a 9% brush, S a 2% one, and XS a fine 0.6% one', near(ringL.r, BRUSH.L * unit1, 0.5) && near(ringS.r, BRUSH.S * unit1, 0.5) && near(ringXS.r, BRUSH.XS * unit1, 0.5) && (await p.locator(`${DLG} [data-paint-tools] button[aria-pressed]`).count()) === 5, `${r2(ringL.r)}px, ${r2(ringS.r)}px, ${r2(ringXS.r)}px`)
    const paintTool = (name) => p.locator(`${DLG} [data-paint-tools] button`, { hasText: name })
    // (a spot on the first stroke, which the eraser is then dragged across)
    const crossing = onScreen(v1, 0.45, 0.4725)
    await p.mouse.move(far.x + 150, far.y); await frame(p)
    const tintedThere = await clip(crossing)
    await paintTool('Eraser').click()
    const erased = await paint(p, [0.45, 0.4], [0.45, 0.6])
    check('with the eraser on, a drag is stored as an eraser stroke of the size picked', erased.erase === true && erased.r === BRUSH.S && (await strokes(p)).length === 2)
    await p.mouse.move(far.x + 150, far.y); await frame(p)
    const erasedThere = await clip(crossing)
    await paintTool('Undo').click(); await frame(p)
    const oneBack = { count: (await strokes(p)).length, there: await clip(crossing) }
    await paintTool('Undo').click(); await frame(p)
    const bareThere = await clip(crossing)
    check('… and takes the tint away where it crossed the paint', !erasedThere.equals(tintedThere) && erasedThere.equals(bareThere))
    check('Undo takes back one stroke at a time (first the eraser’s, then the paint)', oneBack.count === 1 && oneBack.there.equals(tintedThere) && (await strokes(p)).length === 0)
    await paintTool('Eraser').click()
    await brushButton(p, 'M').click()
    await paint(p, [0.3, 0.3], [0.4, 0.3]); await paint(p, [0.3, 0.5], [0.4, 0.5]); await paint(p, [0.3, 0.7], [0.4, 0.7])
    await paintTool('Undo').click()
    const afterUndo = (await strokes(p)).length
    await paintTool('Clear').click()
    await p.locator(`${DLG} textarea`).last().fill('make it green')
    check('Clear removes everything painted, and Apply is off again', afterUndo === 2 && (await strokes(p)).length === 0 && (await applyButton(p).isDisabled()) && (await paintTool('Undo').isDisabled()))
    await p.locator(`${DLG} textarea`).last().fill('')

    // Zoomed in: the stroke still lands under the pointer, a drag paints
    // rather than moves the picture, and the picture can still be moved
    await zoomButton(p, 'Zoom in').click(); await zoomButton(p, 'Zoom in').click(); await zoomButton(p, 'Zoom in').click(); await frame(p)
    await p.mouse.move(midpoint.x, midpoint.y)
    await p.mouse.wheel(70, 45); await frame(p)
    const vz = await view(p)
    const unitZ = Math.min(vz.w, vz.h)
    const a = { x: midpoint.x - 180, y: midpoint.y - 60 }, b = { x: midpoint.x + 140, y: midpoint.y + 90 }
    await drag(p, a, b, { steps: 10, hold: true })
    await shot(p, 'paint-1-zoomed-in.png')
    await p.mouse.up(); await frame(p)
    const vz2 = await view(p)
    const sz = (await strokes(p))[0]
    const want = [a, b].map((pt) => ({ x: (pt.x - vz.x) / vz.w, y: (pt.y - vz.y) / vz.h }))
    const got = [sz.points[0], sz.points[sz.points.length - 1]]
    const offBy = Math.max(...want.map((w, i) => Math.hypot((w.x - got[i].x) * vz.w, (w.y - got[i].y) * vz.h)))
    check(`zoomed in (${vz.label}, scrolled), the stroke lands under the pointer (within half a screen pixel)`, vz.w > v1.w * 2.5 && offBy <= 0.5, `${r2(offBy)}px off, picture ${r2(vz.w / v1.w)}× its fitted size`)
    check('… and the drag painted instead of moving the picture', vz2.left === vz.left && vz2.top === vz.top && vz.left > 0, `scroll ${vz.left},${vz.top} → ${vz2.left},${vz2.top}`)
    await p.mouse.move(midpoint.x, midpoint.y); await frame(p)
    const ringZ = await ring()
    check('… with a brush that is the same share of the picture (larger on screen)', near(ringZ.r, BRUSH.M * unitZ, 0.5) && ringZ.r > ring1.r * 2.5, `${r2(ringZ.r)}px on a ${r2(unitZ)}px side`)
    await p.keyboard.down('Space')
    await drag(p, midpoint, { x: midpoint.x - 90, y: midpoint.y - 40 }, { steps: 5 })
    await p.keyboard.up('Space')
    const vSpace = await view(p)
    check('Space + drag moves the zoomed picture and paints nothing', vSpace.left - vz2.left === 90 && vSpace.top - vz2.top === 40 && (await strokes(p)).length === 1, `by ${vSpace.left - vz2.left},${vSpace.top - vz2.top}`)
    await drag(p, midpoint, { x: midpoint.x + 50, y: midpoint.y + 30 }, { steps: 4, button: 'middle' })
    const vMiddle = await view(p)
    check('so does a drag with the middle button', vSpace.left - vMiddle.left === 50 && vSpace.top - vMiddle.top === 30 && (await strokes(p)).length === 1, `by ${vMiddle.left - vSpace.left},${vMiddle.top - vSpace.top}`)
    await p.mouse.wheel(0, 60); await frame(p)
    const vWheel = await view(p)
    check('and the wheel scrolls it', vWheel.top - vMiddle.top === 60, `by ${vWheel.top - vMiddle.top}`)
    await p.keyboard.down('Control'); await p.mouse.wheel(0, -100); await p.keyboard.up('Control'); await frame(p)
    const vCtrl = await view(p)
    check('Ctrl + wheel still zooms', vCtrl.w > vWheel.w * 1.1 && (await strokes(p)).length === 1, `${vWheel.label} → ${vCtrl.label}`)
    await zoomButton(p, 'Fit').click(); await frame(p)
    await paintTool('Clear').click()

    // The request
    await p.locator('#studio-thinking').selectOption('medium')
    const stroke = await paint(p, [0.45, 0.5], [0.62, 0.52])
    calls.script.push({ mode: 'inside', thoughts: true })
    const said = await apply(p, 'turn the saucer into green glass')
    const sent = calls.paint[0] || { body: {} }
    const parts = sent.body.contents?.[0]?.parts || []
    const config = sent.body.generationConfig || {}
    check('one request, to the v1beta generateContent endpoint of gemini-nano-banana-3, with the key in a header', calls.paint.length === 1 && sent.url === ENDPOINT && sent.method === 'POST' && sent.headers['x-goog-api-key'] === 'g', `${calls.paint.length} × ${sent.url}`)
    check('its parts are exactly: the image tagged BASE_IMAGE, the mask tagged MASK, then the text', sent.body.contents?.length === 1 && parts.length === 3 && parts[0].imageMetadata?.referenceType === 'BASE_IMAGE' && Boolean(parts[0].inlineData) && parts[1].imageMetadata?.referenceType === 'MASK' && parts[1].inlineData?.mimeType === 'image/png' && typeof parts[2].text === 'string' && !parts[2].inlineData && !parts[2].imageMetadata, parts.map((part) => part.imageMetadata?.referenceType || (part.text ? 'text' : '?')).join(', '))
    check('the text carries the instruction', /turn the saucer into green glass/.test(parts[2]?.text || ''), JSON.stringify(parts[2]?.text))
    check('the thinking level follows the setting, and a picture of about the size sent is asked for', config.thinkingConfig?.thinkingLevel === 'MEDIUM' && config.imageConfig?.imageSize === '1K' && JSON.stringify(config.responseModalities) === '["TEXT","IMAGE"]', JSON.stringify(config))
    check('a lossless answer is asked for (responseFormat.image.mimeType IMAGE_PNG)', config.responseFormat?.image?.mimeType === 'IMAGE_PNG' && Object.keys(config).sort().join() === 'imageConfig,responseFormat,responseModalities,thinkingConfig', Object.keys(config).join(', '))
    check('no system instruction and no tools go with it (both are set on the main page)', !('systemInstruction' in sent.body) && !('system_instruction' in sent.body) && !('tools' in sent.body) && !('systemInstruction' in config) && !/purple/.test(JSON.stringify(sent.body).slice(-2000)), Object.keys(sent.body).join(', '))
    check('a 900×600 picture is sent whole, as the bytes it is held in', parts[0]?.inlineData?.data === first && parts[0]?.inlineData?.mimeType === 'image/png')
    const measured = await helper.evaluate((a) => window.tools.sent(a), { base: parts[0].inlineData.data, baseMime: parts[0].inlineData.mimeType, mask: parts[1].inlineData.data, maskMime: 'image/png', stroke, picture: [900, 600] })
    check('the mask is a PNG of exactly the base image’s size', measured.base.join() === '900,600' && measured.mask.join() === '900,600' && Buffer.from(parts[1].inlineData.data, 'base64').subarray(0, 8).toString('hex') === '89504e470d0a1a0a', `base ${measured.base.join('×')}, mask ${measured.mask.join('×')}`)
    check('… of pure black and pure white only, white exactly where the brush went (to the pixel and a half)', measured.impure === 0 && measured.white > 0 && measured.wrong === 0, `${measured.white} white, ${measured.impure} other, ${measured.wrong} on the wrong side`)

    // What is kept
    check('the edit is done on the first try', /Done on the first try/.test(said), said.split('\n').find((l) => /Done|Gave|wrong/.test(l)))
    check('a picture without see-through pixels gets no line about them', !/see-through/.test(said))
    const c1 = await compare(p, 'Original', 'Version 1', stroke, 12, maskOf(sent, [0, 0, 900, 600]))
    check('the kept version is the picture’s own size, a lossless PNG, identical to the source everywhere outside the paint', untouchedOutside(c1), kept(c1))
    check('… pasted into exactly the pixels that are white in the mask that was sent: not one black pixel changed, not one white pixel left', c1.stray === 0 && c1.unpasted === 0 && c1.changed === measured.white, `${c1.changed} changed, ${measured.white} white in the mask, ${c1.stray} stray, ${c1.unpasted} unpasted`)
    check('… and inside the paint it is the answer, pixel for pixel past the blend (not the model’s thinking picture)', c1.deep > 500 && c1.deepGreen === c1.deep, kept(c1))
    const bubble = await p.evaluate((DLG) => {
      const turn = [...document.querySelectorAll(`${DLG} section:nth-of-type(2) .space-y-4 > .space-y-2`)].pop()
      const img = turn.querySelector('img[alt="The painted area"]')
      return { picture: Boolean(img) && img.naturalWidth > 0 && img.naturalWidth <= 640, text: turn.innerText }
    }, DLG)
    check('the turn shows a small picture of the painted area, its instruction, and that it was painted', bubble.picture && /turn the saucer into green glass/.test(bubble.text) && /painted area/.test(bubble.text))
    check('… and says in plain words that only the painted area was taken', /Only the painted area was taken from the model/.test(bubble.text) && !/outside the painted area too/.test(bubble.text))
    await p.waitForFunction((sel) => document.querySelector(sel).alt === 'Version 1', PIC, { timeout: 10000 }).catch(() => undefined)
    check('the paint is gone from the stage once sent, and the result is the version on screen', (await strokes(p)).length === 0 && (await p.locator(PIC).getAttribute('alt')) === 'Version 1')
    check('the result is in the gallery like any other, and in the strip of versions', (await p.locator('main img[alt^="Generated"]').count()) === 2 && (await hasVersion(p, 'Version 1')))
    const tools = await p.evaluate((DLG) => [...document.querySelectorAll(`${DLG} section:nth-of-type(1) button`)].map((b) => b.textContent.trim()), DLG)
    check('a painted result offers "what changed", and none of the "only around arrows" extras', tools.includes('Hold: what changed') && !tools.some((t) => /whole picture|Touch up/.test(t)), tools.filter((t) => /Hold|Touch|whole/.test(t)).join(' | '))
    const holdButton = p.locator(`${DLG} button:has-text("Hold: what changed")`)
    const box = await holdButton.boundingBox()
    await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await p.mouse.down()
    const tinted = await p.waitForFunction((sel) => { const i = document.querySelector(sel); return i && i.complete && i.naturalWidth > 0 }, `${STAGE} img[aria-hidden]`, { timeout: 10000 }).then(() => true, () => false)
    await p.mouse.up(); await frame(p)
    check('holding it lays the painted area over the picture', tinted && (await p.locator(`${STAGE} img[aria-hidden]`).count()) === 0)
    await shot(p, 'paint-2-finished.png')

    // Answers that are not what was asked for: the same guarantee
    let version = 1
    const round = async (label, script, expect) => {
      await selectVersion(p, 'Original')
      await tool(p, 'Paint area').click()
      const s = await paint(p, [0.3, 0.62], [0.5, 0.7])
      const before = calls.paint.length
      calls.script.push(...script)
      const text = await apply(p, label)
      const requests = calls.paint.length - before
      let c = null
      // (held against the mask of the request that was answered: the last one)
      if (expect.result) { version++; c = await compare(p, 'Original', `Version ${version}`, s, expect.tolerance, maskOf(calls.paint[calls.paint.length - 1], [0, 0, 900, 600])) }
      return { text, requests, c, s }
    }
    const line = (text) => text.split('\n').find((l) => /Done|Gave|Stopped|rejected|wrong|denied|another shape/.test(l)) || text.slice(0, 120)

    const everywhere = await round('an answer that differs everywhere', [{ mode: 'everywhere' }], { result: true })
    check('an answer that changed the whole picture: still identical outside the paint', untouchedOutside(everywhere.c) && everywhere.c.deepChanged === everywhere.c.deep, kept(everywhere.c))
    check('… and the turn says the model changed things outside the painted area, which were not taken', /changed things outside the painted area too — those were not taken/.test(everywhere.text))

    const jpeg = await round('an answer as JPEG', [{ mode: 'jpeg' }], { result: true, tolerance: 48 })
    check('an answer returned as JPEG: a lossless PNG, identical outside the paint, the answer inside', untouchedOutside(jpeg.c) && jpeg.c.deepNear === jpeg.c.deep, kept(jpeg.c))
    check('… without a note about changes outside (recompression is not a change)', !/outside the painted area too/.test(jpeg.text) && /Only the painted area was taken/.test(jpeg.text))
    check('… and with a line saying the answer came as a JPEG, so the painted part carries its compression', /answer came as a JPEG, not the lossless picture that was asked for/.test(jpeg.text), jpeg.text.replace(/\s+/g, ' ').slice(-200))

    const half = await round('an answer at half size', [{ mode: 'half' }], { result: true, tolerance: 48 })
    check('an answer at half the size: scaled back up, identical outside the paint, the answer inside', untouchedOutside(half.c) && half.c.deepNear === half.c.deep && !/outside the painted area too/.test(half.text), kept(half.c))
    check('… and the turn says the painted part is softer, and by how much (the part was sent at full size; the answer came at 50%)', /answer came back smaller than what it was sent \(at 50% size\).*softer/.test(half.text) && !/too large to send/.test(half.text), half.text.split('\n').find((l) => /softer/.test(l)) || 'no note')
    const twice = await round('an answer at double size', [{ mode: 'double' }], { result: true, tolerance: 48 })
    check('an answer at double the size: scaled back down, identical outside the paint, the answer inside — and nothing said about softness', untouchedOutside(twice.c) && twice.c.deepNear === twice.c.deep && !/outside the painted area too/.test(twice.text) && !/softer/.test(twice.text) && !/softer/.test(jpeg.text), kept(twice.c))

    // (900×600 is one of the model's own shapes, so there is nothing else to send it: one request, then the end)
    const shape = await round('an answer of another shape', [{ mode: 'wrong-shape' }, { mode: 'inside' }], { result: false })
    calls.script.length = 0
    check('an answer of another shape is not tried again when the picture already has one of the model’s shapes: one request, and the turn says what to do', shape.requests === 1 && /answered with a picture of another shape/.test(shape.text) && /Paint a smaller area, or one spot at a time/.test(shape.text) && !/Max attempts/.test(shape.text) && !(await hasVersion(p, `Version ${version + 1}`)), `${shape.requests} request · ${line(shape.text)}`)

    const hiccups = await round('server trouble first', [{ status: 500, message: 'Internal error encountered.', name: 'INTERNAL' }, { status: 429, message: 'Resource has been exhausted (e.g. check quota).', name: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1s' }] }, { mode: 'inside' }], { result: true })
    check('HTTP 500 and 429 are waited out and retried', hiccups.requests === 3 && /Done on the first try/.test(hiccups.text) && untouchedOutside(hiccups.c), `${hiccups.requests} requests · ${line(hiccups.text)}`)

    const blocked = await round('refused twice', [{ block: 'PROHIBITED_CONTENT' }, { finish: 'IMAGE_SAFETY' }, { mode: 'inside' }], { result: true })
    check('a moderation block (of the prompt, then of the picture) is retried like any refusal', blocked.requests === 3 && /Done in 3 tries/.test(blocked.text) && untouchedOutside(blocked.c), `${blocked.requests} requests · ${line(blocked.text)}`)

    // A 400 with the request for a lossless answer in it is sent once more
    // without that field (a 400 costs nothing); refused again, the edit ends
    // with that second refusal
    const refused = await round('a broken request', [{ status: 400, message: 'Invalid value at generation_config (first refusal).', name: 'INVALID_ARGUMENT' }, { status: 400, message: 'The MASK image must match the BASE_IMAGE dimensions.', name: 'INVALID_ARGUMENT' }], { result: false })
    const [with400, without400] = calls.paint.slice(-2).map((c) => c.body)
    check('a 400 is sent once more without the request for a lossless answer, and nothing else changed', refused.requests === 2 && with400.generationConfig.responseFormat?.image?.mimeType === 'IMAGE_PNG' && !('responseFormat' in without400.generationConfig) && JSON.stringify(with400.contents) === JSON.stringify(without400.contents) && JSON.stringify({ ...with400.generationConfig, responseFormat: undefined }) === JSON.stringify(without400.generationConfig), `${refused.requests} requests`)
    check('refused again, the edit stops there, with that second refusal shown', /Request rejected \(400\)\. The MASK image must match the BASE_IMAGE dimensions\./.test(refused.text) && !/first refusal/.test(refused.text), line(refused.text))

    // Trying a painted edit again repeats it with the same painted area
    const turnsBefore = (await thread(p)).count
    await p.locator(`${DLG} button:has-text("Try this edit again")`).last().click()
    const again = await finished(p, turnsBefore + 1)
    version++
    const first400 = calls.paint[calls.paint.length - 2].body.contents[0].parts, retried = calls.paint[calls.paint.length - 1].body.contents[0].parts
    const cAgain = await compare(p, 'Original', `Version ${version}`, refused.s, 12, maskOf(calls.paint[calls.paint.length - 1], [0, 0, 900, 600]))
    check('"Try this edit again" repeats it with the same painted area and instruction', /Done on the first try/.test(again) && retried[1].inlineData.data === first400[1].inlineData.data && retried[2].text === first400[2].text && untouchedOutside(cAgain), line(again))
    check('… asking for a lossless answer again (two refusals in a row were not about that)', calls.paint[calls.paint.length - 1].body.generationConfig.responseFormat?.image?.mimeType === 'IMAGE_PNG')

    // Enter, with the keyboard on the page (where every brush stroke leaves it)
    await selectVersion(p, 'Original')
    await tool(p, 'Paint area').click()
    await p.locator(`${DLG} textarea`).last().fill('typed first, painted second')
    const sEnter = await paint(p, [0.3, 0.62], [0.5, 0.7])
    const onPage = await p.evaluate(() => document.activeElement === document.body)
    const turnsEnter = (await thread(p)).count, sentEnter = calls.paint.length
    await p.keyboard.press('Enter')
    const enterText = await finished(p, turnsEnter + 1)
    version++
    const cEnter = await compare(p, 'Original', `Version ${version}`, sEnter, 12, maskOf(calls.paint[calls.paint.length - 1], [0, 0, 900, 600]))
    check('with the paint tool on and the keyboard on the page, Enter sends the painted edit', onPage && calls.paint.length === sentEnter + 1 && /typed first, painted second/.test(enterText) && /Done on the first try/.test(enterText) && untouchedOutside(cEnter), line(enterText))

    // "Paint this area again" adds that turn's area to what is painted now
    await selectVersion(p, 'Original')
    await tool(p, 'Paint area').click()
    await paint(p, [0.2, 0.2], [0.3, 0.2]); await paint(p, [0.2, 0.3], [0.3, 0.3])
    await p.locator(`${DLG} button:has-text("Paint this area again")`).last().click(); await frame(p)
    const added = await strokes(p)
    await paintTool('Undo').click(); await frame(p)
    const undone = await strokes(p)
    check('"Paint this area again" adds the turn’s strokes to what is painted, and Undo takes them off again', added.length === 3 && near(added[0].points[0].x, 0.2, 0.01) && near(added[2].points[0].x, 0.3, 0.01) && near(added[2].points[0].y, 0.62, 0.01) && undone.length === 2 && near(undone[1].points[0].y, 0.3, 0.01), `${added.length} strokes, then ${undone.length}`)
    await paintTool('Clear').click()

    // Stop
    await selectVersion(p, 'Original')
    await tool(p, 'Paint area').click()
    await paint(p, [0.3, 0.62], [0.5, 0.7])
    calls.script.push({ hang: true })
    await p.locator(`${DLG} textarea`).last().fill('never answered')
    const sentBefore = calls.paint.length
    await applyButton(p).click()
    while (calls.paint.length === sentBefore) await p.waitForTimeout(50)
    await p.locator(`${DLG} button`, { hasText: /^Stop$/ }).click()
    const stopped = await finished(p, (await thread(p)).count)
    for (const release of calls.hung.splice(0)) await release()
    check('Stop during the request ends the turn, with nothing added', /Stopped\./.test(stopped) && !(await hasVersion(p, `Version ${version + 1}`)) && (await applyButton(p).count()) === 1, line(stopped))

    // Esc: takes back a stroke in progress, and never closes the studio over unsent paint
    await tool(p, 'Paint area').click()
    const vEsc = await view(p)
    await drag(p, onScreen(vEsc, 0.3, 0.3), onScreen(vEsc, 0.5, 0.4), { hold: true })
    const during = (await strokes(p)).length
    await p.keyboard.press('Escape'); await frame(p)
    const afterEsc = { open: await p.locator(DLG).count(), strokes: (await strokes(p)).length }
    await p.mouse.move(vEsc.x + vEsc.w * 0.6, vEsc.y + vEsc.h * 0.5, { steps: 3 })
    await p.mouse.up(); await frame(p)
    check('Esc during a stroke takes that stroke back, and the studio stays open', during === 1 && afterEsc.open === 1 && afterEsc.strokes === 0 && (await strokes(p)).length === 0, `${during} stroke in progress → ${afterEsc.strokes}, studio ${afterEsc.open ? 'open' : 'closed'}`)
    await p.locator(`${DLG} textarea`).last().fill('must not be sent as a painted edit')
    await paint(p, [0.3, 0.62], [0.5, 0.7])
    const focusAfterStroke = await p.evaluate(() => document.activeElement === document.body)
    await p.keyboard.press('Escape'); await frame(p)
    check('Esc with unsent paint on the picture does not close the studio: the paint and the instruction are still there', focusAfterStroke && (await p.locator(DLG).count()) === 1 && (await strokes(p)).length === 1 && (await p.locator(`${DLG} textarea`).last().inputValue()) === 'must not be sent as a painted edit')

    // Paint set aside by switching to arrows: nothing goes out as an edit of the whole picture
    await tool(p, 'Arrows').click(); await frame(p)
    const aside = { note: await asideNote(p).innerText().catch(() => ''), applyOff: await applyButton(p).isDisabled(), paint: await p.locator(PAINT).count() }
    const requestsAside = calls.paint.length + calls.plain.length, turnsAside = (await thread(p)).count
    await p.locator(`${DLG} textarea`).last().press('Enter')
    await p.waitForTimeout(300)
    check('with something painted and the tool on arrows, Apply is off and Enter sends nothing: a note offers to go back to the paint or to discard it', aside.applyOff && aside.paint === 0 && /painted area is set aside/.test(aside.note) && /Go back to Paint area/.test(aside.note) && /discard the painted area/.test(aside.note) && calls.paint.length + calls.plain.length === requestsAside && (await thread(p)).count === turnsAside, aside.note)
    await asideNote(p).locator('button', { hasText: 'Go back to Paint area' }).click(); await frame(p)
    const backToPaint = { strokes: ((await strokes(p)) || []).length, applyOn: await applyButton(p).isEnabled(), note: await asideNote(p).count() }
    await tool(p, 'Arrows').click(); await frame(p)
    await asideNote(p).locator('button', { hasText: 'discard the painted area' }).click(); await frame(p)
    const discarded = { note: await asideNote(p).count(), applyOn: await applyButton(p).isEnabled(), arrows: await tool(p, 'Arrows').getAttribute('aria-pressed') }
    await tool(p, 'Paint area').click(); await frame(p)
    check('"Go back to Paint area" brings the paint back; "discard" removes it, and arrows can then be sent', backToPaint.strokes === 1 && backToPaint.applyOn && backToPaint.note === 0 && discarded.note === 0 && discarded.applyOn && discarded.arrows === 'true' && (await strokes(p)).length === 0, JSON.stringify({ backToPaint, discarded }))

    // Another model: a painted area is never sent to it
    await tool(p, 'Paint area').click()
    await paint(p, [0.3, 0.62], [0.5, 0.7])
    await p.locator(`${DLG} textarea`).last().fill('must not be sent as a painted edit')
    await p.locator('#studio-model').selectOption('gemini-nano-banana-2.1')
    const away = { paint: await p.locator(PAINT).count(), note: /Only Nano Banana 3 can edit inside a painted area/.test(await p.locator(DLG).innerText()), arrows: await arrowsShown(p), applyOff: await applyButton(p).isDisabled() }
    const requestsThen = calls.paint.length + calls.plain.length
    await p.locator(`${DLG} textarea`).last().press('Enter')
    await p.waitForTimeout(300)
    check('with a painted area and another model picked, nothing can be sent: Apply is off and a note says the area needs Nano Banana 3', away.paint === 0 && away.note && away.applyOff && calls.paint.length + calls.plain.length === requestsThen, JSON.stringify(away))
    await p.locator(`${DLG} textarea`).last().fill('')
    await p.locator('#studio-model').selectOption(NB3)
    check('switching back brings the painted area back', ((await strokes(p)) || []).length === 1)
    await paintTool('Clear').click()
    // Nothing actually painted (only an eraser stroke): another model then simply means arrows, for good
    await paintTool('Eraser').click()
    await paint(p, [0.3, 0.62], [0.5, 0.7])
    const erasedOnly = (await strokes(p)).length
    await p.locator('#studio-model').selectOption('gemini-nano-banana-2.1'); await frame(p)
    const noPaintAway = { note: await asideNote(p).count(), strandedNote: /Only Nano Banana 3 can edit inside a painted area/.test(await p.locator(DLG).innerText()) }
    await p.locator('#studio-model').selectOption(NB3); await frame(p)
    check('with nothing actually painted, another model sets the tool to arrows for good: no note, and Nano Banana 3 again does not flip it back', erasedOnly === 1 && noPaintAway.note === 0 && !noPaintAway.strandedNote && (await tool(p, 'Arrows').getAttribute('aria-pressed')) === 'true' && (await p.locator(PAINT).count()) === 0, JSON.stringify(noPaintAway))
    await tool(p, 'Paint area').click(); await frame(p)
    check('… and the eraser stroke went with it', (await strokes(p)).length === 0)

    // Back to arrows: the arrow is where it was, and an arrow edit works as before
    await tool(p, 'Arrows').click()
    const back = await p.evaluate((DLG) => [...document.querySelectorAll(`${DLG} g[data-mark-x]`)].map((g) => [Number(g.dataset.markX), Number(g.dataset.markY)]), DLG)
    const row = await p.locator(`${DLG} input:not([type])`).first().inputValue().catch(() => '')
    check('with the arrows tool back on, the arrow and its instruction are back where they were', back.length === 1 && near(back[0][0], m.marks[0].x, 0.002) && near(back[0][1], m.marks[0].y, 0.002) && row === 'remove this', `${JSON.stringify(back)} “${row}”`)
    const paintCalls = calls.paint.length, plainCalls = calls.plain.length
    const turns = (await thread(p)).count
    await applyButton(p).click()
    const arrowEdit = await finished(p, turns + 1)
    const plain = calls.plain[calls.plain.length - 1]
    check('an arrow edit still works afterwards, and is not sent as a painted one', /Done/.test(arrowEdit) && calls.paint.length === paintCalls && calls.plain.length > plainCalls && !JSON.stringify(plain.body.contents[0].parts.map((part) => Object.keys(part))).includes('imageMetadata') && /only around arrows/.test(arrowEdit), line(arrowEdit))

    // Touching up hides the paint: it is not offered while the paint tool is on
    const touchUp = p.locator(`${DLG} button:has-text("Touch up")`)
    const withArrows = await touchUp.isEnabled()
    await tool(p, 'Paint area').click(); await frame(p)
    const withPaint = { disabled: await touchUp.isDisabled(), title: await touchUp.getAttribute('title') }
    await tool(p, 'Arrows').click(); await frame(p)
    check('touch-up is offered with arrows and not while the paint tool is on, with the reason given', withArrows && withPaint.disabled && /Switch to Arrows/.test(withPaint.title) && (await touchUp.isEnabled()), withPaint.title)
    // … and with nothing painted Esc closes the studio as it always has
    await p.evaluate(() => document.activeElement?.blur())
    await p.keyboard.press('Escape'); await frame(p)
    check('with nothing painted, Esc closes the studio', (await p.locator(DLG).count()) === 0)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }

  // ---- 2. A 4096×4096 picture: a part of it is sent, at its own resolution, in one of the model's own 2K sizes
  {
    const kase = 'A-4k__mild', first = b64(kase, 'orig.png')
    const { p, calls, errors } = await open(browser, helper, first, { kase })
    await p.evaluate(() => {
      // The longest stretch the page was held up for, while an edit runs
      window.__longest = 0
      new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__longest = Math.max(window.__longest, e.duration) }).observe({ entryTypes: ['longtask'] })
    })
    // One painted edit from the original: what the app said it would send, what it sent, what it kept
    let version = 0
    const edit = async (label, brush, from, to, script = []) => {
      await selectVersion(p, 'Original')
      await tool(p, 'Paint area').click()
      await brushButton(p, brush).click()
      const stroke = await paint(p, from, to)
      await p.locator(`${DLG} textarea`).last().fill(label)
      const plan = await planOf(p), ahead = await saidAhead(p), applyOn = await applyButton(p).isEnabled()
      calls.script.push(...script)
      const at = calls.paint.length
      await p.evaluate(() => (window.__longest = 0))
      const text = await apply(p, label)
      const longest = await p.evaluate(() => window.__longest)
      const sent = calls.paint[at], parts = sent.body.contents[0].parts
      const exact = plan.sendWidth === plan.width && plan.sendHeight === plan.height
      const measured = await helper.evaluate((a) => window.tools.sent(a), { base: parts[0].inlineData.data, baseMime: parts[0].inlineData.mimeType, mask: parts[1].inlineData.data, maskMime: 'image/png', stroke, picture: [4096, 4096], ...(exact ? { original: first } : {}) })
      version++
      const c = await compare(p, 'Original', `Version ${version}`, stroke, exact ? 12 : 48, maskOf(sent, [plan.x, plan.y, plan.width, plan.height]))
      return { stroke, plan, ahead, applyOn, text, longest, sent, parts, measured, c, exact, requests: calls.paint.length - at }
    }
    const size = (m) => m.base.join('x')

    const small = await edit('make this patch green', 'M', [0.3, 0.6], [0.42, 0.63])
    const [bw, bh] = small.measured.base
    check('a 4K picture is not sent whole: the base image is within the limits (512 a side, 8:1, 4096 patches of 32 px)', withinLimits(bw, bh) && bw * bh < 4096 * 4096, `${bw}×${bh}, ${patches(bw, bh)} patches`)
    check('… cut in one of the model’s own 2K sizes, as the app said before Apply', MODEL_2K.includes(size(small.measured)) && small.plan.sendWidth === bw && small.plan.sendHeight === bh && small.exact && !small.plan.whole, `${size(small.measured)}, planned ${JSON.stringify(small.plan)}`)
    check('… sent as a PNG, with a mask of exactly its size, pure black and white, white where the brush went', small.parts[0].inlineData.mimeType === 'image/png' && small.measured.mask.join() === small.measured.base.join() && small.measured.impure === 0 && small.measured.white > 0 && small.measured.wrong === 0, `mask ${small.measured.mask.join('×')}, ${small.measured.white} white, ${small.measured.wrong} on the wrong side`)
    check('… and is a part of the picture at its own resolution, pixel for pixel, from where the plan said', Boolean(small.measured.origin) && small.measured.baseDiffers === 0 && small.measured.origin.join() === `${small.plan.x},${small.plan.y}`, small.measured.origin ? `cut at ${small.measured.origin.join(',')}, ${small.measured.baseDiffers} pixels differ` : 'not found in the picture')
    const [x0, y0, x1, y1] = small.measured.box
    const room = [x0, y0, bw - x1, bh - y1]
    check('… holding the painted area with room around it on every side', room.every((v) => v >= 24), `paint ${x1 - x0}×${y1 - y0}, room left/top/right/bottom ${room.join('/')}`)
    check('a 2K answer is asked for (the part sent has more than 1024×1024 pixels)', small.sent.body.generationConfig.imageConfig.imageSize === '2K' && small.sent.url === ENDPOINT)
    check('the kept version is 4096×4096, a lossless PNG, and not one pixel that is black in the mask that was sent has changed', /Done on the first try/.test(small.text) && untouchedOutside(small.c) && small.c.stray === 0 && small.c.result.join() === '4096,4096', kept(small.c))
    check('… and the answer inside it, pixel for pixel past the blend', small.c.deep > 10000 && small.c.deepGreen === small.c.deep, kept(small.c))
    check('nothing is said about softness, before or after', small.ahead === '' && !/softer/.test(small.text))
    check('the page was never held up for long while the 4K edit was made', small.longest < 1000, `longest task ${Math.round(small.longest)}ms`)

    // Full size before smaller: an area some 1800 px across still fits a
    // 2048×2048 cut, with less room around it, and is not made smaller
    const mid = await edit('a larger area, still at full size', 'M', [0.3, 0.3], [0.65, 0.65])
    const [mx0, my0, mx1, my1] = mid.measured.box
    check('an area about 1800 px across goes at full size too: a 2048×2048 cut of the picture’s own pixels', size(mid.measured) === '2048x2048' && mid.exact && mid.measured.baseDiffers === 0 && mx1 - mx0 > 1700 && my1 - my0 > 1700, `${size(mid.measured)}, paint ${mx1 - mx0}×${my1 - my0}, ${mid.measured.baseDiffers} pixels differ`)
    check('… with nothing said about softness, and the same guarantee', mid.ahead === '' && !/softer/.test(mid.text) && untouchedOutside(mid.c) && mid.c.stray === 0 && mid.c.deepGreen === mid.c.deep, kept(mid.c))

    // A long band: the model's 2K size that leaves the most room around it
    const band = await edit('a long band', 'M', [0.2, 0.5], [0.75, 0.5])
    const [cw, ch] = band.measured.base
    check('a long painted band is cut in another of the model’s 2K sizes, at full size and within the limits', MODEL_2K.includes(size(band.measured)) && cw !== ch && withinLimits(cw, ch) && band.exact && band.measured.baseDiffers === 0 && band.measured.origin?.join() === `${band.plan.x},${band.plan.y}`, `${size(band.measured)}, ${patches(cw, ch)} patches, cut at ${band.measured.origin?.join(',')}`)
    check('… kept to the same guarantee', untouchedOutside(band.c) && band.c.stray === 0 && band.c.deepGreen === band.c.deep && !/softer/.test(band.text), kept(band.c))

    // A real change outside the paint is still noticed on a cut part
    const all = await edit('an answer that differs everywhere', 'M', [0.3, 0.6], [0.42, 0.63], [{ mode: 'everywhere' }])
    check('an answer that changed the whole part: nothing outside the mask is taken, and the turn says the model changed things there', untouchedOutside(all.c) && all.c.stray === 0 && /changed things outside the painted area too — those were not taken/.test(all.text), kept(all.c))

    // Too much painted to send at full size: said before Apply, sent smaller, and said again after
    const wide = await edit('a very large area', 'L', [0.12, 0.12], [0.88, 0.88])
    const share = Math.round((wide.plan.sendWidth / wide.plan.width) * 100)
    check('a painted area that fits no cut at full size: a line by Apply says so before anything is spent, with the size it will go at, and Apply stays on', wide.applyOn && new RegExp(`sent at ${share}% of its size`).test(wide.ahead) && /come back softer/.test(wide.ahead) && /Painting less — or spots that are far apart one at a time/.test(wide.ahead) && share < 100, wide.ahead)
    check('… it is then sent in one of the model’s 2K sizes, within the limits, as planned', MODEL_2K.includes(size(wide.measured)) && withinLimits(...wide.measured.base) && wide.measured.base.join() === `${wide.plan.sendWidth},${wide.plan.sendHeight}` && wide.measured.mask.join() === wide.measured.base.join() && wide.measured.impure === 0 && wide.requests === 1, `${size(wide.measured)} for a part of ${wide.plan.width}×${wide.plan.height}`)
    check('… the result is still the picture’s own size, and nothing changed where the mask that was sent (enlarged) is black', untouchedOutside(wide.c) && wide.c.stray === 0 && wide.c.result.join() === '4096,4096' && wide.c.deepNear === wide.c.deep, kept(wide.c))
    check('… and the turn says the painted part is softer, and by how much', new RegExp(`sent at ${share}% size, so the painted part is softer`).test(wide.text), wide.text.split('\n').find((l) => /softer/.test(l)) || 'no note')
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }

  // ---- 3. A picture held as JPEG (the user saves as JPG): sent as it is, kept losslessly
  {
    const kase = 'C-remove-spoon__mild'
    const { p, calls, errors } = await open(browser, helper, b64(kase, 'orig.png'), { kase, settings: { format: 'jpg' } })
    await tool(p, 'Paint area').click()
    const stroke = await paint(p, [0.3, 0.3], [0.5, 0.4])
    const said = await apply(p, 'make it green')
    const parts = calls.paint[0].body.contents[0].parts
    const held = await p.evaluate(async (DLG) => { const i = [...document.querySelectorAll(`${DLG} section img`)].find((i) => i.alt === 'Original'); const blob = await (await fetch(i.dataset.full || i.src)).blob(); const bytes = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let at = 0; at < bytes.length; at += 0x8000) s += String.fromCharCode(...bytes.subarray(at, at + 0x8000)); return { type: blob.type, data: btoa(s) } }, DLG)
    const measured = await helper.evaluate((a) => window.tools.sent(a), { base: parts[0].inlineData.data, baseMime: parts[0].inlineData.mimeType, mask: parts[1].inlineData.data, maskMime: 'image/png', stroke, picture: [900, 600] })
    check('a picture held as JPEG is sent whole as its own bytes, with a PNG mask of its size', held.type === 'image/jpeg' && parts[0].inlineData.mimeType === 'image/jpeg' && parts[0].inlineData.data === held.data && parts[1].inlineData.mimeType === 'image/png' && measured.mask.join() === '900,600' && measured.impure === 0 && measured.wrong === 0, `${parts[0].inlineData.mimeType}, mask ${measured.mask.join('×')}`)
    const c = await compare(p, 'Original', 'Version 1', stroke, 12, maskOf(calls.paint[0], [0, 0, 900, 600]))
    const download = await p.locator(`${DLG} button:has-text("Download Version 1")`).getAttribute('title')
    check('the result is held as a lossless PNG, identical to the JPEG’s pixels outside the paint, and downloads as JPG', /Done/.test(said) && untouchedOutside(c) && c.deepGreen === c.deep && /JPG/.test(download), `${kept(c)} · ${download}`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }

  // ---- 4. A picture under 512 px: painted edits are not available for it
  {
    const { p, calls, errors } = await open(browser, helper, await helper.evaluate(() => window.tools.small(480, 360)))
    await tool(p, 'Paint area').click()
    await paint(p, [0.3, 0.5], [0.6, 0.5])
    await p.locator(`${DLG} textarea`).last().fill('anything')
    const text = await p.locator(DLG).innerText()
    check('a picture smaller than 512 px on a side: said so, and Apply stays off', /at least 512 px on its shorter side — this one is 480×360/.test(text) && (await applyButton(p).isDisabled()) && calls.paint.length === 0)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }

  // ---- 5. Fingers: one paints, two move and zoom the picture and leave no paint
  {
    const kase = 'C-remove-spoon__mild'
    const { p, errors, context } = await open(browser, helper, b64(kase, 'orig.png'), { kase, touch: true, viewport: { width: 1100, height: 800 } })
    await tool(p, 'Paint area').click()
    await p.waitForSelector(PAINT)
    const v = await view(p)
    const cdp = await context.newCDPSession(p)
    const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) })
    const at = (fx, fy) => [Math.round(v.x + fx * v.w), Math.round(v.y + fy * v.h)]
    const [sx, sy] = at(0.3, 0.4), [ex, ey] = at(0.6, 0.5)
    await touch('touchStart', [[sx, sy]])
    for (let i = 1; i <= 6; i++) { await touch('touchMove', [[sx + ((ex - sx) * i) / 6, sy + ((ey - sy) * i) / 6]]); await frame(p) }
    await touch('touchEnd', [])
    await frame(p)
    const one = await strokes(p)
    const last = one[0]?.points[one[0].points.length - 1]
    check('one finger paints a stroke where it went', one.length === 1 && near(one[0].points[0].x, (sx - v.x) / v.w, 1 / v.w) && near(last.x, (ex - v.x) / v.w, 1 / v.w) && near(last.y, (ey - v.y) / v.h, 1 / v.h), one.length ? `${one[0].points.length} points` : 'no stroke')
    const [cx, cy] = at(0.5, 0.6)
    await touch('touchStart', [[cx - 40, cy]])
    await touch('touchMove', [[cx - 44, cy + 3]])
    await touch('touchStart', [[cx - 44, cy + 3], [cx + 40, cy]])
    for (const d of [60, 80, 100]) { await touch('touchMove', [[cx - d, cy], [cx + d, cy]]); await frame(p) }
    for (const s of [10, 20, 30]) { await touch('touchMove', [[cx - 100 - s, cy - s], [cx + 100 - s, cy - s]]); await frame(p) }
    await touch('touchEnd', [[cx - 130, cy - 30]])
    await touch('touchEnd', [])
    await frame(p)
    const pinched = await view(p)
    check('two fingers zoom and move the picture, and leave no paint behind (not even the first finger’s start)', pinched.w > v.w * 2 && (await strokes(p)).length === 1, `×${r2(pinched.w / v.w)}, ${(await strokes(p)).length} stroke`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }

  // ---- 6. Mock mode: no key, no network, and a painted edit still works
  {
    const { p, calls, errors } = await open(browser, helper, '', { mock: true })
    await tool(p, 'Paint area').click()
    const stroke = await paint(p, [0.3, 0.4], [0.6, 0.5])
    const said = await apply(p, 'try it without a key')
    const c = await compare(p, 'Original', 'Version 1', stroke)
    check('in mock mode a painted edit is made without any request, through the mock’s refusals', /Done in \d tries/.test(said) && calls.paint.length === 0 && calls.plain.length === 0, said.split('\n').find((l) => /Done|Gave|wrong/.test(l)))
    check('… and the result is changed inside the paint and identical outside it', untouchedOutside(c) && c.deepChanged > c.deep * 0.9, kept(c))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }

  // ---- 7. Where a background thread can't be started, the same work is done in the page
  {
    const kase = 'C-remove-spoon__mild'
    const { p, calls, errors } = await open(browser, helper, b64(kase, 'orig.png'), { kase, noWorkers: true })
    await tool(p, 'Paint area').click()
    const stroke = await paint(p, [0.3, 0.3], [0.5, 0.4])
    const said = await apply(p, 'make it green')
    const c = await compare(p, 'Original', 'Version 1', stroke, 12, maskOf(calls.paint[0], [0, 0, 900, 600]))
    check('without background threads a painted edit is made all the same, to the same guarantee', /Done on the first try/.test(said) && calls.paint.length === 1 && untouchedOutside(c) && c.deepGreen === c.deep, kept(c))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }

  // ---- 8. A model that answers in a shape of its own: never retried blindly
  {
    // (a) The picture already has one of the model's shapes, and the answer
    // is always another: with 50 tries allowed, at most 2 requests are spent
    const kase = 'C-remove-spoon__mild'
    const { p, calls, errors } = await open(browser, helper, b64(kase, 'orig.png'), { kase, settings: { attemptsCap: 50 } })
    calls.always = { mode: 'fixed', size: [1344, 756] }
    await tool(p, 'Paint area').click()
    await paint(p, [0.3, 0.3], [0.5, 0.4])
    const text = await apply(p, 'answered 1344×756 every time')
    check('a model that always answers 1344×756 to a 900×600 picture costs at most 2 requests (50 tries were allowed)', calls.paint.length >= 1 && calls.paint.length <= 2, `${calls.paint.length} request(s)`)
    check('… and the turn says what happened and what to try — not to raise Max attempts', /answered with a picture of another shape than it was sent/.test(text) && /Paint a smaller area, or one spot at a time/.test(text) && !/Max attempts/.test(text) && !/Key 1/.test(text) && !(await hasVersion(p, 'Version 1')), text.split('\n').find((l) => /shape/.test(l)) || text.slice(0, 160))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }
  {
    // (b) A picture of a free shape (1000×700), and a model that answers in
    // the nearest of its own shapes: the first answer does not fit, the edit
    // is planned again in the model's shapes and sent once more, and from
    // then on the page plans that way from the start
    const first = await helper.evaluate(() => window.tools.small(1000, 700))
    const { p, calls, errors } = await open(browser, helper, first)
    calls.always = { mode: 'model-shape' }
    const docShape = (w, h) => MODEL_2K.some((d) => { const [a, b] = d.split('x').map(Number); return Math.abs(w / h / (a / b) - 1) < 0.004 })
    await tool(p, 'Paint area').click()
    const stroke = await paint(p, [0.3, 0.3], [0.5, 0.4])
    const before = await planOf(p)
    const text = await apply(p, 'a free shape, first time')
    const sizes = []
    for (const call of calls.paint) sizes.push(await sizeOfPart(helper, call.body.contents[0].parts[0]))
    check('the first request sends the picture whole, as planned (nothing was known about the model’s shapes yet)', before.whole && sizes[0]?.join() === '1000,700', `${sizes[0]?.join('×')}`)
    check('its answer came in another shape: one more request, with a part in one of the model’s own shapes, at its own size', calls.paint.length === 2 && docShape(...sizes[1]) && !docShape(...sizes[0]) && sizes[1][0] <= 1000 && sizes[1][1] <= 700, sizes.map((z) => z.join('×')).join(' then '))
    const c = await compare(p, 'Original', 'Version 1', stroke, 48)
    check('… whose answer fits: the edit is done, identical outside the paint, the answer inside, nothing said about softness', /Done on the first try/.test(text) && untouchedOutside(c) && c.deepNear === c.deep && !/softer/.test(text), kept(c))
    // The same stroke again: planned in the model's shapes from the start now
    await selectVersion(p, 'Original')
    await tool(p, 'Paint area').click()
    const again = await paint(p, [0.3, 0.3], [0.5, 0.4])
    const learned = await planOf(p)
    const text2 = await apply(p, 'a free shape, second time')
    const size3 = await sizeOfPart(helper, calls.paint[2].body.contents[0].parts[0])
    const c2 = await compare(p, 'Original', 'Version 2', again, 48, maskOf(calls.paint[2], [learned.x, learned.y, learned.width, learned.height]))
    check('the next painted edit on the page is planned in the model’s shapes from the start: one request, the same part as before', calls.paint.length === 3 && !learned.whole && docShape(learned.width, learned.height) && size3.join() === `${learned.sendWidth},${learned.sendHeight}` && size3.join() === sizes[1].join() && /Done on the first try/.test(text2), `${size3.join('×')}, planned ${JSON.stringify(learned)}`)
    check('… kept to the same guarantee, exactly by the mask that was sent', untouchedOutside(c2) && c2.stray === 0 && c2.deepNear === c2.deep, kept(c2))
    // Painted almost everywhere: no part in one of the model's shapes holds it — said before anything is sent
    await selectVersion(p, 'Original')
    await tool(p, 'Paint area').click()
    await brushButton(p, 'L').click()
    await paint(p, [0.05, 0.5], [0.95, 0.5])
    await paint(p, [0.5, 0.08], [0.5, 0.92])
    await p.locator(`${DLG} textarea`).last().fill('too much for any of its shapes')
    const tooMuch = { plan: await planOf(p), text: await p.locator(DLG).innerText(), applyOff: await applyButton(p).isDisabled() }
    check('an area no part in the model’s shapes can hold: said in plain words by Apply, which stays off', Boolean(tooMuch.plan?.problem) && /paint a smaller area, or one spot at a time/.test(tooMuch.text) && tooMuch.applyOff && calls.paint.length === 3, tooMuch.plan?.problem)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }
  {
    // (c) A free shape (1200×1000) and a model whose answers never fit, not
    // even to a part in one of its own shapes: two requests, then the end
    const first = await helper.evaluate(() => window.tools.small(1200, 1000))
    const { p, calls, errors } = await open(browser, helper, first, { settings: { attemptsCap: 50 } })
    calls.always = { mode: 'wrong-shape' }
    await tool(p, 'Paint area').click()
    await paint(p, [0.3, 0.3], [0.5, 0.4])
    const text = await apply(p, 'never the right shape')
    const sizes = []
    for (const call of calls.paint) sizes.push(await sizeOfPart(helper, call.body.contents[0].parts[0]))
    check('answers that never fit cost exactly 2 requests: the picture as it is, then a part in one of the model’s shapes', calls.paint.length === 2 && sizes[0].join() === '1200,1000' && sizes[1].join() !== '1200,1000', sizes.map((z) => z.join('×')).join(' then '))
    check('… and the edit ends there, saying what happened and what to try', /another shape than it was sent — also when it was sent a part in one of its own shapes/.test(text) && /Paint a smaller area, or one spot at a time/.test(text) && !/Max attempts/.test(text) && !(await hasVersion(p, 'Version 1')), text.split('\n').find((l) => /shape/.test(l)) || text.slice(0, 160))
    check('a 1200×1000 picture (more than 1024×1024 pixels) asks for a 2K answer, so the answer is not smaller than what was sent', calls.paint[0].body.generationConfig.imageConfig.imageSize === '2K')
    await tool(p, 'Paint area').click()
    await paint(p, [0.3, 0.3], [0.5, 0.4])
    check('nothing was learned from answers that never fitted: the next edit is planned as before', (await planOf(p))?.whole === true)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }

  // ---- 9. The request for a lossless answer, where the API does not take it
  {
    const kase = 'C-remove-spoon__mild'
    const { p, calls, errors } = await open(browser, helper, b64(kase, 'orig.png'), { kase })
    await tool(p, 'Paint area').click()
    const stroke = await paint(p, [0.3, 0.3], [0.5, 0.4])
    calls.script.push({ status: 400, message: 'Invalid JSON payload received. Unknown name "responseFormat" at \'generation_config\': Cannot find field.', name: 'INVALID_ARGUMENT' })
    const text = await apply(p, 'refused with the field, taken without')
    const [one, two] = calls.paint.map((c) => c.body.generationConfig)
    const c = await compare(p, 'Original', 'Version 1', stroke, 12, maskOf(calls.paint[1], [0, 0, 900, 600]))
    check('refused with HTTP 400 while asking for a lossless answer: sent once more without that field, and the edit is done', calls.paint.length === 2 && one.responseFormat?.image?.mimeType === 'IMAGE_PNG' && !('responseFormat' in two) && /Done on the first try/.test(text) && untouchedOutside(c) && c.deepGreen === c.deep, `${calls.paint.length} requests · ${text.split('\n').find((l) => /Done|rejected/.test(l))}`)
    await selectVersion(p, 'Original')
    await tool(p, 'Paint area').click()
    await paint(p, [0.3, 0.6], [0.5, 0.7])
    const text2 = await apply(p, 'the next edit')
    check('… and for the rest of the page’s life the field is not sent again: the next edit is one request without it', calls.paint.length === 3 && !('responseFormat' in calls.paint[2].body.generationConfig) && /Done on the first try/.test(text2), `${calls.paint.length - 2} request`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }

  // ---- 10. The limits, counted in patches: Google's own 8:1 2K size goes whole, and a single dab of the finest brush counts
  {
    const first = await helper.evaluate(() => window.tools.small(5632, 704))
    const { p, calls, errors } = await open(browser, helper, first)
    await tool(p, 'Paint area').click()
    await brushButton(p, 'XS').click()
    const v = await view(p)
    const at = onScreen(v, 0.9, 0.5)
    await p.mouse.click(at.x, at.y); await frame(p)
    const dab = (await strokes(p))[0]
    await p.locator(`${DLG} textarea`).last().fill('one dab of the finest brush')
    const plan = await planOf(p)
    check('on a 5632×704 picture a single dab of the finest brush counts as painted: Apply is on', dab?.points.length === 1 && dab.r === BRUSH.XS && (await applyButton(p).isEnabled()) && Boolean(plan) && !plan.problem, JSON.stringify(plan))
    const text = await apply(p, 'one dab of the finest brush')
    const parts = calls.paint[0].body.contents[0].parts
    const measured = await helper.evaluate((a) => window.tools.sent(a), { base: parts[0].inlineData.data, baseMime: parts[0].inlineData.mimeType, mask: parts[1].inlineData.data, maskMime: 'image/png', stroke: dab, picture: [5632, 704] })
    check('a 5632×704 picture (176×22 patches, 8:1) is within the limits: sent whole, as its own bytes, not made smaller', plan.whole && parts[0].inlineData.data === first && measured.mask.join() === '5632,704' && measured.white > 0 && measured.impure === 0 && withinLimits(5632, 704), `mask ${measured.mask.join('×')}, ${measured.white} white`)
    const c = await compare(p, 'Original', 'Version 1', dab, 12, maskOf(calls.paint[0], [0, 0, 5632, 704]))
    check('… and the dab is edited: only pixels white in the mask changed', /Done on the first try/.test(text) && untouchedOutside(c) && c.stray === 0 && c.changed > 0 && c.changed <= measured.white, kept(c))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }
  {
    // Over the limits, with no room for any of the model's 2K sizes: a cut of its own shape, at full size
    const first = await helper.evaluate(() => window.tools.small(3000, 1500))
    const { p, calls, errors } = await open(browser, helper, first)
    await tool(p, 'Paint area').click()
    const stroke = await paint(p, [0.4, 0.4], [0.5, 0.5])
    const plan = await planOf(p), ahead = await saidAhead(p)
    const text = await apply(p, 'a cut of a free shape')
    const size = await sizeOfPart(helper, calls.paint[0].body.contents[0].parts[0])
    check('a 3000×1500 picture (over the limits, too small for the model’s 2K sizes) is cut at full size, within the patch budget', !plan.whole && plan.sendWidth === plan.width && plan.sendHeight === plan.height && size.join() === `${plan.width},${plan.height}` && withinLimits(...size) && !MODEL_2K.includes(size.join('x')) && ahead === '', `${size.join('×')}, ${patches(...size)} patches`)
    const c = await compare(p, 'Original', 'Version 1', stroke, 12, maskOf(calls.paint[0], [plan.x, plan.y, plan.width, plan.height]))
    check('… and kept to the same guarantee', /Done on the first try/.test(text) && untouchedOutside(c) && c.stray === 0 && c.deepGreen === c.deep && !/softer/.test(text), kept(c))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }

  // ---- 11. "The model changed things outside the painted area" is not said when it did not
  {
    // 4K line art: the small copies the comparison is made on must be made the same way
    const first = await helper.evaluate(() => window.tools.lineart(4096, 4096))
    const { p, calls, errors } = await open(browser, helper, first)
    const edit = async (label, brush, from, to, mode) => {
      await selectVersion(p, 'Original')
      await tool(p, 'Paint area').click()
      await brushButton(p, brush).click()
      await paint(p, from, to)
      const plan = await planOf(p)
      calls.script.push({ mode })
      return { plan, text: await apply(p, label) }
    }
    const spot = await edit('a small spot, answered as JPEG', 'M', [0.41, 0.37], [0.47, 0.4], 'jpeg')
    check('4K line art, a part cut at its own size, answered exactly as sent (as a JPEG): no note about changes outside', /Done on the first try/.test(spot.text) && spot.plan.sendWidth === spot.plan.width && !/outside the painted area too/.test(spot.text) && /Only the painted area was taken/.test(spot.text), spot.text.split('\n').find((l) => /painted area/.test(l) && !/make|spot/.test(l)))
    const large = await edit('a large area, sent smaller', 'L', [0.25, 0.3], [0.75, 0.7], 'inside')
    check('4K line art, a part sent smaller, answered exactly as sent: no note about changes outside either', /Done on the first try/.test(large.text) && large.plan.sendWidth < large.plan.width && !/outside the painted area too/.test(large.text) && /Only the painted area was taken/.test(large.text))
    const all = await edit('really changed everywhere', 'M', [0.41, 0.37], [0.47, 0.4], 'everywhere')
    check('… and a real change outside the paint is still reported on it', /changed things outside the painted area too — those were not taken/.test(all.text))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }
  {
    // A picture with transparency: compared as shown, so clear pixels (whose stored colour a canvas does not keep) do not count
    const first = await helper.evaluate(() => window.tools.clear(900, 600))
    const { p, calls, errors } = await open(browser, helper, first)
    await tool(p, 'Paint area').click()
    const stroke = await paint(p, [0.2, 0.3], [0.8, 0.4])
    const text = await apply(p, 'a picture with clear parts')
    const c = await compare(p, 'Original', 'Version 1', stroke, 12, maskOf(calls.paint[0], [0, 0, 900, 600]))
    check('a picture with transparency, answered as sent: no note about changes outside, and nothing outside the mask changed', /Done on the first try/.test(text) && !/outside the painted area too/.test(text) && /Only the painted area was taken/.test(text) && untouchedOutside(c) && c.stray === 0, kept(c))
    // The model only takes a picture without see-through pixels: what is
    // sent is the picture laid on white, and the painted part of what is
    // kept is solid. Outside the paint it is as see-through as it was (the
    // check above compares all four channels).
    const sentBase = calls.paint[0].body.contents[0].parts[0].inlineData
    const flat = await helper.evaluate((a) => window.tools.onWhite(a), { base: sentBase.data, baseMime: sentBase.mimeType, original: first })
    check('a picture with see-through pixels is sent laid on white: not one see-through pixel in what the model gets', flat.same && flat.wasClear > 100000 && flat.clear === 0 && flat.off === 0, JSON.stringify(flat))
    const solid = await p.evaluate(async ({ DLG, mask, GREEN }) => {
      const imgs = [...document.querySelectorAll(`${DLG} section img`)]
      const url = (alt) => { const i = imgs.find((i) => i.alt === alt); return i.dataset.full || i.src }
      const px = async (source) => { const bm = await createImageBitmap(await (await fetch(source)).blob()); const cv = new OffscreenCanvas(bm.width, bm.height); const x = cv.getContext('2d'); x.drawImage(bm, 0, 0); return { W: bm.width, H: bm.height, d: x.getImageData(0, 0, bm.width, bm.height).data } }
      const [o, r, m] = [await px(url('Original')), await px(url('Version 1')), await px(`data:image/png;base64,${mask}`)]
      const W = o.W, H = o.H
      const white = (x, y) => x >= 0 && y >= 0 && x < W && y < H && m.d[(y * W + x) * 4] > 127
      // "Deep": white in the mask with only white for 8 px around (past the blend at the paint's edge)
      const out = { deep: 0, deepSolidGreen: 0, deepWasClear: 0, edge: 0, edgeDark: 0, outsideAlphaChanged: 0 }
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4
        if (!white(x, y)) { if (o.d[i + 3] !== r.d[i + 3]) out.outsideAlphaChanged++; continue }
        const deep = white(x - 8, y) && white(x + 8, y) && white(x, y - 8) && white(x, y + 8) && white(x - 6, y - 6) && white(x + 6, y + 6) && white(x - 6, y + 6) && white(x + 6, y - 6)
        const green = Math.abs(r.d[i] - GREEN[0]) <= 16 && Math.abs(r.d[i + 1] - GREEN[1]) <= 16 && Math.abs(r.d[i + 2] - GREEN[2]) <= 16
        if (deep) {
          out.deep++
          if (o.d[i + 3] < 255) out.deepWasClear++
          if (r.d[i + 3] === 255 && green) out.deepSolidGreen++
        } else if (o.d[i + 3] === 0 && r.d[i + 3] >= 64) {
          // At the paint's edge over a clear part: what shows there is the answer's colour, fading in — not darkened by what a clear pixel is stored as
          out.edge++
          if (!green) out.edgeDark++
        }
      }
      return out
    }, { DLG, mask: calls.paint[0].body.contents[0].parts[1].inlineData.data, GREEN })
    check('… inside the painted area the kept picture is solid and the answer’s own, also where the picture was see-through; outside, not one pixel is more or less see-through than it was', solid.deep > 5000 && solid.deepWasClear > 1000 && solid.deepSolidGreen === solid.deep && solid.outsideAlphaChanged === 0, JSON.stringify(solid))
    check('… and at the paint’s edge over a clear part the answer fades in in its own colour (no dark rim)', solid.edge > 50 && solid.edgeDark === 0, `${solid.edgeDark} of ${solid.edge} edge pixels off colour`)
    check('… and the turn says that the painted part of a see-through picture becomes solid', /see-through parts/.test(text) && /painted part of the result is solid/.test(text), text.replace(/\s+/g, ' ').slice(-260))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }

  {
    // … and when the answer comes back opaque, its clear parts filled white: still no change to the picture
    const first = await helper.evaluate(() => window.tools.clear(900, 600))
    const { p, calls, errors } = await open(browser, helper, first)
    await tool(p, 'Paint area').click()
    await paint(p, [0.2, 0.3], [0.8, 0.4])
    calls.script.push({ mode: 'on-white' })
    const text = await apply(p, 'answered on white')
    check('a picture with transparency, answered with its clear parts filled white: no note about changes outside', /Done on the first try/.test(text) && !/outside the painted area too/.test(text) && /Only the painted area was taken/.test(text))
    {
      // A see-through part alone is enough: paint that stays inside the
      // solid third of the picture still has the whole picture sent — on white
      await tool(p, 'Paint area').click().catch(() => undefined)
      await paint(p, [0.8, 0.7], [0.9, 0.8])
      const again = await apply(p, 'paint on the solid part only')
      const sent = calls.paint[calls.paint.length - 1].body.contents[0].parts[0].inlineData
      const flat = await helper.evaluate((a) => window.tools.onWhite(a), { base: sent.data, baseMime: sent.mimeType, original: first })
      check('paint on a solid part of a see-through picture: what is sent has no see-through pixel either, and the turn says so', flat.clear === 0 && /see-through parts/.test(again), JSON.stringify(flat))
    }
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }

  // ---- 11b. Paint that reaches all four edges of a picture of no model shape: still planned and sent
  for (const [W, H] of [[2732, 2048], [2049, 2047]]) {
    const first = await helper.evaluate(([w, h]) => window.tools.small(w, h), [W, H])
    const { p, calls, errors } = await open(browser, helper, first)
    await tool(p, 'Paint area').click()
    await brushButton(p, 'S').click()
    await paint(p, [0.01, 0.01], [0.99, 0.01])
    await paint(p, [0.99, 0.01], [0.99, 0.99])
    await paint(p, [0.99, 0.99], [0.01, 0.99])
    await paint(p, [0.01, 0.99], [0.01, 0.01])
    const plan = await planOf(p), ahead = await saidAhead(p)
    // (Apply only comes on with an instruction: a refused area keeps it off even then)
    const enabled = !!plan && !plan.problem
    const text = enabled ? await apply(p, 'a frame along every edge') : ''
    const size = calls.paint[0] ? await sizeOfPart(helper, calls.paint[0].body.contents[0].parts[0]) : [0, 0]
    const share = plan && !plan.problem ? Math.min(plan.sendWidth / plan.width, plan.sendHeight / plan.height) : 0
    check(`${W}×${H} painted along all four edges: planned (not refused), sent within the limits, and said ahead when smaller`, enabled && plan && !plan.problem && withinLimits(...size) && size.join() === `${plan.sendWidth},${plan.sendHeight}` && (share >= 1 ? ahead === '' : /come back softer/.test(ahead)) && /Done on the first try/.test(text), `${plan?.width}×${plan?.height} sent ${size.join('×')} (${Math.round(share * 100)}%), ${patches(...size)} patches`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }

  // ---- 12. The tool switch covers no part of the picture, at fit or zoomed all the way in, at three window sizes
  for (const [width, height] of [[1440, 950], [1280, 720], [820, 1100]]) {
    const kase = 'C-remove-spoon__mild'
    const { p, errors } = await open(browser, helper, b64(kase, 'orig.png'), { kase, viewport: { width, height } })
    const fit = await underSwitch(p)
    for (let i = 0; i < 20 && !(await zoomButton(p, 'Zoom in').isDisabled()); i++) await zoomButton(p, 'Zoom in').click()
    await frame(p)
    await p.evaluate((sel) => { const pane = document.querySelector(sel); pane.scrollLeft = 0; pane.scrollTop = 0 }, STAGE)
    await frame(p)
    const zoomed = await underSwitch(p)
    // A click near the picture's very corner reaches the picture
    const corner = await view(p)
    await p.mouse.click(corner.x + 60, corner.y + 8); await frame(p)
    check(`${width}×${height}: the tool switch covers none of the picture at fit or at maximum zoom scrolled to the top-left, and a click by the corner places an arrow`, !fit.overStage && fit.blocked === 0 && !zoomed.overStage && zoomed.blocked === 0 && (await arrowsShown(p)) === 1, `fit ${JSON.stringify(fit)}, zoomed ${JSON.stringify(zoomed)}`)
    // The switch sits by the instruction box, not in the stage's column: one
    // more thing in the row under the picture wraps that row once a result is
    // shown, and the fitted picture gets smaller
    const beside = await p.evaluate(({ DLG, STAGE }) => {
      const group = document.querySelector(`${DLG} [role=group][aria-label=Tool]`), box = document.querySelector(`${DLG} textarea`), stage = document.querySelector(STAGE)
      let n = group
      while (n && !n.contains(box)) n = n.parentElement
      return !!n && !n.contains(stage)
    }, { DLG, STAGE })
    check(`${width}×${height}: the tool switch is with the instruction box, outside the picture’s column`, beside)
    check(`${width}×${height}: no page errors`, errors.length === 0, errors.join(' | '))
    await p.close()
  }

  await browser.close()
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
})()
