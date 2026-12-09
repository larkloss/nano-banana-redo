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
// JPEG, at another size, in another shape.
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
const BRUSH = { S: 0.02, M: 0.045, L: 0.09 }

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
      async answer({ base, baseMime, mask, mode }) {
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
        if (mode === 'jpeg') return { data: await encode(full, 'image/jpeg', 0.9), mimeType: 'image/jpeg' }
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
    const next = calls.script.shift() || { mode: 'inside' }
    if (next.status) return json({ error: { code: next.status, message: next.message, status: next.name, ...(next.details ? { details: next.details } : {}) } }, next.status)
    if (next.block) return json({ promptFeedback: { blockReason: next.block } })
    if (next.finish) return json({ candidates: [{ content: { parts: [] }, finishReason: next.finish }] })
    if (next.hang) return new Promise((resolve) => calls.hung.push(() => route.abort().catch(() => undefined).then(resolve)))
    const [base, mask] = parts
    const made = (mode) => helper.evaluate((a) => window.tools.answer(a), { base: base.inlineData.data, baseMime: base.inlineData.mimeType, mask: mask.inlineData.data, mode })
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
async function compare(p, a, b, stroke, tolerance = 12) {
  return p.evaluate(async ({ a, b, stroke, GREEN, DLG, tolerance }) => {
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
    let changed = 0, outside = 0, furthest = 0, deep = 0, deepChanged = 0, deepGreen = 0, deepNear = 0
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4
      const differs = pa[i] !== pc[i] || pa[i + 1] !== pc[i + 1] || pa[i + 2] !== pc[i + 2] || pa[i + 3] !== pc[i + 3]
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
    return { ...out, changed, outside, furthest: Math.round(furthest * 100) / 100, deep, deepChanged, deepGreen, deepNear }
  }, { a, b, stroke, GREEN, DLG, tolerance })
}
const kept = (c) => `${c.result?.join('×')} ${c.type}, ${c.changed} px changed, ${c.outside} of them outside the paint (furthest ${c.furthest}px past its edge), inside: ${c.deepChanged}/${c.deep} changed, ${c.deepGreen} exactly the answer’s`
// The picture is its source everywhere outside the paint, a lossless PNG of the source's size
const untouchedOutside = (c) => c.png && c.type === 'image/png' && c.result[0] === c.source[0] && c.result[1] === c.source[1] && c.outside === 0 && c.changed > 0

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
    await brushButton(p, 'S').click()
    await p.mouse.move(hoverAt.x + 1, hoverAt.y); await frame(p)
    const ringS = await ring()
    check('L is a 9% brush and S a 2% one', near(ringL.r, BRUSH.L * unit1, 0.5) && near(ringS.r, BRUSH.S * unit1, 0.5), `${r2(ringL.r)}px, ${r2(ringS.r)}px`)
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
    check('no system instruction and no tools go with it (both are set on the main page)', !('systemInstruction' in sent.body) && !('system_instruction' in sent.body) && !('tools' in sent.body) && !('systemInstruction' in config) && !/purple/.test(JSON.stringify(sent.body).slice(-2000)), Object.keys(sent.body).join(', '))
    check('a 900×600 picture is sent whole, as the bytes it is held in', parts[0]?.inlineData?.data === first && parts[0]?.inlineData?.mimeType === 'image/png')
    const measured = await helper.evaluate((a) => window.tools.sent(a), { base: parts[0].inlineData.data, baseMime: parts[0].inlineData.mimeType, mask: parts[1].inlineData.data, maskMime: 'image/png', stroke, picture: [900, 600] })
    check('the mask is a PNG of exactly the base image’s size', measured.base.join() === '900,600' && measured.mask.join() === '900,600' && Buffer.from(parts[1].inlineData.data, 'base64').subarray(0, 8).toString('hex') === '89504e470d0a1a0a', `base ${measured.base.join('×')}, mask ${measured.mask.join('×')}`)
    check('… of pure black and pure white only, white exactly where the brush went (to the pixel and a half)', measured.impure === 0 && measured.white > 0 && measured.wrong === 0, `${measured.white} white, ${measured.impure} other, ${measured.wrong} on the wrong side`)

    // What is kept
    check('the edit is done on the first try', /Done on the first try/.test(said), said.split('\n').find((l) => /Done|Gave|wrong/.test(l)))
    const c1 = await compare(p, 'Original', 'Version 1', stroke)
    check('the kept version is the picture’s own size, a lossless PNG, identical to the source everywhere outside the paint', untouchedOutside(c1), kept(c1))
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
      if (expect.result) { version++; c = await compare(p, 'Original', `Version ${version}`, s, expect.tolerance) }
      return { text, requests, c, s }
    }
    const line = (text) => text.split('\n').find((l) => /Done|Gave|Stopped|rejected|wrong|denied/.test(l)) || text.slice(0, 120)

    const everywhere = await round('an answer that differs everywhere', [{ mode: 'everywhere' }], { result: true })
    check('an answer that changed the whole picture: still identical outside the paint', untouchedOutside(everywhere.c) && everywhere.c.deepChanged === everywhere.c.deep, kept(everywhere.c))
    check('… and the turn says the model changed things outside the painted area, which were not taken', /changed things outside the painted area too — those were not taken/.test(everywhere.text))

    const jpeg = await round('an answer as JPEG', [{ mode: 'jpeg' }], { result: true, tolerance: 48 })
    check('an answer returned as JPEG: a lossless PNG, identical outside the paint, the answer inside', untouchedOutside(jpeg.c) && jpeg.c.deepNear === jpeg.c.deep, kept(jpeg.c))
    check('… without a note about changes outside (recompression is not a change)', !/outside the painted area too/.test(jpeg.text) && /Only the painted area was taken/.test(jpeg.text))

    const half = await round('an answer at half size', [{ mode: 'half' }], { result: true, tolerance: 48 })
    check('an answer at half the size: scaled back up, identical outside the paint, the answer inside', untouchedOutside(half.c) && half.c.deepNear === half.c.deep && !/outside the painted area too/.test(half.text), kept(half.c))
    const twice = await round('an answer at double size', [{ mode: 'double' }], { result: true, tolerance: 48 })
    check('an answer at double the size: scaled back down, identical outside the paint, the answer inside', untouchedOutside(twice.c) && twice.c.deepNear === twice.c.deep && !/outside the painted area too/.test(twice.text), kept(twice.c))

    const shape = await round('wrong shape first', [{ mode: 'wrong-shape' }, { mode: 'inside' }], { result: true })
    check('an answer of another shape is not used: the edit is tried again, and the good answer after it is', shape.requests === 2 && /Done in 2 tries — 1 earlier answer wasn’t usable/.test(shape.text) && untouchedOutside(shape.c) && shape.c.deepGreen === shape.c.deep, `${shape.requests} requests · ${line(shape.text)}`)

    const hiccups = await round('server trouble first', [{ status: 500, message: 'Internal error encountered.', name: 'INTERNAL' }, { status: 429, message: 'Resource has been exhausted (e.g. check quota).', name: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1s' }] }, { mode: 'inside' }], { result: true })
    check('HTTP 500 and 429 are waited out and retried', hiccups.requests === 3 && /Done on the first try/.test(hiccups.text) && untouchedOutside(hiccups.c), `${hiccups.requests} requests · ${line(hiccups.text)}`)

    const blocked = await round('refused twice', [{ block: 'PROHIBITED_CONTENT' }, { finish: 'IMAGE_SAFETY' }, { mode: 'inside' }], { result: true })
    check('a moderation block (of the prompt, then of the picture) is retried like any refusal', blocked.requests === 3 && /Done in 3 tries/.test(blocked.text) && untouchedOutside(blocked.c), `${blocked.requests} requests · ${line(blocked.text)}`)

    const refused = await round('a broken request', [{ status: 400, message: 'The MASK image must match the BASE_IMAGE dimensions.', name: 'INVALID_ARGUMENT' }], { result: false })
    check('a 400 stops the edit at once, with the API’s own message shown', refused.requests === 1 && /Request rejected \(400\)\. The MASK image must match the BASE_IMAGE dimensions\./.test(refused.text), `${refused.requests} request · ${line(refused.text)}`)

    // Trying a painted edit again repeats it with the same painted area
    const turnsBefore = (await thread(p)).count
    await p.locator(`${DLG} button:has-text("Try this edit again")`).last().click()
    const again = await finished(p, turnsBefore + 1)
    version++
    const first400 = calls.paint[calls.paint.length - 2].body.contents[0].parts, retried = calls.paint[calls.paint.length - 1].body.contents[0].parts
    const cAgain = await compare(p, 'Original', `Version ${version}`, refused.s)
    check('"Try this edit again" repeats it with the same painted area and instruction', /Done on the first try/.test(again) && retried[1].inlineData.data === first400[1].inlineData.data && retried[2].text === first400[2].text && untouchedOutside(cAgain), line(again))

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
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }

  // ---- 2. A 4096×4096 picture: a part of it is sent, at its own resolution
  {
    const kase = 'A-4k__mild', first = b64(kase, 'orig.png')
    const { p, calls, errors } = await open(browser, helper, first, { kase })
    await p.evaluate(() => {
      // The longest stretch the page was held up for, while an edit runs
      window.__longest = 0
      new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__longest = Math.max(window.__longest, e.duration) }).observe({ entryTypes: ['longtask'] })
    })
    await tool(p, 'Paint area').click()
    const stroke = await paint(p, [0.3, 0.6], [0.42, 0.63])
    await p.evaluate(() => (window.__longest = 0))
    const said = await apply(p, 'make this patch green')
    const longest = await p.evaluate(() => window.__longest)
    const sent = calls.paint[0]
    const parts = sent.body.contents[0].parts
    const measured = await helper.evaluate((a) => window.tools.sent(a), { base: parts[0].inlineData.data, baseMime: parts[0].inlineData.mimeType, mask: parts[1].inlineData.data, maskMime: 'image/png', stroke, picture: [4096, 4096], original: first })
    const [bw, bh] = measured.base
    check('a 4K picture is not sent whole: the base image is within the limits (512 a side, 2048×2048 pixels, 8:1)', Math.min(bw, bh) >= 512 && bw * bh <= 2048 * 2048 && Math.max(bw, bh) <= 4096 && Math.max(bw / bh, bh / bw) <= 8 && bw * bh < 4096 * 4096, `${bw}×${bh}`)
    check('… sent as a PNG, with a mask of exactly its size, pure black and white, white where the brush went', parts[0].inlineData.mimeType === 'image/png' && measured.mask.join() === measured.base.join() && measured.impure === 0 && measured.white > 0 && measured.wrong === 0, `mask ${measured.mask.join('×')}, ${measured.white} white, ${measured.wrong} on the wrong side`)
    check('… and is a part of the picture at its own resolution, pixel for pixel', Boolean(measured.origin) && measured.baseDiffers === 0, measured.origin ? `cut at ${measured.origin.join(',')}, ${measured.baseDiffers} pixels differ` : 'not found in the picture')
    const [x0, y0, x1, y1] = measured.box
    const room = [x0, y0, bw - x1, bh - y1], quarter = [(x1 - x0) / 4, (y1 - y0) / 4, (x1 - x0) / 4, (y1 - y0) / 4]
    check('… holding the painted area with at least a quarter of its size around it on every side', room.every((v, i) => v >= quarter[i]), `paint ${x1 - x0}×${y1 - y0}, room left/top/right/bottom ${room.join('/')}`)
    check('a 2K answer is asked for (the part sent is 2K-sized)', sent.body.generationConfig.imageConfig.imageSize === '2K' && sent.url === ENDPOINT)
    const c = await compare(p, 'Original', 'Version 1', stroke)
    check('the kept version is 4096×4096, a lossless PNG, identical to the source everywhere outside the paint', /Done on the first try/.test(said) && untouchedOutside(c) && c.result.join() === '4096,4096', kept(c))
    check('… and the answer inside it, pixel for pixel past the blend', c.deep > 10000 && c.deepGreen === c.deep, kept(c))
    check('the page was never held up for long while the 4K edit was made', longest < 1000, `longest task ${Math.round(longest)}ms`)

    // Too much painted to send at full size: sent smaller, and said so
    await selectVersion(p, 'Original')
    await tool(p, 'Paint area').click()
    await brushButton(p, 'L').click()
    const wide = await paint(p, [0.12, 0.12], [0.88, 0.88])
    const wideText = await apply(p, 'a very large area')
    const wideSent = calls.paint[1].body.contents[0].parts
    const wideMeasured = await helper.evaluate((a) => window.tools.sent(a), { base: wideSent[0].inlineData.data, baseMime: wideSent[0].inlineData.mimeType, mask: wideSent[1].inlineData.data, maskMime: 'image/png', stroke: wide, picture: [4096, 4096] })
    const cw = await compare(p, 'Original', 'Version 2', wide, 48)
    check('a painted area too large for the limits is sent smaller, still within them', wideMeasured.base[0] * wideMeasured.base[1] <= 2048 * 2048 && Math.min(...wideMeasured.base) >= 512 && wideMeasured.mask.join() === wideMeasured.base.join() && wideMeasured.impure === 0, `${wideMeasured.base.join('×')}`)
    check('… the result is still the picture’s own size and identical outside the paint', untouchedOutside(cw) && cw.result.join() === '4096,4096' && cw.deepNear === cw.deep, kept(cw))
    check('… and the turn says the painted part is softer for it', /went smaller: the painted part is a little softer/.test(wideText))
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
    const c = await compare(p, 'Original', 'Version 1', stroke)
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
    const c = await compare(p, 'Original', 'Version 1', stroke)
    check('without background threads a painted edit is made all the same, to the same guarantee', /Done on the first try/.test(said) && calls.paint.length === 1 && untouchedOutside(c) && c.deepGreen === c.deep, kept(c))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }

  await browser.close()
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
})()
