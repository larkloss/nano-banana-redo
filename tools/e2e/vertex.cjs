// End-to-end check of Vertex AI access (Google's image models in the user's
// own Google Cloud project, signed in with Google), in the built app.
//
//   npm run build:single        (the page under test)
//   node tools/e2e/vertex.cjs [--shots[=folder]]
//
// Exits with status 1 if a check fails. --shots saves screenshots of the
// settings panel in each sign-in state and of the "sign in to carry on"
// banner (to tools/e2e/shots/ or the folder given).
//
// NOTHING here talks to Google. Its sign-in and the Vertex AI API can't be
// reached from where this runs, and there is no account to sign in with:
//   - the page is served from a made-up https address through page.route
//     (so that signing in is allowed at all; one case opens it as a file),
//   - Google's sign-in script (accounts.google.com/gsi/client) is replaced by
//     a stand-in that hands out made-up tokens, or behaves like a blocked or
//     closed popup, as the test says,
//   - every request to aiplatform.googleapis.com is written down and
//     answered here.
// So what is checked is what the app sends and how it reacts to each answer
// the documentation describes — not that Google accepts it.
const { chromium } = require('playwright')
const { execFileSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const ROOT = path.join(__dirname, '..', '..')
const PAGE = path.join(ROOT, 'nano-banana.html')
// Made up: never reaches the network
const ORIGIN = 'https://studio.test'
const VERTEX = 'https://aiplatform.googleapis.com'
const GEMINI = 'https://generativelanguage.googleapis.com'
const PROJECT = 'proj-42'
const CLIENT = '1234567890-abc.apps.googleusercontent.com'
const ACCESS_KEY = 'nbrdevice.googleAccess.v1'
// The last commit before Vertex access: the page built there is "before"
const BEFORE = '9f0d745'
const NB3 = 'gemini-nano-banana-3'
const DLG = '[role=dialog]'
const PIC = `${DLG} [data-zoom-pane] img:not([aria-hidden])`
const GREEN = [0, 200, 80]

const shotsArg = process.argv.find((a) => a === '--shots' || a.startsWith('--shots='))
const SHOTS = shotsArg ? (shotsArg.includes('=') ? path.resolve(shotsArg.split('=')[1]) : path.join(__dirname, 'shots')) : null
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true })

let pass = 0, fail = 0
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : '')); ok ? pass++ : fail++ }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const short = (text, n = 200) => { const t = String(text).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t }

// The stand-in for Google's sign-in script. window.__gis says how it behaves:
//   mode 'grant'      a token arrives shortly after it is asked for
//        'click-only' … only if a click asked for it (as a popup blocker decides); else "blocked"
//        'blocked'    the popup could not be opened
//        'closed'     the popup was closed by the user
//        'denied'     the user refused access
//        'hang'       no answer at all
//   expiresIn         how long a token lasts, in seconds
// and it writes down every call (with whether a click was behind it), every
// token handed out and every token revoked.
const FAKE_GIS = `(() => {
  const g = (window.__gis = Object.assign({ mode: 'grant', expiresIn: 3600, delay: 40 }, window.__gis || {}, { calls: [], inits: [], granted: [], revoked: [], serial: 0 }))
  window.google = { accounts: { oauth2: {
    initTokenClient(config) {
      g.inits.push({ client_id: config.client_id, scope: config.scope })
      return {
        requestAccessToken(overrides) {
          const clicked = navigator.userActivation ? navigator.userActivation.isActive : null
          const mode = g.mode === 'click-only' ? (clicked ? 'grant' : 'blocked') : g.mode
          g.calls.push({ overrides, clicked, mode })
          setTimeout(() => {
            if (mode === 'grant') {
              const token = 'ya29.made-up-token-' + ++g.serial + '-' + Math.random().toString(36).slice(2, 10)
              g.granted.push(token)
              config.callback({ access_token: token, expires_in: g.expiresIn, token_type: 'Bearer', scope: config.scope })
            } else if (mode === 'blocked') config.error_callback({ type: 'popup_failed_to_open', message: 'Failed to open popup window' })
            else if (mode === 'closed') config.error_callback({ type: 'popup_closed', message: 'Popup window closed' })
            else if (mode === 'denied') config.callback({ error: 'access_denied', error_description: 'The user denied access' })
          }, g.delay)
        },
      }
    },
    revoke(token, done) { g.revoked.push(token); setTimeout(() => done && done({ successful: true }), 10) },
  } } }
})()`

// A second, empty page that draws the pictures: the plain answer, reference
// photos, and the answer to a painted edit (the base image with the masked
// area turned green)
async function makeHelper(browser) {
  const h = await browser.newPage()
  await h.evaluate((GREEN) => {
    const encode = async (canvas) => {
      const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer())
      let s = ''
      for (let at = 0; at < bytes.length; at += 0x8000) s += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
      return btoa(s)
    }
    const decode = async (data, mime = 'image/png') => createImageBitmap(await (await fetch(`data:${mime};base64,${data}`)).blob())
    window.tools = {
      async picture(size, from, to) {
        const c = new OffscreenCanvas(size, size), x = c.getContext('2d')
        const g = x.createLinearGradient(0, 0, size, size); g.addColorStop(0, from); g.addColorStop(1, to)
        x.fillStyle = g; x.fillRect(0, 0, size, size); x.fillStyle = '#222'; x.beginPath(); x.arc(size / 2, size / 2, size / 5, 0, 7); x.fill()
        return encode(c)
      },
      async painted({ base, baseMime, mask }) {
        const [bm, mm] = [await decode(base, baseMime), await decode(mask)]
        const c = new OffscreenCanvas(bm.width, bm.height), x = c.getContext('2d')
        x.drawImage(bm, 0, 0)
        const img = x.getImageData(0, 0, bm.width, bm.height), d = img.data
        const mc = new OffscreenCanvas(mm.width, mm.height), mx = mc.getContext('2d')
        mx.drawImage(mm, 0, 0)
        const m = mx.getImageData(0, 0, mm.width, mm.height).data
        let white = 0
        for (let i = 0; i < d.length; i += 4) if (m[i] > 127) { d[i] = GREEN[0]; d[i + 1] = GREEN[1]; d[i + 2] = GREEN[2]; d[i + 3] = 255; white++ }
        x.putImageData(img, 0, 0)
        return { data: await encode(c), size: [bm.width, bm.height], maskSize: [mm.width, mm.height], white }
      },
    }
  }, GREEN)
  return h
}

// A page with the app in it.
//   access     what is stored as the Google access of this browser (null: nothing, as before this change)
//   settings   run settings stored ahead
//   keys       localStorage entries for API keys
//   cloud      the made-up site also answers as the password-protected deployment does (cloud sync on)
//   local      open the page as a file instead (file://)
//   page       which built page (the one under test, or the one from before)
//   gis        how the stand-in sign-in behaves to begin with
//   noScript   Google's script can't be fetched at all
//   scriptDelay  … or takes this long to arrive (ms)
async function open(browser, helper, pictures, { access = {}, settings = {}, keys = {}, cloud = false, local = false, page = PAGE, gis = {}, noScript = false, scriptDelay = 0, query = '' } = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 950 } })
  await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => undefined)
  const p = await context.newPage()
  const errors = []
  p.on('pageerror', (e) => errors.push(e.message))
  // (a refused request the test asked for shows up as a console error too)
  p.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()))
  const net = { all: [], vertex: [], gemini: [], gisLoads: 0, pushes: [], script: [], held: [] }
  context.on('request', (r) => net.all.push({ url: r.url(), method: r.method(), headers: r.headers(), body: r.postData() || '' }))
  await p.addInitScript((gis) => {
    window.__gis = gis
    // How often the banner came up, and how many runs have ended (the Stop button going away)
    window.__banners = 0
    window.__ended = 0
    let banner = false, running = false
    new MutationObserver(() => {
      const b = Boolean(document.querySelector('[data-vertex-banner]'))
      if (b && !banner) window.__banners++
      banner = b
      const r = [...document.querySelectorAll('main button')].some((el) => el.textContent.trim() === 'Stop')
      if (!r && running) window.__ended++
      running = r
    }).observe(document, { childList: true, subtree: true, characterData: true })
  }, gis)

  const html = fs.readFileSync(page)
  await context.route(ORIGIN + '/**', (route) => {
    const request = route.request()
    const name = new URL(request.url()).pathname
    if (name === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html })
    if (cloud && name === '/api/snapshot') return route.fulfill({ contentType: 'application/json', headers: { 'X-NBR-Cloud': '1' }, body: JSON.stringify({ keys: {} }) })
    if (cloud && name === '/api/push') {
      const body = request.postDataJSON()
      net.pushes.push(body)
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, versions: Object.fromEntries(Object.keys(body.changes).map((k) => [k, net.pushes.length])) }) })
    }
    return route.fulfill({ status: 404, body: '' })
  })
  await context.route('https://accounts.google.com/**', async (route) => {
    net.gisLoads++
    // (Infinity: it never arrives)
    if (scriptDelay === Infinity) return
    if (scriptDelay) await sleep(scriptDelay)
    return noScript ? route.abort() : route.fulfill({ contentType: 'text/javascript', body: FAKE_GIS })
  })
  const answer = async (route, calls) => {
    const request = route.request()
    const cors = { 'access-control-allow-origin': request.headers().origin || '*', 'access-control-allow-headers': 'authorization, content-type, x-goog-api-key, x-goog-api-client', 'access-control-allow-methods': 'POST, OPTIONS' }
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
    const call = { url: request.url(), method: request.method(), headers: request.headers(), body: request.postDataJSON() }
    calls.push(call)
    const next = net.script.shift() || {}
    if (next.wait) await sleep(next.wait)
    if (next.hold) await new Promise((resolve) => net.held.push(resolve))
    // A streamed request (":streamGenerateContent?alt=sse") is answered as a stream: the parts one event each, text in two halves, the finish reason last
    const streamed = /:streamGenerateContent\?alt=sse$/.test(call.url)
    const events = (payload) => {
      const candidate = payload.candidates?.[0]
      const chunks = []
      if (payload.promptFeedback) chunks.push({ promptFeedback: payload.promptFeedback })
      for (const part of candidate?.content?.parts || []) {
        if (typeof part.text === 'string' && part.text.length > 3) {
          const half = Math.ceil(part.text.length / 2)
          chunks.push({ candidates: [{ content: { role: 'model', parts: [{ ...part, text: part.text.slice(0, half) }] } }] }, { candidates: [{ content: { role: 'model', parts: [{ ...part, text: part.text.slice(half) }] } }] })
        } else chunks.push({ candidates: [{ content: { role: 'model', parts: [part] } }] })
      }
      if (candidate) chunks.push({ candidates: [{ content: { role: 'model', parts: [] }, finishReason: candidate.finishReason, ...(candidate.finishMessage ? { finishMessage: candidate.finishMessage } : {}) }], usageMetadata: {} })
      return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join('')
    }
    const json = (payload, status = 200) => route.fulfill(status === 200 && streamed
      ? { status, headers: cors, contentType: 'text/event-stream', body: next.cut ? events(payload).slice(0, 300) : events(payload) }
      : { status, headers: cors, contentType: 'application/json', body: JSON.stringify(payload) }).catch(() => undefined)
    // (an answer given as it is to arrive: for what the shapes above don't cover)
    if (next.raw) return route.fulfill({ status: 200, headers: cors, contentType: streamed ? 'text/event-stream' : 'application/json', body: next.raw }).catch(() => undefined)
    if (next.status) return json({ error: { code: next.status, message: next.message || '', status: next.name || '', ...(next.details ? { details: next.details } : {}) } }, next.status)
    if (next.block) return json({ promptFeedback: { blockReason: next.block, ...(next.said ? { blockReasonMessage: next.said } : {}) } })
    if (next.finish) return json({ candidates: [{ content: { parts: [] }, finishReason: next.finish, ...(next.said ? { finishMessage: next.said } : {}), ...(next.ratings ? { safetyRatings: next.ratings } : {}) }] })
    if (next.text) return json({ candidates: [{ content: { parts: [{ text: next.text }] }, finishReason: 'STOP' }] })
    const parts = call.body?.contents?.[0]?.parts || []
    let picture = { mimeType: 'image/png', data: pictures.answer }
    if (parts.some((part) => part.imageMetadata)) {
      const made = await helper.evaluate((a) => window.tools.painted(a), { base: parts[0].inlineData.data, baseMime: parts[0].inlineData.mimeType, mask: parts[1].inlineData.data })
      call.painted = { size: made.size, maskSize: made.maskSize, white: made.white }
      picture = { mimeType: 'image/png', data: made.data }
    }
    // (the model's thinking, pictures included, comes as parts of its own)
    const thoughts = next.thoughts ? [{ text: 'Trying a composition…', thought: true }, { inlineData: { mimeType: 'image/png', data: pictures.other }, thought: true }] : []
    return json({ candidates: [{ content: { parts: [...thoughts, { inlineData: picture }] }, finishReason: 'STOP', ...(next.ratings ? { safetyRatings: next.ratings } : {}) }] })
  }
  await context.route(VERTEX + '/**', (route) => answer(route, net.vertex))
  await context.route(GEMINI + '/**', (route) => answer(route, net.gemini))

  const address = local ? 'file://' + page : ORIGIN + '/' + query
  await p.goto(address)
  await p.evaluate(({ settings, keys, access, ACCESS_KEY }) => {
    localStorage.clear()
    for (const [name, value] of Object.entries(keys)) localStorage.setItem(name, value)
    localStorage.setItem('nbr.settings.v1', JSON.stringify({ targetCount: 1, prompt: 'x', attemptsCap: 6, ...settings }))
    localStorage.setItem('nbr.capDefault50', '1')
    localStorage.setItem('nbr.promptModules.v1', JSON.stringify({ mode: 'simple', modules: [] }))
    if (access) localStorage.setItem(ACCESS_KEY, JSON.stringify({ mode: 'vertex', projectId: 'proj-42', clientId: '1234567890-abc.apps.googleusercontent.com', email: '', lanes: 1, ...access }))
  }, { settings, keys, access, ACCESS_KEY })
  await p.reload()
  await p.waitForSelector('aside')
  net.all.length = 0
  return { p, net, errors, context }
}

// Leaves the page first, so that what it sends on leaving is still answered here and not looked for on the network
async function close(p, context) {
  await p.goto('about:blank').catch(() => undefined)
  await context.close()
}
const gisState = (p) => p.evaluate(() => ({ ...window.__gis }))
const setGis = (p, patch) => p.evaluate((patch) => Object.assign(window.__gis, patch), patch)
const bearer = (call) => (call.headers.authorization || '').replace(/^Bearer /, '')
const generateButton = (p) => p.locator('main button', { hasText: /^Generate \d+ images?$/ })
const pictureCount = (p) => p.locator('main img[alt^="Generated"]').count()
const mainText = (p) => p.evaluate(() => document.querySelector('main').innerText)
// What the run bar says under the buttons (the status line, or the reason Generate is off)
const barText = (p) => p.evaluate(() => { const b = [...document.querySelectorAll('main button')].find((el) => /^(Generate|Stop)/.test(el.textContent.trim())); return b ? b.closest('.soft-shadow').innerText : '' })
// Clicks Generate and waits until the run has ended, however it ended
async function run(p) {
  const before = await p.evaluate(() => window.__ended)
  await generateButton(p).click()
  await p.waitForFunction((before) => window.__ended > before, before, { timeout: 60000 })
  return barText(p)
}
const banner = (p) => p.locator('[data-vertex-banner]')
const panelState = (p) => p.locator('aside [data-vertex-state]')
const stateOf = async (p) => ({ status: await panelState(p).getAttribute('data-vertex-state'), text: short(await panelState(p).innerText()) })
const signInButton = (p) => p.locator('aside button', { hasText: 'Sign in with Google' })
const chip = (p, label) => p.locator('aside button').filter({ hasText: new RegExp(`^${label}$`) }).first()
const modelMenu = (p) => p.locator(`aside select:has(option[value="${NB3}"])`).first()
const frame = (p) => p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
async function shot(p, name) {
  if (!SHOTS) return
  await panelState(p).scrollIntoViewIfNeeded().catch(() => undefined)
  await frame(p)
  await p.locator('aside').screenshot({ path: path.join(SHOTS, name) })
}
// The edit studio
const thread = (p) => p.evaluate((DLG) => {
  const turns = [...document.querySelectorAll(`${DLG} section:nth-of-type(2) .space-y-4 > .space-y-2`)]
  return { count: turns.length, text: turns.length ? turns[turns.length - 1].innerText : '' }
}, DLG)
async function finished(p, count, timeout = 60000) {
  await p.waitForFunction(({ DLG, count }) => {
    const turns = [...document.querySelectorAll(`${DLG} section:nth-of-type(2) .space-y-4 > .space-y-2`)]
    return turns.length >= count && !/Working on it|Finding the object/.test(turns[turns.length - 1].innerText)
  }, { DLG, count }, { timeout })
  return (await thread(p)).text
}
async function openStudio(p) {
  await p.locator('button:has-text("✏️ Edit")').first().click()
  await p.waitForSelector(`${DLG} svg`)
  await p.waitForFunction((sel) => { const i = document.querySelector(sel); return i && i.complete && i.getBoundingClientRect().width > 0 }, PIC)
  await frame(p)
}
const applyButton = (p) => p.locator(`${DLG} button:has-text("Apply edit")`)
// Types an instruction and presses Apply; `wait: false` returns right after the click
async function apply(p, instruction, { wait = true } = {}) {
  const before = (await thread(p)).count
  await p.locator(`${DLG} textarea`).last().fill(instruction)
  await applyButton(p).click()
  return wait ? finished(p, before + 1) : before + 1
}
// Paints a stroke over the picture in the studio, from one point to another (fractions of the picture)
async function paint(p, from, to) {
  await p.locator(`${DLG} [role=group][aria-label=Tool] button`, { hasText: 'Paint area' }).click()
  await frame(p)
  const r = await p.evaluate((sel) => { const b = document.querySelector(sel).getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height } }, PIC)
  await p.mouse.move(r.x + from[0] * r.w, r.y + from[1] * r.h)
  await p.mouse.down()
  await p.mouse.move(r.x + to[0] * r.w, r.y + to[1] * r.h, { steps: 8 })
  await p.mouse.up()
  await frame(p)
}
// Everything a page keeps: both storages, every IndexedDB store (pictures read as text too), and its address
const everythingKept = (p) => p.evaluate(async () => {
  const dump = (storage) => Object.keys(storage).map((k) => `${k}=${storage.getItem(k)}`).join('\n')
  const text = async (v, depth = 0) => {
    if (v instanceof Blob) return v.text()
    if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return new TextDecoder().decode(v)
    if (v && typeof v === 'object' && depth < 5) return (await Promise.all(Object.entries(v).map(async ([k, x]) => `${k}:${await text(x, depth + 1)}`))).join(' ')
    return String(v)
  }
  const stores = []
  for (const { name } of await indexedDB.databases()) {
    const db = await new Promise((resolve, reject) => { const r = indexedDB.open(name); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
    for (const store of db.objectStoreNames) {
      const os = db.transaction(store, 'readonly').objectStore(store)
      const [values, names] = await Promise.all([new Promise((resolve) => { const r = os.getAll(); r.onsuccess = () => resolve(r.result) }), new Promise((resolve) => { const r = os.getAllKeys(); r.onsuccess = () => resolve(r.result) })])
      stores.push(`${name}/${store}: ${JSON.stringify(names)} ${(await Promise.all(values.map((v) => text(v)))).join(' ')}`)
    }
    db.close()
  }
  return { local: dump(localStorage), session: dump(sessionStorage), indexed: stores.join('\n'), stores: stores.length, address: location.href, cookies: document.cookie }
})

const url = (model) => `${VERTEX}/v1/projects/${PROJECT}/locations/global/publishers/google/models/${model}:generateContent`
const config = (call) => call?.body?.generationConfig || {}
const image = (call) => config(call).imageConfig || {}

;(async () => {
  const browser = await chromium.launch()
  const helper = await makeHelper(browser)
  const pictures = {
    answer: await helper.evaluate(() => window.tools.picture(640, '#f4c542', '#3a6ea5')),
    other: await helper.evaluate(() => window.tools.picture(640, '#d33', '#311')),
    ref1: await helper.evaluate(() => window.tools.picture(96, '#0a0', '#040')),
    ref2: await helper.evaluate(() => window.tools.picture(96, '#00a', '#004')),
  }
  const refFiles = [1, 2].map((n) => ({ name: `ref${n}.png`, mimeType: 'image/png', buffer: Buffer.from(pictures[`ref${n}`], 'base64') }))

  // ---- 1. A generation request through Vertex AI, field by field ---------------------------
  {
    const { p, net, errors, context } = await open(browser, helper, pictures, {
      cloud: true,
      access: { email: 'me@example.com' },
      settings: { prompt: 'a lighthouse like in @2', systemInstruction: 'Be bold.', aspectRatio: '16:9', imageSize: '2K', thinkingLevel: 'medium', groundWebSearch: true },
    })
    check('with Vertex AI chosen, Google’s sign-in script is fetched for the settings panel — and nothing is asked of it yet', net.gisLoads >= 1 && (await p.evaluate(() => document.querySelectorAll('script[src*="accounts.google.com/gsi/client"]').length)) === 1 && (await gisState(p)).calls.length === 0, `${net.gisLoads} fetch(es)`)
    const before = await stateOf(p)
    check('the panel says “Not signed in”, with a “Sign in with Google” button', before.status === 'signed-out' && /Not signed in/.test(before.text) && (await signInButton(p).count()) === 1, before.text)
    await shot(p, '1-not-signed-in.png')
    await p.locator('main input[type=file]').first().setInputFiles(refFiles)
    await p.waitForFunction(() => document.querySelectorAll('main img[alt^="ref"]').length === 2)

    const bar = await run(p)
    const gis = await gisState(p)
    const call = net.vertex[0] || { headers: {} }
    check('a click on Generate signs in by itself: one token is asked for, quietly, for Google Cloud, with the account as a hint', gis.calls.length === 1 && gis.calls[0].overrides.prompt === '' && gis.calls[0].overrides.login_hint === 'me@example.com' && gis.calls[0].clicked === true && same(gis.inits, [{ client_id: CLIENT, scope: 'https://www.googleapis.com/auth/cloud-platform' }]), JSON.stringify({ calls: gis.calls, inits: gis.inits }))
    check('the picture arrives', /All 1 image are ready/.test(bar) && (await pictureCount(p)) === 1, short(bar))
    check('the request goes to the global Vertex AI endpoint of the project, for the model by its Google Cloud name', net.vertex.length === 1 && call.url === url(NB3) && call.method === 'POST', call.url)
    check('signed with the token of the sign-in and nothing else (no API key in a header or the address)', bearer(call) === gis.granted[0] && gis.granted.length === 1 && !('x-goog-api-key' in call.headers) && !/[?&]key=/.test(call.url) && /^application\/json/.test(call.headers['content-type']), `authorization: ${short(call.headers.authorization || '', 30)}`)
    const body = call.body || {}
    const parts = body.contents?.[0]?.parts || []
    check('the turn is the user’s, with each reference photo captioned and the prompt naming the one it points at', body.contents?.length === 1 && body.contents[0].role === 'user' && parts.length === 5 && parts[0].text === 'Reference image 1:' && parts[1].inlineData?.data === pictures.ref1 && parts[1].inlineData?.mimeType === 'image/png' && parts[2].text === 'Reference image 2:' && parts[3].inlineData?.data === pictures.ref2 && parts[4].text === 'a lighthouse like in reference image 2', JSON.stringify(parts.map((part) => part.text || `[${part.inlineData?.mimeType}]`)))
    check('the system instruction rides beside it', same(body.systemInstruction, { parts: [{ text: 'Be bold.' }] }), JSON.stringify(body.systemInstruction))
    check('web grounding is the googleSearch tool', same(body.tools, [{ googleSearch: {} }]), JSON.stringify(body.tools))
    check('a picture is asked for, at the thinking level picked', same(config(call).responseModalities, ['TEXT', 'IMAGE']) && same(config(call).thinkingConfig, { thinkingLevel: 'MEDIUM' }), JSON.stringify(config(call).thinkingConfig))
    check('imageConfig: the size, the aspect ratio, a PNG answer, people of any age and prominent people allowed (the defaults)', same(image(call), { personGeneration: 'ALLOW_ALL', prominentPeople: 'ALLOW_PROMINENT_PEOPLE', imageOutputOptions: { mimeType: 'image/png' }, aspectRatio: '16:9', imageSize: '2K' }), JSON.stringify(image(call)))
    check('nothing else is in the request but the content filters (no temperature, seed, responseMimeType… which Nano Banana 3 rejects)', same(Object.keys(body).sort(), ['contents', 'generationConfig', 'safetySettings', 'systemInstruction', 'tools']) && same(Object.keys(config(call)).sort(), ['imageConfig', 'responseModalities', 'thinkingConfig']), `${Object.keys(body)} / ${Object.keys(config(call))}`)
    check('nothing goes to the Gemini API', net.gemini.length === 0)
    const signedIn = await stateOf(p)
    check('the panel says until when the sign-in lasts, with a “Sign out” button', signedIn.status === 'signed-in' && /Signed in until \d{1,2}[:.]\d{2}/.test(signedIn.text) && /Sign out/.test(signedIn.text), signedIn.text)
    await shot(p, '3-signed-in.png')

    // The people settings, in each state
    const people = {}
    for (const [label, expected] of [['Adults only', 'ALLOW_ADULT'], ['Let the model decide', undefined], ['Adults and children', 'ALLOW_ALL']]) {
      await chip(p, label).click()
      await run(p)
      const last = net.vertex[net.vertex.length - 1]
      people[label] = image(last).personGeneration === expected && ('personGeneration' in image(last)) === (expected !== undefined) && image(last).prominentPeople === 'ALLOW_PROMINENT_PEOPLE'
    }
    check('“People”: adults only → ALLOW_ADULT; let the model decide → the field is not sent; adults and children → ALLOW_ALL', Object.values(people).every(Boolean), JSON.stringify(people))
    await chip(p, 'Blocked').click()
    await run(p)
    const blocked = image(net.vertex[net.vertex.length - 1])
    await chip(p, 'Allowed').click()
    await run(p)
    const allowed = image(net.vertex[net.vertex.length - 1])
    check('“Prominent people”: blocked → BLOCK_PROMINENT_PEOPLE; allowed → ALLOW_PROMINENT_PEOPLE', blocked.prominentPeople === 'BLOCK_PROMINENT_PEOPLE' && blocked.personGeneration === 'ALLOW_ALL' && allowed.prominentPeople === 'ALLOW_PROMINENT_PEOPLE', `${blocked.prominentPeople}, ${allowed.prominentPeople}`)
    check('every one of these requests asked for a PNG, with the one sign-in', net.vertex.every((c) => image(c).imageOutputOptions?.mimeType === 'image/png' && bearer(c) === gis.granted[0]) && (await gisState(p)).calls.length === 1, `${net.vertex.length} requests`)

    // Grounding: image search, alone and with web search
    await chip(p, 'Image search off').click()
    await run(p)
    const both = net.vertex[net.vertex.length - 1].body.tools
    await chip(p, 'Web search on').click()
    await run(p)
    const imageOnly = net.vertex[net.vertex.length - 1].body.tools
    await chip(p, 'Image search on').click()
    await run(p)
    const none = net.vertex[net.vertex.length - 1].body
    check('image search is a search type of the same tool, with web search named beside it when both are on; neither → no tools', same(both, [{ googleSearch: { searchTypes: { imageSearch: {}, webSearch: {} } } }]) && same(imageOnly, [{ googleSearch: { searchTypes: { imageSearch: {} } } }]) && !('tools' in none), JSON.stringify({ both, imageOnly }))

    // The other two models, by their Google Cloud names
    await modelMenu(p).selectOption('gemini-nano-banana-2.1')
    await chip(p, 'Web search off').click()
    await run(p)
    const second = net.vertex[net.vertex.length - 1]
    check('Nano Banana 2.1 goes by gemini-nano-banana-2.1, thinking “high”, with its grounding and the people settings', second.url === url('gemini-nano-banana-2.1') && same(config(second).thinkingConfig, { thinkingLevel: 'HIGH' }) && same(second.body.tools, [{ googleSearch: {} }]) && image(second).personGeneration === 'ALLOW_ALL' && image(second).imageOutputOptions?.mimeType === 'image/png', second.url)
    await modelMenu(p).selectOption('gemini-3-pro-image-preview')
    net.script.push({ thoughts: true })
    const picturesBefore = await pictureCount(p)
    await run(p)
    const pro = net.vertex[net.vertex.length - 1]
    check('Nano Banana Pro goes by gemini-3-pro-image (no “-preview” on Google Cloud), with no thinking level and no tools, as with a key', pro.url === url('gemini-3-pro-image') && !('thinkingConfig' in config(pro)) && !('tools' in pro.body) && image(pro).prominentPeople === 'ALLOW_PROMINENT_PEOPLE' && image(pro).imageOutputOptions?.mimeType === 'image/png' && image(pro).imageSize === '2K', `${pro.url} ${JSON.stringify(config(pro))}`)
    check('pictures the model sends as part of its thinking are not taken for results', (await pictureCount(p)) === picturesBefore + 1, `${(await pictureCount(p)) - picturesBefore} picture(s) from an answer with a thought picture and a result`)
    await modelMenu(p).selectOption(NB3)

    // An edit from the studio
    await chip(p, 'Adults only').click()
    await openStudio(p)
    const note = await p.locator(`${DLG} [data-vertex-note]`).first()
    check('the edit studio says that edits go through Vertex AI and which people settings apply', /Vertex AI/.test(await note.innerText()) && /adults only/.test(await note.innerText()) && /painted edits included/.test(await note.getAttribute('title')), short(await note.innerText()))
    const sentBefore = net.vertex.length
    const edited = await apply(p, 'make it warmer')
    const edit = net.vertex[net.vertex.length - 1]
    const editParts = edit.body.contents[0].parts
    check('an edit from the studio goes the same way: the picture attached, the user’s turn, a PNG answer, the people settings', /Done on the first try/.test(edited) && net.vertex.length === sentBefore + 1 && edit.url === url(NB3) && edit.body.contents[0].role === 'user' && editParts.some((part) => part.inlineData?.data) && /make it warmer/.test(editParts[editParts.length - 1].text) && image(edit).personGeneration === 'ALLOW_ADULT' && image(edit).prominentPeople === 'ALLOW_PROMINENT_PEOPLE' && image(edit).imageOutputOptions?.mimeType === 'image/png' && bearer(edit) === gis.granted[0], short(edited))

    // A painted edit (at the thinking level picked in the studio, which has its own)
    await p.locator(`${DLG} section:nth-of-type(1) button:has(img[alt="Original"])`).first().click()
    await frame(p)
    await p.locator('select#studio-thinking').selectOption('medium')
    await paint(p, [0.3, 0.4], [0.6, 0.5])
    const paintedText = await apply(p, 'turn it into green glass')
    const painted = net.vertex[net.vertex.length - 1]
    const pp = painted.body.contents[0].parts
    check('a painted edit goes to the same v1 endpoint, as the user’s turn: the base image, the mask, the instruction', painted.url === url(NB3) && painted.body.contents.length === 1 && painted.body.contents[0].role === 'user' && pp.length === 3 && same(pp[0].imageMetadata, { referenceType: 'BASE_IMAGE' }) && same(pp[1].imageMetadata, { referenceType: 'MASK' }) && pp[1].inlineData.mimeType === 'image/png' && /^Edit only inside the masked area of the image: turn it into green glass/.test(pp[2].text) && same(painted.painted.size, [640, 640]) && same(painted.painted.maskSize, [640, 640]) && painted.painted.white > 1000, JSON.stringify(painted.painted))
    check('… with no answer size, a PNG answer by Google Cloud’s name for it, the thinking level and the people settings — and no system instruction, which mask editing does not take', same(image(painted), { personGeneration: 'ALLOW_ADULT', prominentPeople: 'ALLOW_PROMINENT_PEOPLE', imageOutputOptions: { mimeType: 'image/png' } }) && same(config(painted).thinkingConfig, { thinkingLevel: 'MEDIUM' }) && !('responseFormat' in config(painted)) && same(Object.keys(painted.body).sort(), ['contents', 'generationConfig', 'safetySettings']) && bearer(painted) === gis.granted[0], JSON.stringify(config(painted)))
    check('… and the answer is pasted into the painted area as with a key', /Done on the first try/.test(paintedText) && /Only the painted area was taken/.test(paintedText), short(paintedText))
    // A painted edit that Google turns away as not signed in: renewed and sent again, like any request
    await paint(p, [0.3, 0.7], [0.5, 0.75])
    net.script.push({ status: 401, name: 'UNAUTHENTICATED', message: 'Request had invalid authentication credentials.' })
    const paintedAgain = await apply(p, 'and this spot too')
    const lastTwo = net.vertex.slice(-2)
    check('a painted edit turned away as not signed in (401) gets a new sign-in and is sent again, still on its first try', /Done on the first try/.test(paintedAgain) && lastTwo.length === 2 && same(lastTwo[0].body, lastTwo[1].body) && bearer(lastTwo[0]) === gis.granted[0] && bearer(lastTwo[1]) !== bearer(lastTwo[0]) && bearer(lastTwo[1]) === (await gisState(p)).granted[1], short(paintedAgain))
    await p.keyboard.press('Escape')
    await p.waitForSelector(DLG, { state: 'detached' })

    // The sign-in is nowhere but in the page's memory and in what goes to Vertex AI
    await sleep(2500) // (settings are stored after half a second, and pushed to the cloud a good second later)
    const tokens = (await gisState(p)).granted
    const kept = await everythingKept(p)
    const holds = (text) => tokens.some((t) => text.includes(t)) || /ya29\./.test(text)
    check('the token is in neither storage, in no IndexedDB store, not in the address, not in a cookie', tokens.length === 2 && !holds(kept.local) && !holds(kept.session) && !holds(kept.indexed) && !holds(kept.address) && !holds(kept.cookies) && kept.stores > 0, `${tokens.length} tokens looked for in ${kept.local.length + kept.session.length + kept.indexed.length} characters kept (${kept.stores} IndexedDB stores)`)
    const elsewhere = net.all.filter((r) => !r.url.startsWith(VERTEX + '/'))
    const leaked = elsewhere.filter((r) => holds(r.url) || holds(JSON.stringify(r.headers)) || holds(r.body))
    const toVertex = net.all.filter((r) => r.url.startsWith(VERTEX + '/') && r.method === 'POST')
    check('no request other than those to aiplatform.googleapis.com carries the token', leaked.length === 0 && elsewhere.length > 0 && toVertex.length === net.vertex.length && toVertex.every((r) => holds(r.headers.authorization || '')), `${elsewhere.length} other requests (${[...new Set(elsewhere.map((r) => new URL(r.url).host || 'data/blob'))].join(', ')}), ${toVertex.length} to Vertex AI`)
    const pushed = JSON.stringify(net.pushes)
    const names = [...new Set(net.pushes.flatMap((push) => Object.keys(push.changes)))]
    check('what is pushed to the cloud sync has neither the token nor the project, the client ID, the account or the choice of access', net.pushes.length > 0 && !holds(pushed) && !pushed.includes(PROJECT) && !pushed.includes(CLIENT) && !pushed.includes('me@example.com') && !/nbrdevice|googleAccess/.test(pushed) && !names.some((name) => /device|access|api.?key/i.test(name)), `${net.pushes.length} pushes of ${names.join(', ')}`)
    const syncedSettings = JSON.parse(net.pushes.map((push) => push.changes['nbr.settings.v1']?.value).filter(Boolean).pop() || '{}')
    check('the people settings are run settings like the others: stored and synced', syncedSettings.vertexPeople === 'adult' && syncedSettings.vertexProminent === 'allow' && !('projectId' in syncedSettings) && !('clientId' in syncedSettings), JSON.stringify({ vertexPeople: syncedSettings.vertexPeople, vertexProminent: syncedSettings.vertexProminent }))
    const access = JSON.parse(await p.evaluate((k) => localStorage.getItem(k), ACCESS_KEY))
    check('the access itself is kept in this browser, under a name the cloud sync does not touch', access.mode === 'vertex' && access.projectId === PROJECT && access.clientId === CLIENT && !ACCESS_KEY.startsWith('nbr.'), ACCESS_KEY)

    // Sign out
    const tokenNow = tokens[tokens.length - 1]
    await panelState(p).locator('button', { hasText: 'Sign out' }).click()
    await p.waitForFunction(() => window.__gis.revoked.length > 0)
    const out = await stateOf(p)
    check('“Sign out” takes the access back at Google (the token is revoked) and the panel is back to “Not signed in”', same((await gisState(p)).revoked, [tokenNow]) && out.status === 'signed-out' && /Not signed in/.test(out.text), out.text)
    await run(p)
    const after = await gisState(p)
    check('the next run signs in afresh and uses the new token, never the revoked one', after.granted.length === 3 && bearer(net.vertex[net.vertex.length - 1]) === after.granted[2], `${after.calls.length} sign-ins in all`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }

  // ---- 2. The sign-in states of the settings panel, and the setup guide ------------------
  {
    const { p, net, errors, context } = await open(browser, helper, pictures)
    const guide = p.locator('aside [data-vertex-guide]')
    check('the setup guide is there, closed to begin with', (await guide.count()) === 1 && (await guide.evaluate((el) => el.open)) === false)
    await guide.locator('summary').click()
    const guideText = await guide.innerText()
    check('opened, it says in plain words what to do once: the API, the role, the OAuth client with this page’s address, the test user', /Vertex AI API/.test(guideText) && /Vertex AI User/.test(guideText) && /OAuth client ID/.test(guideText) && /Web application/.test(guideText) && /Authorised JavaScript origin/.test(guideText) && /test user/.test(guideText) && /only works on the hosted site/.test(guideText), short(guideText, 120))
    await guide.locator('button', { hasText: 'Copy' }).click()
    const copied = await p.evaluate(() => navigator.clipboard.readText()).catch(() => null)
    check('it shows this page’s address, with a button that copies it', (await guide.locator('[data-vertex-origin]').innerText()) === ORIGIN && (copied === ORIGIN || copied === null), `shown ${await guide.locator('[data-vertex-origin]').innerText()}, copied ${copied}`)
    if (SHOTS) { await guide.scrollIntoViewIfNeeded(); await frame(p); await p.locator('aside').screenshot({ path: path.join(SHOTS, '7-setup-guide.png') }) }
    await guide.locator('summary').click()

    await setGis(p, { mode: 'hang' })
    await signInButton(p).click()
    await p.waitForSelector('aside [data-vertex-state="signing-in"]')
    check('while Google’s window is open the panel says so', /Signing in/.test((await stateOf(p)).text), (await stateOf(p)).text)
    await shot(p, '2-signing-in.png')

    await setGis(p, { mode: 'closed' })
    await signInButton(p).click()
    await p.waitForSelector('aside [data-vertex-state="needed"]')
    const closed = await stateOf(p)
    check('a sign-in window that was closed: “Sign-in needed”, why (and where to look if the window showed an error), and the button', /Sign-in needed/.test(closed.text) && /closed before it finished/.test(closed.text) && /setup guide/.test(closed.text) && /Sign in with Google/.test(closed.text), closed.text)

    await setGis(p, { mode: 'denied' })
    await signInButton(p).click()
    await p.waitForSelector('aside [data-vertex-state="error"]')
    const denied = await stateOf(p)
    check('access refused in Google’s window: the error in plain words, and the button', /Sign-in failed/.test(denied.text) && /Access was not granted/.test(denied.text) && /Sign in with Google/.test(denied.text), denied.text)
    await shot(p, '5-sign-in-failed.png')

    await setGis(p, { mode: 'grant', expiresIn: 2 })
    await signInButton(p).click()
    await p.waitForSelector('aside [data-vertex-state="signed-in"]')
    await p.waitForSelector('aside [data-vertex-state="needed"]', { timeout: 10000 })
    const ranOut = await stateOf(p)
    check('when the hour is up the panel says “Sign-in needed again”, with the button — and no banner, since nothing is waiting', /Sign-in needed again/.test(ranOut.text) && /run out/.test(ranOut.text) && /Sign in with Google/.test(ranOut.text) && (await banner(p).count()) === 0, ranOut.text)
    await shot(p, '4-sign-in-needed-again.png')
    check('none of this sent anything to Vertex AI', net.vertex.length === 0)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // Google's script can't be fetched (offline, or a content blocker)
    const { p, context } = await open(browser, helper, pictures, { noScript: true })
    await signInButton(p).click()
    await p.waitForSelector('aside [data-vertex-state="error"]')
    const text = (await stateOf(p)).text
    check('Google’s script can’t be fetched: said as that', /could not be loaded/.test(text), text)
    await close(p, context)
  }

  // ---- 3. A run that outlives its sign-in -------------------------------------------------------
  {
    // Tokens that are handed out for one second only (they are not used in their last minute): every request after a pause needs a new one
    const { p, net, errors, context } = await open(browser, helper, pictures, { gis: { expiresIn: 61 }, settings: { targetCount: 2 } })
    net.script.push({ wait: 1400, finish: 'IMAGE_SAFETY' }, { wait: 1400 }, { wait: 200 })
    const before = await p.evaluate(() => window.__ended)
    await p.locator('main button', { hasText: 'Generate 2 images' }).click()
    await p.waitForFunction((before) => window.__ended > before, before, { timeout: 60000 })
    const gis = await gisState(p)
    const used = net.vertex.map(bearer)
    check('a token that runs out in the middle of a run is renewed without a click, and the run goes on: three requests, three sign-ins', net.vertex.length === 3 && gis.calls.length === 3 && same(used, gis.granted) && new Set(used).size === 3 && /All 2 images are ready/.test(await barText(p)), `${net.vertex.length} requests with ${new Set(used).size} different tokens · ${short(await barText(p), 80)}`)
    check('the renewals were asked for quietly and no banner came up', gis.calls.every((c) => c.overrides.prompt === '') && (await p.evaluate(() => window.__banners)) === 0, JSON.stringify(gis.calls.map((c) => c.clicked)))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // Tokens in their last minutes (under five left, over one): still used, while a new one is asked for on the side
    const { p, net, errors, context } = await open(browser, helper, pictures, { gis: { expiresIn: 299 }, settings: { targetCount: 2 } })
    net.script.push({ wait: 700, finish: 'IMAGE_SAFETY' }, { wait: 700 }, { wait: 200 })
    const before = await p.evaluate(() => window.__ended)
    await p.locator('main button', { hasText: 'Generate 2 images' }).click()
    await p.waitForFunction((before) => window.__ended > before, before, { timeout: 60000 })
    await sleep(300)
    const gis = await gisState(p)
    const used = net.vertex.map(bearer)
    check('a token in its last minutes is still used while a new one is asked for on the side: no request waits for the renewal', net.vertex.length === 3 && same(used, [gis.granted[0], gis.granted[0], gis.granted[1]]) && gis.calls.length === 3 && (await p.evaluate(() => window.__banners)) === 0 && /All 2 images are ready/.test(await barText(p)), `tokens used: ${used.map((t) => gis.granted.indexOf(t) + 1).join(', ')} · ${gis.calls.length} sign-ins`)

    // … and when that renewal takes a click, the run goes on with the token it has; the panel asks
    await setGis(p, { mode: 'blocked' })
    await sleep(400)
    const sent = net.vertex.length
    const bar = await run(p)
    const after = await gisState(p)
    const state = await stateOf(p)
    check('… and if the renewal on the side takes a click, the run still goes on with the token it has — the panel says a sign-in is needed, no banner', net.vertex.length === sent + 2 && net.vertex.slice(sent).every((c) => bearer(c) === after.granted[after.granted.length - 1]) && after.calls.length === gis.calls.length + 1 && /All 2 images are ready/.test(bar) && (await p.evaluate(() => window.__banners)) === 0 && state.status === 'needed' && /Requests go on with the current sign-in until \d{1,2}[:.]\d{2}/.test(await panelState(p).innerText()), `${state.text.slice(0, 60)} · ${short(bar, 60)}`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // Three requests at a time, nobody signed in: one sign-in for all of them
    const { p, net, errors, context } = await open(browser, helper, pictures, { access: { lanes: 3 }, gis: { delay: 300 }, settings: { targetCount: 3 } })
    net.script.push({ hold: true }, { hold: true }, { hold: true })
    await p.locator('main button', { hasText: 'Generate 3 images' }).click()
    await p.waitForFunction(() => document.querySelectorAll('main img').length >= 0 && /Request 3:/.test(document.querySelector('main').innerText), null, { timeout: 15000 })
    for (let i = 0; i < 100 && net.held.length < 3; i++) await sleep(50)
    const during = await mainText(p)
    const gis = await gisState(p)
    check('three requests at a time share one sign-in', net.vertex.length === 3 && gis.calls.length === 1 && net.vertex.every((c) => bearer(c) === gis.granted[0]), `${net.vertex.length} requests, ${gis.calls.length} sign-in(s)`)
    check('… and are listed as requests, not as keys', /Request 1: (working|waiting for the answer|the answer is arriving)/.test(during) && /Request 3: (working|waiting for the answer|the answer is arriving)/.test(during) && !/Key 1/.test(during), short(during.match(/Request 1[^\n]*/)?.[0] || during, 80))
    net.held.splice(0).forEach((release) => release())
    await p.waitForFunction(() => /All 3 images are ready/.test(document.querySelector('main').innerText), null, { timeout: 30000 })
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }

  // ---- 4. A sign-in that takes a click: the run waits, the banner asks -------------------
  {
    const { p, net, errors, context } = await open(browser, helper, pictures, { gis: { mode: 'blocked' } })
    // Nobody signed in and the browser will not open the window: Generate waits
    await generateButton(p).click()
    await banner(p).waitFor()
    await sleep(1200)
    const waitingText = await banner(p).innerText()
    check('a sign-in window the browser would not open: the run does not fail — it waits, and a banner with a button says why', net.vertex.length === 0 && /Sign in with Google to carry on/.test(waitingText) && /paused/.test(waitingText) && /did not open/.test(waitingText) && (await banner(p).locator('button', { hasText: 'Sign in with Google' }).count()) === 1 && (await p.locator('main button', { hasText: /^Stop$/ }).count()) === 1, short(waitingText, 160))
    const needed = await stateOf(p)
    check('… and the settings panel says “Sign-in needed” (not “again”: nobody was signed in yet)', needed.status === 'needed' && /Sign-in needed/.test(needed.text) && !/needed again/.test(needed.text), needed.text)
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, '6-banner-main-page.png') })
    await shot(p, '6b-panel-while-waiting.png')
    const endedBefore = await p.evaluate(() => window.__ended)
    await p.locator('main button', { hasText: /^Stop$/ }).click()
    await p.waitForFunction((before) => window.__ended > before, endedBefore)
    check('Stop ends the wait: the run is stopped, the banner goes, and nothing was sent', /Stopped/.test(await barText(p)) && (await banner(p).count()) === 0 && net.vertex.length === 0, short(await barText(p), 80))

    // The same wait, ended by the click: the run carries on
    await generateButton(p).click()
    await banner(p).waitFor()
    await setGis(p, { mode: 'click-only' })
    const ended = await p.evaluate(() => window.__ended)
    await banner(p).locator('button').click()
    await p.waitForFunction((before) => window.__ended > before, ended, { timeout: 30000 })
    const gis = await gisState(p)
    check('a click on the banner’s button signs in, and the run carries on by itself to its picture', /All 1 image are ready/.test(await barText(p)) && /1 try/.test(await barText(p)) && net.vertex.length === 1 && bearer(net.vertex[0]) === gis.granted[0] && gis.calls[gis.calls.length - 1].clicked === true && (await banner(p).count()) === 0, short(await barText(p), 80))

    // In the middle of a run, as a browser decides it: the first sign-in came
    // from a click, the token then runs out, and by the time the next request
    // needs one no click is recent enough for a popup (a browser allows one
    // for about five seconds after a click)
    await panelState(p).locator('button', { hasText: 'Sign out' }).click()
    await p.waitForSelector('aside [data-vertex-state="signed-out"]')
    await setGis(p, { mode: 'click-only', expiresIn: 61 })
    const sentBefore = net.vertex.length
    const signInsBefore = (await gisState(p)).calls.length
    net.script.push({ wait: 6500, block: 'PROHIBITED_CONTENT' })
    const endedMid = await p.evaluate(() => window.__ended)
    await generateButton(p).click()
    // (hands off the page meanwhile: a test's look at a page counts as a click to the browser)
    await sleep(8000)
    await banner(p).waitFor({ timeout: 30000 })
    const mid = await gisState(p)
    const midCalls = mid.calls.slice(signInsBefore)
    check('mid-run, with no click behind it, the renewal is held back by the browser: the run waits after its first request, banner up', net.vertex.length === sentBefore + 1 && midCalls.length === 2 && midCalls[0].clicked === true && midCalls[1].clicked === false && midCalls[1].mode === 'blocked', JSON.stringify(midCalls.map((c) => ({ clicked: c.clicked, mode: c.mode }))))
    await banner(p).locator('button').click()
    await p.waitForFunction((before) => window.__ended > before, endedMid, { timeout: 30000 })
    const done = await gisState(p)
    const lastTwo = net.vertex.slice(-2)
    check('… and one click later it goes on where it was: the second request with the new token, the picture in', net.vertex.length === sentBefore + 2 && bearer(lastTwo[0]) !== bearer(lastTwo[1]) && bearer(lastTwo[1]) === done.granted[done.granted.length - 1] && /All 1 image are ready/.test(await barText(p)) && /2 tries/.test(await barText(p)), short(await barText(p), 80))

    // In the edit studio the banner is on top, and its button works
    await panelState(p).locator('button', { hasText: 'Sign out' }).click()
    await p.waitForSelector('aside [data-vertex-state="signed-out"]')
    await setGis(p, { mode: 'blocked', expiresIn: 3600 })
    await openStudio(p)
    const turns = await apply(p, 'make it warmer', { wait: false })
    await banner(p).waitFor()
    const onTop = await p.evaluate(() => {
      const b = document.querySelector('[data-vertex-banner] button').getBoundingClientRect()
      const at = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)
      return Boolean(at && at.closest('[data-vertex-banner]')) && Boolean(document.querySelector('[role=dialog]'))
    })
    check('with the edit studio open the banner sits on top of it', onTop && /Working on it|Sign in/.test((await thread(p)).text + (await banner(p).innerText())))
    if (SHOTS) await p.screenshot({ path: path.join(SHOTS, '6c-banner-edit-studio.png') })
    const editsBefore = net.vertex.length
    await p.locator(`${DLG} button`, { hasText: /^Stop$/ }).first().click()
    const stopped = await finished(p, turns)
    check('Stop in the studio ends an edit that is waiting for the sign-in', /Stopped/.test(stopped) && net.vertex.length === editsBefore && (await banner(p).count()) === 0, short(stopped, 80))
    const again = await apply(p, 'make it warmer still', { wait: false })
    await banner(p).waitFor()
    await setGis(p, { mode: 'grant' })
    await banner(p).locator('button').click()
    const edited = await finished(p, again)
    check('… and a click on the banner lets a waiting edit go on to its result', /Done on the first try/.test(edited) && net.vertex.length === editsBefore + 1, short(edited, 80))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }

  // ---- 4b. A window left open; Stop during a quiet sign-in; the sign-in follows the settings ----
  {
    const { p, net, errors, context } = await open(browser, helper, pictures, { gis: { mode: 'hang' } })
    // "Sign in" clicked in the panel, Google's window left unanswered — then Generate
    await signInButton(p).click()
    await sleep(300)
    await generateButton(p).click()
    await banner(p).waitFor({ timeout: 8000 })
    const text = await banner(p).innerText()
    check('a run started while Google’s window is still open does not wait out of sight: the banner says it is waiting for that window', net.vertex.length === 0 && /Waiting for Google’s sign-in window/.test(text) && (await banner(p).locator('button', { hasText: 'Open it again' }).count()) === 1 && (await gisState(p)).calls.length === 1, short(text, 120))
    await setGis(p, { mode: 'grant' })
    const ended = await p.evaluate(() => window.__ended)
    await banner(p).locator('button').click()
    await p.waitForFunction((before) => window.__ended > before, ended, { timeout: 30000 })
    check('… and “Open it again” gets it going', /All 1 image are ready/.test(await barText(p)) && net.vertex.length === 1 && (await banner(p).count()) === 0, short(await barText(p), 80))

    // Stop while a sign-in nobody clicked for hangs: the next Generate starts its own, at once
    await panelState(p).locator('button', { hasText: 'Sign out of Google' }).click()
    await p.waitForSelector('aside [data-vertex-state="signed-out"]')
    await setGis(p, { mode: 'hang' })
    await generateButton(p).click()
    await sleep(600)
    const callsHung = (await gisState(p)).calls.length
    const endedBefore = await p.evaluate(() => window.__ended)
    await p.locator('main button', { hasText: /^Stop$/ }).click()
    await p.waitForFunction((before) => window.__ended > before, endedBefore)
    const idle = await stateOf(p)
    await setGis(p, { mode: 'click-only' })
    const sent = net.vertex.length
    const bar = await run(p)
    const gis = await gisState(p)
    check('Stop during a sign-in that never answered gives that sign-in up: the panel is back to “Not signed in”, and the next Generate signs in from its own click, at once', idle.status === 'signed-out' && gis.calls.length === callsHung + 1 && gis.calls[gis.calls.length - 1].clicked === true && net.vertex.length === sent + 1 && /All 1 image are ready/.test(bar), `${idle.text.slice(0, 40)} · ${gis.calls.length - callsHung} new sign-in(s) · ${short(bar, 60)}`)

    // The sign-in belongs to the client ID and to Vertex AI being chosen
    const tokenNow = gis.granted[gis.granted.length - 1]
    await p.locator('aside input[aria-label="OAuth client ID"]').fill('999-other.apps.googleusercontent.com')
    await p.waitForSelector('aside [data-vertex-state="signed-out"]')
    check('changing the OAuth client ID gives the sign-in back (revoked at Google, forgotten here)', (await gisState(p)).revoked.includes(tokenNow) && (await stateOf(p)).status === 'signed-out', (await stateOf(p)).text.slice(0, 40))
    await setGis(p, { mode: 'grant' })
    await run(p)
    const second = (await gisState(p)).granted.slice(-1)[0]
    check('… and the next run signs in with the new client', (await gisState(p)).inits.slice(-1)[0].client_id === '999-other.apps.googleusercontent.com' && bearer(net.vertex[net.vertex.length - 1]) === second, (await gisState(p)).inits.slice(-1)[0].client_id)
    await chip(p, 'Gemini API key').click()
    for (let i = 0; i < 40 && !(await gisState(p)).revoked.includes(second); i++) await sleep(50)
    await chip(p, 'Vertex AI \\(Google Cloud\\)').click()
    await p.waitForSelector('aside [data-vertex-state]')
    check('switching to “Gemini API key” gives it back too: on switching back the panel says “Not signed in”', (await gisState(p)).revoked.includes(second) && (await stateOf(p)).status === 'signed-out', (await stateOf(p)).text.slice(0, 40))

    // Another tab of the same browser changes the settings: this one follows
    const other = await context.newPage()
    await other.goto(ORIGIN + '/')
    await other.waitForSelector('aside')
    await other.locator('aside input[aria-label="Google Cloud project ID"]').fill('project-from-the-other-tab')
    await p.waitForFunction(() => document.querySelector('aside input[aria-label="Google Cloud project ID"]').value === 'project-from-the-other-tab', null, { timeout: 5000 }).catch(() => undefined)
    const shown = await p.locator('aside input[aria-label="Google Cloud project ID"]').inputValue()
    await other.close()
    const sentNow = net.vertex.length
    await run(p)
    check('a project ID typed in another tab shows here too, and the next run goes to it', shown === 'project-from-the-other-tab' && net.vertex[sentNow]?.url.includes('/projects/project-from-the-other-tab/'), `${shown} · ${net.vertex[sentNow]?.url.split('/locations/')[0].split('/projects/')[1]}`)

    // What is typed in the two boxes
    await p.locator('aside input[aria-label="Google Cloud project ID"]').fill('My Project')
    await p.locator('aside input[aria-label="OAuth client ID"]').fill('GOCSPX-abcdefghijklmnop')
    const whileTyping = await p.locator('aside [data-vertex-hint="client"]').count()
    await p.keyboard.press('Tab')
    const hints = await p.locator('aside [data-vertex-hint]').allInnerTexts()
    await p.locator('aside input[aria-label="Google Cloud project ID"]').fill('example.com:my-project')
    await p.keyboard.press('Tab')
    const legacy = await p.locator('aside [data-vertex-hint="project"]').count()
    await p.locator('aside input[aria-label="Google Cloud project ID"]').fill(PROJECT)
    await p.locator('aside input[aria-label="OAuth client ID"]').fill(CLIENT)
    await p.keyboard.press('Tab')
    check('a project name typed for the ID, or a client secret for the client ID, gets a line saying so once the box is left (not while typing) — gone again once they look right; an older ID with a domain in front is not flagged', whileTyping === 0 && legacy === 0 && hints.length === 2 && /does not look like a project ID/.test(hints[0]) && /ends in \.apps\.googleusercontent\.com/.test(hints[1]) && /looks like the client secret/.test(hints[1]) && (await p.locator('aside [data-vertex-hint]').count()) === 0, hints.map((h) => h.slice(0, 40)).join(' | '))

    // The guide
    await p.locator('aside [data-vertex-guide] summary').click()
    const guide = await p.locator('aside [data-vertex-guide]').innerText()
    check('the guide gives the names that do not change (the service, the role), says the client belongs in the same project, and lists what Google’s window may show as an error', /aiplatform\.googleapis\.com/.test(guide) && /roles\/aiplatform\.user/.test(guide) && /In the same project/.test(guide) && /origin_mismatch/.test(guide) && /invalid_client/.test(guide) && /access_denied/.test(guide) && /Internal/.test(guide) && /every seven days/.test(guide) && /consent screen first/.test(guide) && /hasn’t verified this app/.test(guide) && (await p.locator('aside [data-vertex-guide] a[href="https://console.cloud.google.com/apis/enableflow?apiid=aiplatform.googleapis.com"]').count()) === 1, short(guide, 100))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }

  // ---- 4c. A first sign-in that takes its time; a request that is no longer needed -------------
  {
    // Generate pressed, never signed in, Google's window answered only after 23 s (a first consent takes that long)
    const { p, net, errors, context } = await open(browser, helper, pictures, { gis: { delay: 23000 } })
    const ended = await p.evaluate(() => window.__ended)
    await generateButton(p).click()
    await sleep(21500)
    const text = await banner(p).innerText().catch(() => '(no banner)')
    const state = await stateOf(p)
    check('a first sign-in still unanswered after 20 seconds is not called a failure: the banner keeps saying it is waiting for Google’s window, the panel that the sign-in is under way', /Waiting for Google’s sign-in window/.test(text) && !/did not finish|needed/.test(text) && state.status === 'signing-in' && /has not answered yet/.test(state.text) && net.vertex.length === 0, `${short(text, 70)} · ${state.text.slice(0, 50)}`)
    await p.waitForFunction((before) => window.__ended > before, ended, { timeout: 30000 })
    const gis = await gisState(p)
    check('… and when the window answers, the run carries on by itself: one sign-in, one request, the picture', gis.calls.length === 1 && net.vertex.length === 1 && /All 1 image are ready/.test(await barText(p)) && (await banner(p).count()) === 0 && (await stateOf(p)).status === 'signed-in', short(await barText(p), 80))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // Two requests at a time, one picture wanted. The sign-in is in its last minute after the first requests, and the
    // browser holds the renewal back: the request that would be sent next waits — until the other one brings the picture
    const { p, net, errors, context } = await open(browser, helper, pictures, { access: { lanes: 2 }, gis: { expiresIn: 61 } })
    net.script.push({ wait: 1200, finish: 'IMAGE_SAFETY' }, { wait: 5000 })
    const ended = await p.evaluate(() => window.__ended)
    await generateButton(p).click()
    for (let i = 0; i < 100 && net.vertex.length < 2; i++) await sleep(50)
    await setGis(p, { mode: 'blocked' })
    await banner(p).waitFor({ timeout: 8000 }).catch(() => undefined)
    const waiting = (await banner(p).count()) === 1
    await p.waitForFunction((before) => window.__ended > before, ended, { timeout: 30000 }).catch(() => undefined)
    const bar = await barText(p)
    await sleep(300)
    check('with several requests at a time, one that is only waiting for the sign-in gives up when the others bring the last picture: the run ends by itself, the banner goes, no extra request is sent', waiting && /All 1 image are ready/.test(bar) && /1 of 1 ready/.test(bar) && /2 tries/.test(bar) && net.vertex.length === 2 && (await banner(p).count()) === 0, `${net.vertex.length} requests · ${short(bar, 80)}`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }

  // ---- 4d. Two tabs; a window that answers late; a token that comes after the sign-out ---------
  {
    // Tab B is in a run when tab A changes the project ID and the client ID
    const { p, net, errors, context } = await open(browser, helper, pictures, { settings: { targetCount: 2 } })
    net.script.push({ hold: true })
    const ended = await p.evaluate(() => window.__ended)
    await p.locator('main button', { hasText: 'Generate 2 images' }).click()
    for (let i = 0; i < 100 && net.held.length < 1; i++) await sleep(50)
    const token = (await gisState(p)).granted[0]
    const other = await context.newPage()
    await other.goto(ORIGIN + '/')
    await other.waitForSelector('aside')
    await other.locator('aside input[aria-label="Google Cloud project ID"]').fill('other-project-9')
    await other.locator('aside input[aria-label="OAuth client ID"]').fill('777-other.apps.googleusercontent.com')
    await sleep(400)
    const during = { project: await p.locator('aside input[aria-label="Google Cloud project ID"]').inputValue(), revoked: (await gisState(p)).revoked.length, state: (await stateOf(p)).status }
    net.held.splice(0).forEach((release) => release())
    await p.waitForFunction((before) => window.__ended > before, ended, { timeout: 30000 })
    const bar = await barText(p)
    const projects = net.vertex.map((c) => c.url.split('/projects/')[1].split('/')[0])
    check('settings changed in another tab do not reach into a run under way here: every request of the run goes to the project it started with, on the sign-in it started with', net.vertex.length === 2 && projects.every((name) => name === PROJECT) && net.vertex.every((c) => bearer(c) === token) && during.project === PROJECT && during.revoked === 0 && during.state === 'signed-in' && /All 2 images are ready/.test(bar), `${projects.join(', ')} · ${short(bar, 60)}`)
    await p.waitForFunction(() => document.querySelector('aside input[aria-label="Google Cloud project ID"]').value === 'other-project-9', null, { timeout: 5000 }).catch(() => undefined)
    await p.waitForSelector('aside [data-vertex-state="signed-out"]', { timeout: 5000 }).catch(() => undefined)
    const after = { project: await p.locator('aside input[aria-label="Google Cloud project ID"]').inputValue(), revoked: (await gisState(p)).revoked, state: (await stateOf(p)).status }
    check('… and when the run has ended this tab takes the change over: the new project shows, and the sign-in made with the old client ID is given back', after.project === 'other-project-9' && after.revoked.includes(token) && after.state === 'signed-out', `${after.project} · ${after.state}`)
    await other.close()
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // Google's window is left open for longer than 20 seconds, and then closed
    const { p, net, errors, context } = await open(browser, helper, pictures, { gis: { mode: 'closed', delay: 22000 } })
    await generateButton(p).click()
    await sleep(21000)
    const waiting = await stateOf(p)
    await p.waitForSelector('aside [data-vertex-state="needed"]', { timeout: 8000 }).catch(() => undefined)
    const closed = await stateOf(p)
    const text = await banner(p).innerText().catch(() => '(no banner)')
    check('a sign-in window closed after more than 20 seconds is still noticed: the panel stops saying “Signing in” and says the window was closed, the banner asks for the click', waiting.status === 'signing-in' && closed.status === 'needed' && /closed before it finished/.test(closed.text) && /setup guide/.test(closed.text) && /Sign in with Google to carry on/.test(text) && net.vertex.length === 0, `${closed.text.slice(0, 70)} · ${short(text, 50)}`)
    let endedBefore = await p.evaluate(() => window.__ended)
    await p.locator('main button', { hasText: /^Stop$/ }).click()
    await p.waitForFunction((before) => window.__ended > before, endedBefore)

    // … or never answered at all, and the run is stopped
    await setGis(p, { mode: 'hang' })
    await generateButton(p).click()
    await sleep(21000)
    const hung = await stateOf(p)
    endedBefore = await p.evaluate(() => window.__ended)
    await p.locator('main button', { hasText: /^Stop$/ }).click()
    await p.waitForFunction((before) => window.__ended > before, endedBefore)
    await sleep(200)
    const stopped = await stateOf(p)
    check('Stop while waiting for a window that never answered: the panel does not go on saying “Signing in”', hung.status === 'signing-in' && /has not answered yet/.test(hung.text) && stopped.status === 'signed-out' && (await banner(p).count()) === 0, `${hung.text.slice(0, 40)} → ${stopped.text.slice(0, 40)}`)

    // A token that arrives after "Gemini API key" was chosen is given straight back
    await setGis(p, { mode: 'grant', delay: 2500 })
    await signInButton(p).click()
    await sleep(400)
    await chip(p, 'Gemini API key').click()
    await sleep(3200)
    const gis = await gisState(p)
    await chip(p, 'Vertex AI \\(Google Cloud\\)').click()
    await p.waitForSelector('aside [data-vertex-state]')
    const back = await stateOf(p)
    check('a token that arrives after the access was switched to “Gemini API key” is not kept: it is given back to Google, and the panel says “Not signed in”', gis.granted.length === 1 && gis.revoked.includes(gis.granted[0]) && back.status === 'signed-out', `${gis.granted.length} granted, ${gis.revoked.length} revoked · ${back.text.slice(0, 40)}`)
    // … and so is one that arrives after "Sign out" — while a sign-in that merely took long still counts (4c)
    await signInButton(p).click()
    await sleep(300)
    await p.locator('aside input[aria-label="OAuth client ID"]').fill('555-new.apps.googleusercontent.com')
    await sleep(3200)
    const late = await gisState(p)
    check('… likewise a token from a window opened for a client ID that has been changed since', late.granted.length === 2 && late.revoked.includes(late.granted[1]) && (await stateOf(p)).status !== 'signed-in', `${late.revoked.length} revoked · ${(await stateOf(p)).text.slice(0, 40)}`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }

  // ---- 4e. The access stays as it is during a studio edit; a run that starts while Google's script loads ----
  {
    const { p, net, errors, context } = await open(browser, helper, pictures)
    await run(p)
    await openStudio(p)
    const project = p.locator('aside input[aria-label="Google Cloud project ID"]')
    const locks = async () => ({
      key: await chip(p, 'Gemini API key').isDisabled(),
      vertex: await chip(p, 'Vertex AI \\(Google Cloud\\)').isDisabled(),
      project: await project.isDisabled(),
      client: await p.locator('aside input[aria-label="OAuth client ID"]').isDisabled(),
      lanes: await chip(p, '2').isDisabled(),
      note: await p.locator('aside [data-access-locked]').innerText().catch(() => ''),
    })
    const idle = await locks()
    net.script.push({ hold: true })
    await apply(p, 'make it warmer', { wait: false })
    for (let i = 0; i < 100 && net.held.length < 1; i++) await sleep(50)
    const during = await locks()
    check('while a studio edit is under way, how Google’s models are reached can’t be changed: both choices, the project ID, the client ID and “requests at a time” are locked, with a line saying until when', !idle.key && !idle.project && !idle.note && during.key && during.vertex && during.project && during.client && during.lanes && /once the edit under way has ended/.test(during.note), JSON.stringify(during))
    // (the sign-in itself stays within reach: a run may need the click)
    check('… the sign-in button of the panel is not locked', (await panelState(p).locator('button').isDisabled()) === false)
    await p.keyboard.press('Escape')
    await p.waitForSelector(DLG, { state: 'detached' })
    const closed = await locks()
    check('… also with the studio closed while the edit goes on', closed.key && closed.project && (await p.locator('button', { hasText: /Edit in progress/ }).count()) === 1, JSON.stringify(closed))
    net.held.splice(0).forEach((release) => release())
    await p.waitForFunction(() => !document.querySelector('aside [data-access-locked]'), null, { timeout: 30000 })
    const after = await locks()
    check('… and free again when the edit has ended, which went to the project it started with', !after.key && !after.project && !after.lanes && net.vertex.length === 2 && net.vertex[1].url.includes(`/projects/${PROJECT}/`), JSON.stringify(after))

    // An answer of the API that talks of "aborted" is not taken for the user's Stop
    net.script.push({ status: 400, name: 'FAILED_PRECONDITION', message: 'The operation was aborted.' })
    const bar = await run(p)
    check('an error of the API whose text says “aborted” is shown as that error — not as a stopped run or a missing key', /Request rejected \(400\)\. The operation was aborted\./.test(bar) && !/Stopped|API key/.test(bar), short(bar, 160))
    let sent = net.vertex.length
    net.script.push({ status: 409, name: 'ABORTED', message: 'The operation was aborted.' })
    const retried = await run(p)
    check('Google’s “aborted” as it really travels (409) is taken like a server error: the request is sent again and brings the picture', net.vertex.length === sent + 2 && /All 1 image are ready/.test(retried), `${net.vertex.length - sent} requests · ${short(retried, 100)}`)

    // The sign-in turned away by the API, the new one's window unanswered, the run stopped: the panel keeps the real reason
    await setGis(p, { mode: 'hang' })
    net.script.push({ status: 401, name: 'UNAUTHENTICATED', message: 'Request had invalid authentication credentials.' })
    const endedBefore = await p.evaluate(() => window.__ended)
    await generateButton(p).click()
    await p.waitForSelector('aside [data-vertex-state="signing-in"]')
    await sleep(500)
    await p.locator('main button', { hasText: /^Stop$/ }).click()
    await p.waitForFunction((before) => window.__ended > before, endedBefore)
    await sleep(200)
    const why = await panelState(p).innerText()
    check('after Stop the panel says why a sign-in is needed — Google no longer accepted it — and not that it “ran out”', (await stateOf(p)).status === 'needed' && /Google no longer accepted the sign-in/.test(why) && !/run out/.test(why), short(why, 160))
    await setGis(p, { mode: 'grant' })
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // Google's script takes six seconds to arrive; a run is started and stopped meanwhile — twice — then started again
    const { p, net, errors, context } = await open(browser, helper, pictures, { scriptDelay: 6000 })
    let ended = await p.evaluate(() => window.__ended)
    for (let i = 0; i < 2; i++) {
      await generateButton(p).click()
      await sleep(600)
      await p.locator('main button', { hasText: /^Stop$/ }).click()
      await p.waitForFunction((before) => window.__ended > before, ended)
      ended = await p.evaluate(() => window.__ended)
    }
    const stopped = await stateOf(p)
    await generateButton(p).click()
    await p.waitForFunction((before) => window.__ended > before, ended, { timeout: 30000 }).catch(() => undefined)
    const gis = await gisState(p)
    check('runs stopped while Google’s script was still loading leave nothing behind: the next run signs in by itself (Google is asked once, not once per stopped run) and gets its picture, with no click', /All 1 image are ready/.test(await barText(p)) && gis.calls.length === 1 && net.vertex.length === 1 && (await banner(p).count()) === 0 && stopped.status === 'signed-out', `${gis.calls.length} sign-in(s), ${net.vertex.length} request(s), stopped: ${stopped.status}, banners: ${await p.evaluate(() => window.__banners)}, ${short(await barText(p), 60)}`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // A renewal on the side (the token is in its last minutes) whose window never answers
    const { p, net, errors, context } = await open(browser, helper, pictures, { gis: { expiresIn: 299 } })
    await signInButton(p).click()
    await p.waitForSelector('aside [data-vertex-state="signed-in"]')
    await setGis(p, { mode: 'closed', delay: 24000 })
    const bar = await run(p)
    const renewing = await stateOf(p)
    await sleep(21000)
    const later = await stateOf(p)
    check('a renewal on the side that does not answer does not leave the panel on “Signing in” after the run: it says again until when the sign-in lasts', /All 1 image are ready/.test(bar) && renewing.status === 'signing-in' && later.status === 'signed-in' && /Signed in until/.test(later.text) && (await gisState(p)).calls.length === 2, `${renewing.status} → ${later.text.slice(0, 40)}`)
    await p.waitForSelector('aside [data-vertex-state="needed"]', { timeout: 8000 }).catch(() => undefined)
    const closedLate = await panelState(p).innerText()
    check('… and when its window is closed after that, the panel says so, and that requests go on with the current sign-in for now', /Sign-in needed again/.test(closedLate) && /closed before it finished/.test(closedLate) && /Requests go on with the current sign-in until/.test(closedLate), short(closedLate, 200))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // What a stream may hold besides a picture
    const { p, net, errors, context } = await open(browser, helper, pictures, { settings: { imageSize: '4K', attemptsCap: 1 } })
    const event = (chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`
    let sentBroken = 0
    net.script.push({ raw: event({ candidates: [{ content: { role: 'model', parts: [] }, finishMessage: 'Unable to show the generated image. Support codes: 39322892' }] }) })
    let bar = await run(p)
    check('Google’s words in a stream count also when no ending is named with them: the try is said to be turned down by the people filter, not “cut off”', /the last try turned down by Google’s people filter \(people or faces are not allowed by the request’s settings\)/.test(bar) && !/cut off/.test(bar), short(bar, 200))
    net.script.push({ finish: 'MAX_TOKENS', said: 'The answer ran out of room before the picture.' })
    bar = await run(p)
    const title = await p.evaluate(() => [...document.querySelectorAll('main [title]')].map((el) => el.title).find((t) => /ran out of room/.test(t)) || '')
    sentBroken = net.vertex.length
    net.script.push({ raw: event({ candidates: [{ content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: pictures.answer } }] } }] }) + 'data: {"candidates":[{"content":{"role":"mod' })
    const whole = await run(p)
    check('a picture that arrived whole counts even if the stream breaks off in the event after it: one request, one picture', net.vertex.length === sentBroken + 1 && /All 1 image are ready/.test(whole) && (await pictureCount(p)) === 1, short(whole, 100))
    check('an answer that ended for a reason that is no refusal is not called one: “came back without a picture”, with Google’s words behind it', /the last try came back without a picture/.test(bar) && !/filter/.test(bar) && /No image in response — Google said: The answer ran out of room before the picture\./.test(title), `${short(bar, 90)} · ${short(title, 120)}`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // The sign-in turned down inside a stream
    const { p, net, errors, context } = await open(browser, helper, pictures, { settings: { imageSize: '4K', attemptsCap: 3 } })
    net.script.push({ raw: `data: ${JSON.stringify({ error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } })}\r\n\r\n` })
    const bar = await run(p)
    const gis = await gisState(p)
    check('a sign-in turned down in the middle of a streamed answer is dropped: the next try signs in anew and brings the picture', /All 1 image are ready/.test(bar) && net.vertex.length === 2 && gis.granted.length === 2 && bearer(net.vertex[0]) === gis.granted[0] && bearer(net.vertex[1]) === gis.granted[1], `${net.vertex.length} requests, ${gis.granted.length} sign-ins · ${short(bar, 80)}`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }

  // ---- 5. What the API may answer --------------------------------------------------------------
  {
    const { p, net, errors, context } = await open(browser, helper, pictures, { settings: { systemInstruction: 'Be bold.' } })
    // 401: one renewal, one resend, not a failed try
    net.script.push({ status: 401, name: 'UNAUTHENTICATED', message: 'Request had invalid authentication credentials. Expected OAuth 2 access token.' })
    let bar = await run(p)
    let gis = await gisState(p)
    check('a request turned away as not signed in (401): the token is dropped, a new one is got, and the request is sent once more', net.vertex.length === 2 && gis.calls.length === 2 && bearer(net.vertex[0]) === gis.granted[0] && bearer(net.vertex[1]) === gis.granted[1] && same(net.vertex[0].body, net.vertex[1].body), `${net.vertex.length} requests, ${gis.calls.length} sign-ins`)
    check('… and it is not counted as a failed try', /All 1 image are ready/.test(bar) && /1 try\b/.test(bar), short(bar, 80))
    net.script.push({ status: 401, name: 'UNAUTHENTICATED', message: 'Request had invalid authentication credentials.' }, { status: 401, name: 'UNAUTHENTICATED', message: 'Request had invalid authentication credentials.' })
    let sent = net.vertex.length
    bar = await run(p)
    check('turned away again with the new token: one resend only, then the run ends saying what to do', net.vertex.length === sent + 2 && /did not accept the sign-in/.test(bar) && /Sign out and in again/.test(bar) && !/Key 1/.test(bar), short(bar, 200))

    const refusal = async (answer) => { sent = net.vertex.length; net.script.push(answer); const text = await run(p); return { text, requests: net.vertex.length - sent } }
    const disabled = await refusal({ status: 403, name: 'PERMISSION_DENIED', message: `Vertex AI API has not been used in project ${PROJECT} before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/aiplatform.googleapis.com/overview?project=${PROJECT} then retry.`, details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com' }] })
    check('403, the API is not enabled: said as that, with the project, the service’s fixed name, what to do and Google’s own words — not as a wrong API key', disabled.requests === 1 && /Vertex AI API \(aiplatform\.googleapis\.com\) is not enabled — in the project “proj-42”, or in the project the OAuth client ID was created in/.test(disabled.text) && /Enable it there/.test(disabled.text) && /Google said: Vertex AI API has not been used in project proj-42/.test(disabled.text) && !/API key|Key 1/.test(disabled.text), short(disabled.text, 420))
    const role = await refusal({ status: 403, name: 'PERMISSION_DENIED', message: `Permission 'aiplatform.endpoints.predict' denied on resource '//aiplatform.googleapis.com/projects/${PROJECT}/locations/global/publishers/google/models/${NB3}' (or it may not exist).`, details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'IAM_PERMISSION_DENIED' }] })
    check('403, the role is missing: said as that, with the role to give', role.requests === 1 && /may not use Vertex AI in the project “proj-42”/.test(role.text) && /roles\/aiplatform\.user \(shown as “Agent Platform User”, formerly “Vertex AI User”/.test(role.text) && /Google said: Permission/.test(role.text) && !/API key|Key 1/.test(role.text), short(role.text, 220))
    const missing = await refusal({ status: 404, name: 'NOT_FOUND', message: `Publisher Model \`projects/${PROJECT}/locations/global/publishers/google/models/${NB3}\` was not found or your project does not have access to it.` })
    check('404: the model or the project was not found, with what to check', missing.requests === 1 && /did not find the model “gemini-nano-banana-3” in the project “proj-42”/.test(missing.text) && /check the Project ID/.test(missing.text) && !/your key/.test(missing.text), short(missing.text, 220))
    const person = await refusal({ status: 400, name: 'INVALID_ARGUMENT', message: 'Invalid value at \'generation_config.image_config.person_generation\': ALLOW_ALL is not available for this project.' })
    check('400 naming the people field: the message says which setting to change', person.requests === 1 && /did not accept the “People” setting/.test(person.text) && /Picture → People/.test(person.text) && /Google said: Invalid value/.test(person.text), short(person.text, 220))
    // A field the request can do without: sent again without it, and not sent to that model again
    sent = net.vertex.length
    net.script.push({ status: 400, name: 'INVALID_ARGUMENT', message: 'imageConfig.prominentPeople: ALLOW_PROMINENT_PEOPLE is not supported for this model.' })
    bar = await run(p)
    check('400 naming “prominent people” while they are allowed: sent once more without the field (which means allowed as well) — the picture comes, in one try', net.vertex.length === sent + 2 && image(net.vertex[sent]).prominentPeople === 'ALLOW_PROMINENT_PEOPLE' && !('prominentPeople' in image(net.vertex[sent + 1])) && same({ ...image(net.vertex[sent]), prominentPeople: undefined }, { ...image(net.vertex[sent + 1]), prominentPeople: undefined }) && same(net.vertex[sent].body.contents, net.vertex[sent + 1].body.contents) && /All 1 image are ready/.test(bar) && /1 try\b/.test(bar), short(bar, 80))
    sent = net.vertex.length
    bar = await run(p)
    check('… and the model is not sent the field again while the page is open', net.vertex.length === sent + 1 && !('prominentPeople' in image(net.vertex[sent])) && image(net.vertex[sent]).personGeneration === 'ALLOW_ALL', JSON.stringify(image(net.vertex[sent])))
    await chip(p, 'Blocked').click()
    const blocked = await refusal({ status: 400, name: 'INVALID_ARGUMENT', message: 'imageConfig.prominentPeople: BLOCK_PROMINENT_PEOPLE is not supported for this model.' })
    check('“Blocked” is still sent to it (leaving it out would allow them) — and a 400 over it ends the run, saying only “Allowed” works with the model', blocked.requests === 1 && image(net.vertex[net.vertex.length - 1]).prominentPeople === 'BLOCK_PROMINENT_PEOPLE' && /did not accept “Prominent people: Blocked” for this model/.test(blocked.text) && /Picture → Prominent people/.test(blocked.text), short(blocked.text, 220))
    await chip(p, 'Allowed').click()
    sent = net.vertex.length
    net.script.push({ status: 400, name: 'INVALID_ARGUMENT', message: 'Invalid JSON payload received. Unknown name "imageOutputOptions" at \'generation_config.image_config\': Cannot find field.' })
    bar = await run(p)
    check('400 naming the request for a PNG: sent once more without it, and the picture comes', net.vertex.length === sent + 2 && 'imageOutputOptions' in image(net.vertex[sent]) && !('imageOutputOptions' in image(net.vertex[sent + 1])) && !('prominentPeople' in image(net.vertex[sent + 1])) && /All 1 image are ready/.test(bar), short(bar, 80))
    sent = net.vertex.length
    await run(p)
    check('… and from then on neither field goes to that model', net.vertex.length === sent + 1 && same(Object.keys(image(net.vertex[sent])).sort(), ['personGeneration'].concat(image(net.vertex[sent]).aspectRatio ? ['aspectRatio'] : []).concat(image(net.vertex[sent]).imageSize ? ['imageSize'] : []).sort()), JSON.stringify(image(net.vertex[sent])))
    const quoted = await refusal({ status: 400, name: 'INVALID_ARGUMENT', message: 'Invalid JSON payload received. Unknown name "fooBar" at \'generation_config\': Cannot find field.' })
    check('a 400 whose text has quotation marks in it is shown whole, not cut at the first one', quoted.requests === 1 && /Request rejected \(400\)\. Invalid JSON payload received\. Unknown name "fooBar" at 'generation_config': Cannot find field\./.test(quoted.text), short(quoted.text, 200))
    const other = await refusal({ status: 400, name: 'INVALID_ARGUMENT', message: 'Request contains an invalid argument.' })
    check('any other 400 reads as before', other.requests === 1 && /Request rejected \(400\)\. Request contains an invalid argument\./.test(other.text) && !/Key 1/.test(other.text), short(other.text, 120))

    // The system instruction, for a model that rejects the field
    sent = net.vertex.length
    net.script.push({ status: 400, name: 'INVALID_ARGUMENT', message: 'System instruction is not supported for this model.' })
    bar = await run(p)
    const [withField, without] = net.vertex.slice(sent)
    check('a model that rejects the system instruction gets it in front of the prompt instead, as with a key', net.vertex.length === sent + 2 && same(withField.body.systemInstruction, { parts: [{ text: 'Be bold.' }] }) && !('systemInstruction' in without.body) && without.body.contents[0].parts[0].text === 'Instructions:\nBe bold.' && /All 1 image are ready/.test(bar), JSON.stringify(without?.body.contents[0].parts.map((part) => part.text)))

    // Refusals are retried as always
    sent = net.vertex.length
    net.script.push({ block: 'PROHIBITED_CONTENT' }, { finish: 'IMAGE_SAFETY' }, { text: 'I can’t generate that image.' })
    bar = await run(p)
    check('refusals (a blocked prompt, a blocked picture, a text-only answer) are retried until a picture comes', net.vertex.length === sent + 4 && /All 1 image are ready/.test(bar) && /4 tries/.test(bar), short(bar, 80))
    sent = net.vertex.length
    net.script.push({ status: 429, name: 'RESOURCE_EXHAUSTED', message: 'Resource exhausted. Please try again later.' })
    bar = await run(p)
    check('a 429 is waited out and tried again', net.vertex.length === sent + 2 && /All 1 image are ready/.test(bar) && /1 try\b/.test(bar), short(bar, 80))
    gis = await gisState(p)
    check('all of that with the sign-ins the two 401 cases called for, and no more', gis.calls.length === 4, `${gis.calls.length} sign-ins`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }

  // ---- 5b. Google's own words about a refusal; 4K as a stream ---------------------------------
  {
    const { p, net, errors, context } = await open(browser, helper, pictures, { settings: { attemptsCap: 2 } })
    let sent = 0, bar = ''
    // Google's own words about a refusal
    sent = net.vertex.length
    net.script.push({ finish: 'IMAGE_SAFETY', said: 'Unable to show the generated image. Support codes: 17301594' }, { finish: 'IMAGE_SAFETY', said: 'Unable to show the generated image. Support codes: 17301594' })
    bar = await run(p)
    check('a picture Google’s filter for children turned down: when the tries run out the bar says which filter it was, and where the settings for it are', net.vertex.length === sent + 2 && /Hit the try limit with 0 of 1 — the last try turned down by Google’s people filter \(children are not allowed for this request or project\)/.test(bar) && /See “People” and “Prominent people” in the settings panel \(Picture\)/.test(bar) && /Google’s approval for the project/.test(bar), short(bar, 320))
    const title = await p.evaluate(() => [...document.querySelectorAll('main [title]')].map((el) => el.title).find((t) => /Support codes/.test(t)) || '')
    check('… with Google’s own words, support code included, behind it (as the tooltip)', /Generation blocked: IMAGE_SAFETY — Google’s people filter: children are not allowed for this request or project\. Google said: Unable to show the generated image\. Support codes: 17301594/.test(title), short(title, 220))
    net.script.push({ block: 'PROHIBITED_CONTENT', said: 'The prompt could not be submitted. Support codes: 29310472' }, { finish: 'IMAGE_SAFETY', said: 'Support codes: 64151117' })
    bar = await run(p)
    check('the filters for prominent people are named likewise (here: a blocked prompt, then a blocked picture)', /the last try turned down by Google’s people filter \(a prominent person or a child was recognised\)/.test(bar) && /Google’s approval/.test(bar), short(bar, 200))
    net.script.push({ finish: 'OTHER', said: 'Unable to show the generated image. Support codes: 15236754' }, { finish: 'NO_IMAGE', said: 'Support codes: 15236754, 63429089' })
    bar = await run(p)
    check('Google’s words are kept whatever it calls the ending (OTHER, NO_IMAGE); for the prominent-people filter alone nothing is said about children, and other filters in the same answer are mentioned', /the last try turned down by Google’s people filter \(a prominent person was recognised — among other filters\)/.test(bar) && /See “People” and “Prominent people”/.test(bar) && !/children|approval/.test(bar), short(bar, 240))
    net.script.push({ finish: 'IMAGE_SAFETY', said: 'Unable to show the generated image. Support codes: 56562880' }, { finish: 'IMAGE_SAFETY' })
    bar = await run(p)
    check('any other refusal reads as before, with the usual advice', /Hit the try limit with 0 of 1 — the last try turned down by the safety filter\. Raise “Max attempts” or soften the prompt/.test(bar) && !/People/.test(bar), short(bar, 200))

    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    const { p, net, errors, context } = await open(browser, helper, pictures, { settings: { imageSize: '4K' } })
    let sent = 0, bar = ''
    // 4K: asked for as a stream
    sent = net.vertex.length
    let before = await pictureCount(p)
    net.script.push({ thoughts: true })
    bar = await run(p)
    const big = net.vertex[sent]
    check('a 4K picture is asked for as a stream (Google’s advice for large pictures), with the same body', net.vertex.length === sent + 1 && big.url === url(NB3).replace(':generateContent', ':streamGenerateContent?alt=sse') && image(big).imageSize === '4K' && same(image(big).imageOutputOptions, { mimeType: 'image/png' }) && bearer(big).startsWith('ya29.'), big.url.split('/models/')[1] + ' ' + JSON.stringify(image(big)))
    check('… and the picture is read out of the stream — one picture, the model’s thinking left aside', /All 1 image are ready/.test(bar) && (await pictureCount(p)) === before + 1, short(bar, 80))
    const kept = await p.evaluate(async () => { const img = [...document.querySelectorAll('main img[alt^="Generated"]')][0]; const b = await createImageBitmap(await (await fetch(img.src)).blob()); return [b.width, b.height] })
    check('… whole', same(kept, [640, 640]), kept.join('x'))
    sent = net.vertex.length
    net.script.push({ finish: 'IMAGE_SAFETY', said: 'Support codes: 15236754' }, { text: 'I can’t generate that image.' }, { cut: true })
    bar = await run(p)
    check('refusals in a stream are read as such, and a stream that breaks off is one more failed try: the next answer is the picture', net.vertex.length === sent + 4 && /All 1 image are ready/.test(bar) && /4 tries/.test(bar), short(bar, 80))
    sent = net.vertex.length
    net.script.push(...Array.from({ length: 7 }, () => ({ status: 503, name: 'UNAVAILABLE', message: 'The service is currently unavailable.' })))
    await p.clock.install().catch(() => undefined)
    const ending = run(p)
    for (let i = 0; i < 80 && net.vertex.length < sent + 7; i++) { await p.clock.runFor(61000).catch(() => undefined); await sleep(60) }
    await p.clock.runFor(61000).catch(() => undefined)
    await p.clock.resume().catch(() => undefined)
    bar = await ending
    check('a 4K run that gives up on 503s says what that may be, and what to do', net.vertex.length === sent + 7 && /Giving up after repeated errors \(Server error \(503\) — Google may not have had the 4K picture ready in time \(2K is quicker\)\)/.test(bar), short(bar, 200))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }

  // ---- 5c. The content filters: what is sent, what Google took, and what the panel says of both ----
  const TEXT_HARMS = ['HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_DANGEROUS_CONTENT']
  const IMAGE_HARMS = ['HARM_CATEGORY_IMAGE_HATE', 'HARM_CATEGORY_IMAGE_HARASSMENT', 'HARM_CATEGORY_IMAGE_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_IMAGE_DANGEROUS_CONTENT']
  const filters = (categories, threshold) => categories.map((category) => ({ category, threshold }))
  const ALL_OFF = filters([...TEXT_HARMS, ...IMAGE_HARMS], 'OFF')
  const checkBox = (p) => p.locator('aside [data-filters-check]')
  const sentBox = (p) => p.locator('aside [data-filters-sent]')
  const sentKind = (p) => sentBox(p).getAttribute('data-filters-sent')
  const least = (p) => p.locator('aside [data-filters-least]').getAttribute('data-filters-least')
  const row = (p, name) => p.locator(`aside [data-filters-row="${name}"] code`).innerText()
  const ALL_NONE = filters([...TEXT_HARMS, ...IMAGE_HARMS], 'BLOCK_NONE')
  const named = (message) => ({ status: 400, name: 'INVALID_ARGUMENT', message })
  const NOT_OFF = 'Invalid value at \'safety_settings[0].threshold\': "OFF" is not supported for this model.'
  const NOT_PICTURES = 'HARM_CATEGORY_IMAGE_HATE is not a supported safety category for this model.'
  {
    const { p, net, errors, context } = await open(browser, helper, pictures)
    const before = { kind: await sentKind(p), least: await least(p), text: await checkBox(p).innerText() }
    check('the panel has “Content filters”, off by default, and says that every filter a request can set is at its least restrictive: People ALLOW_ALL, Prominent people allowed, 8 × OFF', (await chip(p, 'Off — least filtering').count()) === 1 && (await chip(p, 'Google’s default').count()) === 1 && before.least === 'yes' && /People\s*ALLOW_ALL/.test(before.text) && /Prominent people\s*ALLOW_PROMINENT_PEOPLE/.test(before.text) && /Content filters\s*8 × OFF/.test(before.text) && /Every filter a request can set is at its least restrictive/.test(before.text), short(before.text, 220))
    check('… and, before anything was sent, that nothing was sent yet — and what no request can turn off', before.kind === 'none' && /Google has not taken a request to .* from this tab yet/.test(before.text) && /child safety, for personal data and for what its policy forbids outright/.test(before.text) && (await p.locator('aside [data-filters-again]').count()) === 0)
    let bar = await run(p)
    const first = net.vertex[0]
    check('a generation says the eight content filters — four for text, four for pictures — each OFF, beside the people settings', /All 1 image are ready/.test(bar) && net.vertex.length === 1 && same(first.body.safetySettings, ALL_OFF) && image(first).personGeneration === 'ALLOW_ALL' && image(first).prominentPeople === 'ALLOW_PROMINENT_PEOPLE', JSON.stringify(first.body.safetySettings).slice(0, 200))
    await sentBox(p).locator('summary').click()
    const after = { kind: await sentKind(p), text: await sentBox(p).innerText(), each: await p.locator('aside [data-filters-each] li').allInnerTexts() }
    check('after it the panel says what the request Google took said, field by field: personGeneration ALLOW_ALL, prominentPeople ALLOW_PROMINENT_PEOPLE, safetySettings 8 × OFF — and each of the eight by name', after.kind === 'full' && /The last request to .* that Google took \(.*\) said:/.test(after.text) && /personGeneration — ALLOW_ALL/.test(after.text) && /prominentPeople — ALLOW_PROMINENT_PEOPLE/.test(after.text) && /safetySettings — 8 × OFF/.test(after.text) && after.each.length === 8 && after.each.every((line) => /: OFF$/.test(line)) && same(after.each.map((line) => 'HARM_CATEGORY_' + line.split(':')[0]), [...TEXT_HARMS, ...IMAGE_HARMS]) && !/changed since/.test(after.text), short(after.text, 260))
    if (SHOTS) { await checkBox(p).scrollIntoViewIfNeeded(); await frame(p); await p.locator('aside').screenshot({ path: path.join(SHOTS, '7a-filters-accepted.png') }) }

    // An edit in the studio, and a painted edit
    await openStudio(p)
    await apply(p, 'make it warmer')
    const edit = net.vertex[net.vertex.length - 1]
    await p.locator(`${DLG} section:nth-of-type(1) button:has(img[alt="Original"])`).first().click()
    await frame(p)
    await paint(p, [0.3, 0.4], [0.6, 0.5])
    await apply(p, 'turn it into green glass')
    const painted = net.vertex[net.vertex.length - 1]
    const note = await p.locator(`${DLG} [data-vertex-note]`).innerText()
    check('a studio edit and a painted edit say the same eight filters OFF, and the studio’s Vertex note says “filters off”', net.vertex.length === 3 && same(edit.body.safetySettings, ALL_OFF) && same(painted.body.safetySettings, ALL_OFF) && painted.body.contents[0].parts.some((part) => part.imageMetadata) && /filters off/.test(note), note)
    await p.keyboard.press('Escape')
    await p.waitForSelector(DLG, { state: 'detached' })

    // Google's default: nothing is said
    await chip(p, 'Google’s default').click()
    const changed = { least: await least(p), text: await checkBox(p).innerText() }
    check('with “Google’s default” chosen the panel says the filters are not at their least, and that the settings were changed since the last request', changed.least === 'no' && /Not at the least restrictive: Content filters are left at Google’s default/.test(changed.text) && /settings were changed since/.test(changed.text), short(changed.text, 200))
    bar = await run(p)
    const plain = net.vertex[net.vertex.length - 1]
    const left = await sentBox(p).innerText()
    check('… and the next request has no safetySettings at all — which the panel then says of the request Google took', /ready/.test(bar) && !('safetySettings' in plain.body) && /safetySettings — left out/.test(left) && !/changed since/.test(left) && (await sentKind(p)) === 'full', short(left, 160))
    const studioDefault = async () => { await openStudio(p); const text = await p.locator(`${DLG} [data-vertex-filters]`).innerText(); const kind = await p.locator(`${DLG} [data-vertex-filters]`).getAttribute('data-vertex-filters'); await p.keyboard.press('Escape'); await p.waitForSelector(DLG, { state: 'detached' }); return { text, kind } }
    const inStudio = await studioDefault()
    check('… and the studio’s note says “filters: Google’s default”, not “filters off”', inStudio.kind === 'less' && /filters: Google’s default/.test(inStudio.text) && !/filters off/.test(inStudio.text), inStudio.text)
    await chip(p, 'Off — least filtering').click()
    await chip(p, 'Adults only').click()
    const adults = { least: await least(p), text: await checkBox(p).innerText() }
    check('the same check covers the people settings: with “Adults only” it says People is not at the least restrictive', adults.least === 'no' && /Not at the least restrictive: People is “Adults only”/.test(adults.text) && /People\s*ALLOW_ADULT/.test(adults.text), short(adults.text, 160))
    await chip(p, 'Adults and children').click()
    await sleep(700)
    const stored = await p.evaluate(() => JSON.parse(localStorage.getItem('nbr.settings.v1')))
    check('the choice is a run setting like the others (stored with them)', stored.vertexFilters === 'off' && (await least(p)) === 'yes', String(stored.vertexFilters))

    // A picture a content filter blocked, with the filter named by Google
    await p.locator('aside input[type=number]').last().fill('1').catch(() => undefined)
    net.script.push(...Array.from({ length: 6 }, () => ({ finish: 'SAFETY', ratings: [{ category: 'HARM_CATEGORY_IMAGE_SEXUALLY_EXPLICIT', probability: 'HIGH', blocked: true }, { category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'NEGLIGIBLE' }] })))
    bar = await run(p)
    net.script.length = 0
    const title = await p.evaluate(() => [...document.querySelectorAll('main [title]')].map((el) => el.title).find((t) => /content filter/.test(t)) || '')
    check('when Google says which content filter blocked a picture, that is kept behind the failed try', /turned down by the safety filter/.test(bar) && /Generation blocked: SAFETY — Google’s content filter: sexually explicit \(picture\)\./.test(title) && !/hate/.test(title), `${short(bar, 80)} · ${short(title, 140)}`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // A model that does not take "OFF"
    const { p, net, errors, context } = await open(browser, helper, pictures)
    net.script.push(named(NOT_OFF))
    let bar = await run(p)
    const text = await sentBox(p).innerText()
    check('a model that refuses “OFF” is asked again with BLOCK_NONE for all eight, within the same try — and the panel says so', /All 1 image are ready/.test(bar) && /1 try/.test(bar) && net.vertex.length === 2 && same(net.vertex[0].body.safetySettings, ALL_OFF) && same(net.vertex[1].body.safetySettings, ALL_NONE) && (await sentKind(p)) === 'fewer' && /safetySettings — 8 × BLOCK_NONE/.test(text) && /Google turned “OFF” down, so this request said BLOCK_NONE instead/.test(text), short(text, 260))
    const top = { least: await least(p), row: await row(p, 'Content filters'), text: await checkBox(p).innerText(), field: await p.locator('aside').innerText() }
    check('… and from then on the top of the check says what the next request will say — 8 × BLOCK_NONE, not at the least restrictive — instead of “8 × OFF”', top.least === 'no' && top.row === '8 × BLOCK_NONE' && /Not at the least restrictive: .* did not take “OFF”, so the content filters go out as BLOCK_NONE/.test(top.text) && !/Every filter a request can set is at its least restrictive/.test(top.text) && /Asked for as OFF — but .* did not take that in this tab/.test(top.field) && !/Each is set to OFF with every Vertex AI request/.test(top.field), `${top.row} · ${short(top.text, 200)}`)
    if (SHOTS) { await checkBox(p).scrollIntoViewIfNeeded(); await frame(p); await p.locator('aside').screenshot({ path: path.join(SHOTS, '7b-filters-fewer.png') }) }
    bar = await run(p)
    check('… and the model is not asked with “OFF” again in this tab: the next request goes out with BLOCK_NONE at once — as the check said', net.vertex.length === 3 && same(net.vertex[2].body.safetySettings, ALL_NONE) && (await row(p, 'Content filters')) === '8 × BLOCK_NONE')
    await openStudio(p)
    const lessNote = { kind: await p.locator(`${DLG} [data-vertex-filters]`).getAttribute('data-vertex-filters'), text: await p.locator(`${DLG} [data-vertex-note]`).innerText() }
    check('… and the studio’s note says the same: “filters: 8 × BLOCK_NONE”, not “filters off”', lessNote.kind === 'less' && /filters: 8 × BLOCK_NONE/.test(lessNote.text) && !/filters off/.test(lessNote.text), lessNote.text)
    await p.keyboard.press('Escape')
    await p.waitForSelector(DLG, { state: 'detached' })
    // (once a model has taken the filters, a refusal without a reason is not put down to them)
    net.script.push({ status: 400, name: 'INVALID_ARGUMENT', message: 'Request contains an invalid argument.' })
    bar = await run(p)
    const turned = await p.locator('aside [data-filters-refused]').innerText().catch(() => '')
    check('… and an unexplained refusal after that is shown as what it is, with no further asking — and the panel says a later request was turned away', net.vertex.length === 4 && /Request rejected \(400\)\. Request contains an invalid argument\./.test(bar) && /A later request \(.*\) was turned away by Google as it stood/.test(turned) && (await sentKind(p)) === 'fewer', `${short(bar, 100)} · ${turned}`)
    // Asking with OFF again
    await p.locator('aside [data-filters-again]').click()
    const afresh = { least: await least(p), row: await row(p, 'Content filters'), button: await p.locator('aside [data-filters-again]').count() }
    bar = await run(p)
    const back = { kind: await sentKind(p), text: await sentBox(p).innerText() }
    check('“Ask … with OFF again” puts the model back to all eight OFF: the check says so, the next request says so, and — taken this time — the panel says so', afresh.least === 'yes' && afresh.row === '8 × OFF' && afresh.button === 0 && /ready/.test(bar) && net.vertex.length === 5 && same(net.vertex[4].body.safetySettings, ALL_OFF) && back.kind === 'full' && /safetySettings — 8 × OFF/.test(back.text) && !/turned away/.test(back.text) && (await least(p)) === 'yes', short(back.text, 160))
    // The memory belongs to the project
    net.script.push(named(NOT_OFF))
    await run(p)
    const held = await row(p, 'Content filters')
    await p.locator('aside input[aria-label="Google Cloud project ID"]').fill('another-project-7')
    await frame(p)
    const cleared = { kind: await sentKind(p), row: await row(p, 'Content filters'), least: await least(p) }
    check('what a model took belongs to the Google Cloud project: with another project ID the panel starts over — nothing taken yet, all eight OFF next', held === '8 × BLOCK_NONE' && cleared.kind === 'none' && cleared.row === '8 × OFF' && cleared.least === 'yes', `${held} → ${cleared.row} (${cleared.kind})`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // A model that does not take the picture categories
    const { p, net, errors, context } = await open(browser, helper, pictures)
    net.script.push(named(NOT_PICTURES), named(NOT_PICTURES))
    const bar = await run(p)
    const text = await sentBox(p).innerText()
    const forms = net.vertex.map((c) => (c.body.safetySettings ? `${c.body.safetySettings.length}×${c.body.safetySettings[0].threshold}` : 'none'))
    check('a model that refuses the picture categories is asked one step at a time — all eight as BLOCK_NONE first, so that nothing that filters less is passed over — then with the four for text, OFF; the panel says the picture ones went without', /All 1 image are ready/.test(bar) && same(forms, ['8×OFF', '8×BLOCK_NONE', '4×OFF']) && same(net.vertex[2].body.safetySettings, filters(TEXT_HARMS, 'OFF')) && (await sentKind(p)) === 'fewer' && /safetySettings — 4 × OFF/.test(text) && /Google turned the four picture filters down/.test(text) && !/Google turned “OFF” down/.test(text), `${forms.join(' → ')} · ${short(text, 200)}`)
    const top = { least: await least(p), row: await row(p, 'Content filters'), text: await checkBox(p).innerText() }
    check('… and the check says the next request has 4 × OFF, and that Google’s default applies to the picture filters', top.least === 'no' && top.row === '4 × OFF' && /did not take the four picture filters, so Google’s default applies to those/.test(top.text), short(top.text, 200))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // A model that refuses without a reason, whatever the form
    const { p, net, errors, context } = await open(browser, helper, pictures)
    net.script.push(...Array.from({ length: 4 }, () => ({ status: 400, name: 'INVALID_ARGUMENT', message: 'Request contains an invalid argument.' })))
    let bar = await run(p)
    const forms = net.vertex.map((c) => (c.body.safetySettings ? `${c.body.safetySettings.length}×${c.body.safetySettings[0].threshold}` : 'none'))
    const text = await sentBox(p).innerText()
    check('a model new to this tab that refuses without a reason is asked in each form in turn — 8×OFF, 8×BLOCK_NONE, 4×OFF, 4×BLOCK_NONE, then without — and the panel says Google’s default applies', /All 1 image are ready/.test(bar) && same(forms, ['8×OFF', '8×BLOCK_NONE', '4×OFF', '4×BLOCK_NONE', 'none']) && net.vertex.slice(0, 4).every((c) => image(c).personGeneration === 'ALLOW_ALL') && (await sentKind(p)) === 'fewer' && /safetySettings — left out/.test(text) && /Google turned the content filters down in every form/.test(text) && (await least(p)) === 'no' && (await row(p, 'Content filters')) === 'not said' && /did not take the content filters in any form, so Google’s default applies to them/.test(await checkBox(p).innerText()), `${forms.join(' → ')} · ${short(text, 160)}`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // … and when it is not the filters at all
    const { p, net, errors, context } = await open(browser, helper, pictures)
    net.script.push(...Array.from({ length: 5 }, () => ({ status: 400, name: 'INVALID_ARGUMENT', message: 'Request contains an invalid argument.' })))
    const bar = await run(p)
    const turned = await p.locator('aside [data-filters-refused]').innerText().catch(() => '')
    check('if the request is refused in every form the run ends with Google’s refusal, and the panel claims nothing — but for a request turned away', net.vertex.length === 5 && /Request rejected \(400\)\. Request contains an invalid argument\./.test(bar) && (await sentKind(p)) === 'none' && /A request \(.*\) was turned away by Google as it stood/.test(turned) && (await row(p, 'Content filters')) === '8 × OFF' && (await least(p)) === 'yes', `${short(bar, 100)} · ${turned}`)
    net.script.length = 0
    const again = await run(p)
    check('… and nothing is held against the model: the next request says all eight OFF again', /All 1 image are ready/.test(again) && same(net.vertex[5].body.safetySettings, ALL_OFF) && (await sentKind(p)) === 'full' && (await p.locator('aside [data-filters-refused]').count()) === 0)
    // A threshold Google says it put in place of the one asked for
    net.script.push({ ratings: [{ category: 'HARM_CATEGORY_IMAGE_SEXUALLY_EXPLICIT', probability: 'LOW', overwrittenThreshold: 'BLOCK_MEDIUM_AND_ABOVE' }, { category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'NEGLIGIBLE' }] })
    await run(p)
    const raised = await p.locator('aside [data-filters-raised]').innerText().catch(() => '')
    check('when Google’s answer says it applied a stricter threshold than asked, the panel says which', (await sentKind(p)) === 'fewer' && /stricter threshold than asked to that answer: IMAGE_SEXUALLY_EXPLICIT: BLOCK_MEDIUM_AND_ABOVE\./.test(raised) && !/HATE/.test(raised), raised)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // One model for the page, another in the studio
    const { p, net, errors, context } = await open(browser, helper, pictures)
    await run(p)
    await openStudio(p)
    await p.locator('select#studio-model').selectOption('gemini-3-pro-image-preview')
    await frame(p)
    const sent = net.vertex.length
    net.script.push(named(NOT_OFF))
    await apply(p, 'make it warmer')
    const calls = net.vertex.slice(sent)
    const note = { kind: await p.locator(`${DLG} [data-vertex-filters]`).getAttribute('data-vertex-filters'), text: await p.locator(`${DLG} [data-vertex-note]`).innerText() }
    check('a studio edit with another model that refuses “OFF” goes out again as BLOCK_NONE — and the studio’s note says so for that model', calls.length === 2 && calls.every((c) => c.url.includes('/gemini-3-pro-image:')) && same(calls[0].body.safetySettings, ALL_OFF) && same(calls[1].body.safetySettings, ALL_NONE) && note.kind === 'less' && /filters: 8 × BLOCK_NONE/.test(note.text), note.text)
    await p.keyboard.press('Escape')
    await p.waitForSelector(DLG, { state: 'detached' })
    const othersBox = p.locator('aside [data-filters-others]')
    const PRO = 'gemini-3-pro-image-preview'
    const others = { kind: await othersBox.getAttribute('data-filters-others').catch(() => ''), text: await othersBox.innerText().catch(() => ''), field: await p.locator('aside').innerText() }
    check('… and the panel, which is about the page’s own model, lists the other one with what ITS next request says — 8 × BLOCK_NONE, and why — and no longer says “every Vertex AI request”', (await least(p)) === 'yes' && (await row(p, 'Content filters')) === '8 × OFF' && others.kind === 'less' && /Other models used from this tab/.test(others.text) && /the next request says 8 × BLOCK_NONE: .* did not take “OFF”/.test(others.text) && /Google last took \(.*\): 8 × BLOCK_NONE/.test(others.text) && /Each is set to OFF with every Vertex AI request to .* — but another model used from this tab did not take that/.test(others.field) && !/Each is set to OFF with every Vertex AI request, edits in the studio/.test(others.field), short(others.text, 240))
    // What the list says is about the next request, not only the last one taken
    await chip(p, 'Google’s default').click()
    // (the studio opens with the page's model: the other one is chosen again)
    const withPro = async () => { await openStudio(p); await p.locator('select#studio-model').selectOption(PRO); await frame(p) }
    await withPro()
    await apply(p, 'a little cooler')
    await p.keyboard.press('Escape')
    await p.waitForSelector(DLG, { state: 'detached' })
    const underDefault = { last: net.vertex[net.vertex.length - 1], text: await othersBox.innerText() }
    await chip(p, 'Off — least filtering').click()
    const offAgain = { kind: await othersBox.getAttribute('data-filters-others'), text: await othersBox.innerText() }
    check('… also after a request to that model under “Google’s default”: back on “Off”, the list still says its next request is 8 × BLOCK_NONE, though the last one taken left the filters out', !('safetySettings' in underDefault.last.body) && /the next request says not said/.test(underDefault.text) && offAgain.kind === 'less' && /the next request says 8 × BLOCK_NONE/.test(offAgain.text) && /Google last took \(.*\): left out/.test(offAgain.text), short(offAgain.text, 240))
    await p.locator(`aside [data-filters-again-other="${PRO}"]`).click()
    const freed = { kind: await othersBox.getAttribute('data-filters-others'), text: await othersBox.innerText() }
    await withPro()
    await apply(p, 'a little warmer again')
    const proAgain = net.vertex[net.vertex.length - 1]
    const noteAgain = await p.locator(`${DLG} [data-vertex-filters]`).getAttribute('data-vertex-filters')
    await p.keyboard.press('Escape')
    await p.waitForSelector(DLG, { state: 'detached' })
    check('… and its “Ask with OFF again” puts that model back: the list says 8 × OFF, and the next edit with it says all eight OFF', freed.kind === 'least' && /the next request says 8 × OFF \(least restrictive\)/.test(freed.text) && proAgain.url.includes('/gemini-3-pro-image:') && same(proAgain.body.safetySettings, ALL_OFF) && noteAgain === 'least', short(freed.text, 200))

    // An edit that goes on with the studio closed keeps the settings it started with: they are locked meanwhile
    const lock = async () => ({
      people: await chip(p, 'Adults only').isDisabled(),
      prominent: await chip(p, 'Blocked').isDisabled(),
      filters: await chip(p, 'Google’s default').isDisabled(),
      // (a settings file opened or reloaded would replace all three)
      file: await p.locator('aside button', { hasText: /^Open…$/ }).isDisabled(),
      line: await p.locator('aside [data-filters-locked]').innerText().catch(() => ''),
    })
    const free = await lock()
    await openStudio(p)
    net.script.push({ hold: true })
    await apply(p, 'and a bit darker', { wait: false })
    for (let i = 0; i < 100 && net.held.length < 1; i++) await sleep(50)
    await p.keyboard.press('Escape')
    await p.waitForSelector(DLG, { state: 'detached' })
    const locked = await lock()
    await chip(p, 'Google’s default').click({ force: true }).catch(() => undefined)
    const stillOff = await row(p, 'Content filters')
    net.held.splice(0).forEach((release) => release())
    await p.waitForFunction(() => !document.querySelector('aside [data-filters-locked]'), null, { timeout: 30000 })
    const freeAgain = await lock()
    check('while a studio edit goes on with the studio closed, People, Prominent people and Content filters — and opening a settings file — are locked, with a line saying why — so the check cannot promise what that edit does not send', !free.people && !free.prominent && !free.filters && !free.file && !free.line && locked.people && locked.prominent && locked.filters && locked.file && !freeAgain.file && /The edit under way keeps the settings it started with/.test(locked.line) && stillOff === '8 × OFF' && !freeAgain.people && !freeAgain.filters && !freeAgain.line && same(net.vertex[net.vertex.length - 1].body.safetySettings, ALL_OFF), JSON.stringify(locked))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // A 4K answer comes as a stream, and a stream can carry the refusal
    const { p, net, errors, context } = await open(browser, helper, pictures, { settings: { imageSize: '4K', attemptsCap: 1 } })
    net.script.push({ raw: `data: ${JSON.stringify({ error: { code: 400, message: NOT_OFF, status: 'INVALID_ARGUMENT' } })}\r\n\r\n` })
    const bar = await run(p)
    const text = await sentBox(p).innerText()
    check('a refusal of “OFF” that arrives inside a 4K stream is answered the same way: asked again as BLOCK_NONE within the try, and only the request that brought a picture is written down as taken', /All 1 image are ready/.test(bar) && net.vertex.length === 2 && net.vertex.every((c) => c.url.includes(':streamGenerateContent')) && same(net.vertex[0].body.safetySettings, ALL_OFF) && same(net.vertex[1].body.safetySettings, ALL_NONE) && (await sentKind(p)) === 'fewer' && /safetySettings — 8 × BLOCK_NONE/.test(text) && (await row(p, 'Content filters')) === '8 × BLOCK_NONE', `${short(bar, 80)} · ${short(text, 160)}`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // A 200 with nothing of an answer in it
    const { p, net, errors, context } = await open(browser, helper, pictures, { settings: { attemptsCap: 1 } })
    net.script.push({ raw: '<html><body>502 Bad Gateway</body></html>' })
    const bar = await run(p)
    check('a 200 that holds nothing of Google’s is not written down as a request Google took', net.vertex.length === 1 && /came back unreadable/.test(bar) && (await sentKind(p)) === 'none' && (await row(p, 'Content filters')) === '8 × OFF', short(bar, 140))
    // … while an answer of Google's with nothing in it is one: the request was taken
    net.script.push(named(NOT_OFF), { raw: JSON.stringify({ candidates: [], usageMetadata: { promptTokenCount: 3 }, modelVersion: 'x', responseId: 'r1' }) })
    const empty = await run(p)
    const emptyText = await sentBox(p).innerText()
    check('an answer of Google’s that holds no picture and no reason is still a request Google took: written down, and a refusal of “OFF” before it remembered', net.vertex.length === 3 && same(net.vertex[2].body.safetySettings, ALL_NONE) && (await sentKind(p)) === 'fewer' && /safetySettings — 8 × BLOCK_NONE/.test(emptyText) && (await row(p, 'Content filters')) === '8 × BLOCK_NONE' && !/unreadable/.test(empty), `${short(empty, 100)} · ${short(emptyText, 120)}`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // A 4K stream that ends with nothing in it
    const { p, net, errors, context } = await open(browser, helper, pictures, { settings: { imageSize: '4K', attemptsCap: 1 } })
    net.script.push({ raw: ' ' })
    const bar = await run(p)
    check('a 4K stream that ends with nothing in it is said to be cut off — and is not written down as taken', net.vertex.length === 1 && /cut off before the picture came/.test(bar) && (await sentKind(p)) === 'none', short(bar, 140))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // Two requests side by side to a model that refuses OFF without a reason
    const { p, net, errors, context } = await open(browser, helper, pictures)
    await run(p)
    await p.locator('aside input[aria-label="Google Cloud project ID"]').fill('proj-43')
    await frame(p)
    const sent = net.vertex.length
    const BLANK = { status: 400, name: 'INVALID_ARGUMENT', message: 'Request contains an invalid argument.' }
    // the generation: OFF → refused, BLOCK_NONE → held, then a picture; the edit: OFF → refused, held
    net.script.push({ ...BLANK }, { hold: true }, { ...BLANK, hold: true })
    const before = await p.evaluate(() => window.__ended)
    await generateButton(p).click()
    for (let i = 0; i < 300 && net.vertex.length < sent + 2; i++) await sleep(100)
    await openStudio(p)
    const turn = await apply(p, 'make it warmer', { wait: false })
    for (let i = 0; i < 300 && net.vertex.length < sent + 3; i++) await sleep(100)
    net.held[0]()
    await p.waitForFunction((before) => window.__ended > before, before, { timeout: 90000 })
    net.held[1]()
    const text = await finished(p, turn, 90000)
    const forms = net.vertex.slice(sent).map((c) => (c.body.safetySettings ? `${c.body.safetySettings.length}×${c.body.safetySettings[0].threshold}` : 'none'))
    await p.keyboard.press('Escape')
    await p.waitForSelector(DLG, { state: 'detached' })
    check('an edit whose unexplained refusal of OFF arrives after a generation beside it was taken as BLOCK_NONE goes on to BLOCK_NONE too, instead of ending as “rejected”', same(forms, ['8×OFF', '8×BLOCK_NONE', '8×OFF', '8×BLOCK_NONE']) && !/rejected/i.test(text) && (await row(p, 'Content filters')) === '8 × BLOCK_NONE' && (await p.locator('aside [data-filters-refused]').count()) === 0, `${forms.join(' → ')} · ${short(text, 120)}`)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // The choice as it was stored
    const kept = await open(browser, helper, pictures, { settings: { vertexFilters: 'default' } })
    const keptNow = { least: await least(kept.p), row: await row(kept.p, 'Content filters') }
    await run(kept.p)
    await sleep(700)
    const keptStored = await kept.p.evaluate(() => JSON.parse(localStorage.getItem('nbr.settings.v1')).vertexFilters)
    check('“Google’s default” is kept over a reload: the panel says the filters are not said, and no request says them', keptNow.least === 'no' && keptNow.row === 'not said' && kept.net.vertex.length === 1 && !('safetySettings' in kept.net.vertex[0].body) && keptStored === 'default', `${keptNow.row} · ${keptStored}`)
    await close(kept.p, kept.context)
    const odd = await open(browser, helper, pictures, { settings: { vertexFilters: 'strict' } })
    await run(odd.p)
    check('a stored value that is neither is read as “off”: the least filtering', (await least(odd.p)) === 'yes' && same(odd.net.vertex[0].body.safetySettings, ALL_OFF))
    await close(odd.p, odd.context)
  }

  // ---- 5d. A request that gets no answer: shown as a wait, given up at its limit, sent again ----
  const answerWait = (p, within = 'main') => p.locator(`${within} [data-answer-wait]`)
  const stopButton = (p) => p.locator('main button', { hasText: /^Stop$/ })
  {
    const { p, net, errors, context } = await open(browser, helper, pictures, { query: '?answerLimit=3' })
    net.script.push({ hold: true })
    let before = await p.evaluate(() => window.__ended)
    await generateButton(p).click()
    await answerWait(p).waitFor()
    await sleep(1300)
    const waiting = { text: await answerWait(p).innerText(), title: await answerWait(p).getAttribute('title'), bar: await barText(p) }
    check('a request on its way is shown as that, with how long it has been waited for and when it is given up', /waiting for the answer · 0:0[12]/.test(waiting.text) && /0 of 1 ready/.test(waiting.bar) && /after 0:03, it is sent again/.test(waiting.title || ''), `${short(waiting.bar, 100)} · ${waiting.title}`)
    await p.waitForFunction(() => /No answer in 3 s — retrying/.test(document.querySelector('main').innerText), null, { timeout: 15000 })
    await p.waitForFunction((before) => window.__ended > before, before, { timeout: 60000 })
    let bar = await barText(p)
    check('a request that gets no answer within the limit is given up and sent again, the same request — the run goes on, and the wait is not counted as a try', /All 1 image are ready/.test(bar) && /1 try/.test(bar) && net.vertex.length === 2 && same(net.vertex[0].body, net.vertex[1].body) && bearer(net.vertex[0]) === bearer(net.vertex[1]), short(bar, 100))

    // Stop while it waits
    net.held.length = 0
    net.script.push({ hold: true })
    before = await p.evaluate(() => window.__ended)
    await generateButton(p).click()
    await answerWait(p).waitFor()
    await stopButton(p).click()
    await p.waitForFunction((before) => window.__ended > before, before, { timeout: 30000 })
    const sent = net.vertex.length
    await sleep(4000)
    bar = await barText(p)
    check('Stop ends the wait at once, as a stopped run — nothing is sent again afterwards', /Stopped/.test(bar) && !/No answer/.test(bar) && net.vertex.length === sent && sent === 3 && (await answerWait(p).count()) === 0, short(bar, 100))
    net.script.length = 0

    // An edit in the studio, and a painted one
    await openStudio(p)
    net.script.push({ hold: true })
    let turn = await apply(p, 'make it warmer', { wait: false })
    await answerWait(p, DLG).waitFor()
    const inStudio = await answerWait(p, DLG).innerText()
    let text = await finished(p, turn, 60000)
    check('an edit in the studio shows the same wait, and is sent again when no answer comes', /waiting for the answer · 0:0\d/.test(inStudio) && /Done/.test(text) && net.vertex.length === sent + 2, `${inStudio} · ${short(text, 80)}`)
    await p.locator(`${DLG} section:nth-of-type(1) button:has(img[alt="Original"])`).first().click()
    await frame(p)
    await paint(p, [0.3, 0.4], [0.6, 0.5])
    net.script.push({ hold: true })
    turn = await apply(p, 'turn it into green glass', { wait: false })
    await answerWait(p, DLG).waitFor()
    text = await finished(p, turn, 60000)
    const painted = net.vertex.slice(sent + 2)
    check('… and so is a painted edit', /Done/.test(text) && painted.length === 2 && painted.every((c) => c.body.contents[0].parts.some((part) => part.imageMetadata)), short(text, 80))
    await p.keyboard.press('Escape')
    await p.waitForSelector(DLG, { state: 'detached' })
    check('no page errors', errors.length === 0, errors.join(' | '))
    net.held.splice(0).forEach((release) => release())
    await close(p, context)
  }
  {
    // The wait for a sign-in is not a wait for an answer
    const { p, net, errors, context } = await open(browser, helper, pictures, { query: '?answerLimit=2', gis: { mode: 'blocked' } })
    await generateButton(p).click()
    await banner(p).waitFor()
    await sleep(5000)
    const bar = await barText(p)
    check('the wait for a sign-in is not under the limit: well past it, nothing was given up — the run still waits for the click', net.vertex.length === 0 && !/No answer/.test(bar) && (await banner(p).count()) === 1 && (await answerWait(p).count()) === 0, short(bar, 100))
    await setGis(p, { mode: 'click-only' })
    const ended = await p.evaluate(() => window.__ended)
    await banner(p).locator('button').click()
    await p.waitForFunction((before) => window.__ended > before, ended, { timeout: 30000 })
    check('… and goes on with it', /All 1 image are ready/.test(await barText(p)) && net.vertex.length === 1)
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // With a Gemini API key: the same limit, on the generation and on a painted edit
    const { p, net, errors, context } = await open(browser, helper, pictures, { query: '?answerLimit=3', access: null, keys: { 'nbr.apiKey': 'AIza-made-up-key' } })
    net.script.push({ hold: true })
    const before = await p.evaluate(() => window.__ended)
    await generateButton(p).click()
    await answerWait(p).waitFor()
    const waiting = await answerWait(p).innerText()
    await p.waitForFunction(() => /No answer in 3 s — retrying/.test(document.querySelector('main').innerText), null, { timeout: 15000 })
    await p.waitForFunction((before) => window.__ended > before, before, { timeout: 60000 })
    const bar = await barText(p)
    check('with a Gemini API key it is the same: the wait is shown, and a request without an answer is sent again without costing a try', /waiting for the answer/.test(waiting) && /All 1 image are ready/.test(bar) && /1 try/.test(bar) && net.gemini.length === 2 && net.vertex.length === 0 && same(net.gemini[0].body, net.gemini[1].body), short(bar, 100))
    await openStudio(p)
    await paint(p, [0.3, 0.4], [0.6, 0.5])
    net.script.push({ hold: true })
    const turn = await apply(p, 'turn it into green glass', { wait: false })
    await answerWait(p, DLG).waitFor()
    const text = await finished(p, turn, 60000)
    const painted = net.gemini.slice(2)
    check('… and a painted edit likewise', /Done/.test(text) && painted.length === 2 && painted.every((c) => c.body.contents[0].parts.some((part) => part.imageMetadata)), short(text, 80))
    await p.keyboard.press('Escape')
    await p.waitForSelector(DLG, { state: 'detached' })
    check('no page errors', errors.length === 0, errors.join(' | '))
    net.held.splice(0).forEach((release) => release())
    await close(p, context)
  }
  {
    // Nothing ever answers
    const { p, net, errors, context } = await open(browser, helper, pictures, { query: '?answerLimit=2' })
    net.script.push({ hold: true }, { hold: true }, { hold: true }, { hold: true })
    const bar = await run(p)
    check('three requests in a row without an answer: the run gives up and says what to look at — there is no fourth', /3 requests in a row ended without an answer — the last: No answer in 2 s\. Check the connection/.test(bar) && /billed/.test(bar) && /0 tries/.test(bar) && net.vertex.length === 3, short(bar, 260))
    check('no page errors', errors.length === 0, errors.join(' | '))
    net.held.splice(0).forEach((release) => release())
    await close(p, context)
  }
  {
    // Three requests at a time: the main line says what is waited for too
    const { p, net, errors, context } = await open(browser, helper, pictures, { query: '?answerLimit=30', access: { lanes: 3 }, settings: { targetCount: 3 } })
    net.script.push({ hold: true }, { hold: true }, { hold: true })
    const before = await p.evaluate(() => window.__ended)
    await generateButton(p).click()
    await p.waitForFunction(() => document.querySelectorAll('main [data-answer-wait]').length === 4, null, { timeout: 15000 })
    await sleep(1200)
    const chips = await answerWait(p).allInnerTexts()
    check('with several requests at a time the main line says how many answers are waited for and the longest wait — each request has its own line below', /waiting for 3 answers · longest 0:0\d/.test(chips[0]) && chips.length === 4 && chips.slice(1).every((t) => /^waiting for the answer · 0:0\d/.test(t)), chips.join(' | '))
    net.held.splice(0).forEach((release) => release())
    await p.waitForFunction((before) => window.__ended > before, before, { timeout: 60000 })
    check('… and the run ends as ever once they come', /All 3 images are ready/.test(await barText(p)) && (await answerWait(p).count()) === 0, short(await barText(p), 100))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // The other makers' models are under the same limit (here: GPT Image)
    const { p, net, errors, context } = await open(browser, helper, pictures, { query: '?answerLimit=3', access: null, keys: { 'nbr.openaiApiKey': 'sk-made-up' }, settings: { modelId: 'gpt-image-2' } })
    const asked = []
    await context.route('https://api.openai.com/**', (route) => {
      const request = route.request()
      const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, GET, OPTIONS' }
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
      asked.push(request.postData())
      // (the first is never answered)
      if (asked.length === 1) return
      return route.fulfill({ contentType: 'application/json', headers: cors, body: JSON.stringify({ data: [{ b64_json: pictures.answer }], output_format: 'png' }) })
    })
    const before = await p.evaluate(() => window.__ended)
    await generateButton(p).click()
    await answerWait(p).waitFor()
    await p.waitForFunction(() => /No answer in 3 s — retrying/.test(document.querySelector('main').innerText), null, { timeout: 15000 })
    await p.waitForFunction((before) => window.__ended > before, before, { timeout: 60000 })
    const bar = await barText(p)
    check('a GPT Image request that gets no answer is shown as a wait, given up at the limit and sent again too', /All 1 image are ready/.test(bar) && /1 try/.test(bar) && asked.length === 2 && asked[0] === asked[1] && net.gemini.length + net.vertex.length === 0, short(bar, 100))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // Google's sign-in script takes long to arrive
    const { p, net, errors, context } = await open(browser, helper, pictures, { scriptDelay: 24000 })
    const before = await p.evaluate(() => window.__ended)
    await generateButton(p).click()
    await banner(p).waitFor()
    const early = short(await banner(p).innerText(), 120)
    await p.waitForFunction(() => /sign-in script has not loaded yet/.test(document.querySelector('[data-vertex-banner]')?.innerText ?? ''), null, { timeout: 45000 })
    const text = short(await banner(p).innerText(), 240)
    const panel = await stateOf(p)
    check('a sign-in script that takes long to load: after twenty seconds the banner says that it is the script that is waited for, and what to check — with no button that could do nothing', /has not loaded yet\. The run is paused until it has, and carries on by itself then — check the connection, a VPN or a content blocker/.test(text) && !/sign-in window/.test(text) && !(await banner(p).locator('button').isVisible()) && /script has not loaded yet/.test(panel.text) && net.vertex.length === 0, `${early} → ${text}`)
    await p.waitForFunction((before) => window.__ended > before, before, { timeout: 60000 })
    check('… and once it has loaded the run carries on by itself, as it always did', /All 1 image are ready/.test(await barText(p)) && net.vertex.length === 1 && (await banner(p).count()) === 0 && net.gisLoads === 1, short(await barText(p), 100))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }
  {
    // The limits as they are without the address setting them
    const limitOf = async (settings, more = {}) => {
      const { p, net, context } = await open(browser, helper, pictures, { settings, ...more })
      net.script.push({ hold: true })
      const before = await p.evaluate(() => window.__ended)
      await generateButton(p).click()
      await answerWait(p).waitFor()
      const title = await answerWait(p).getAttribute('title')
      await stopButton(p).click()
      await p.waitForFunction((before) => window.__ended > before, before, { timeout: 30000 })
      net.held.splice(0).forEach((release) => release())
      await close(p, context)
      return title || ''
    }
    const usual = await limitOf({})
    const large = await limitOf({ imageSize: '4K' })
    check('the limit is five minutes — eight for a 4K picture, for which Google asks for at least five', /after 5:00, it is sent again/.test(usual) && /after 8:00, it is sent again/.test(large), `${usual} · ${large}`)
    const key = { access: null, keys: { 'nbr.apiKey': 'AIza-made-up-key' } }
    const usualKey = await limitOf({}, key)
    const largeKey = await limitOf({ imageSize: '4K' }, key)
    check('with a Gemini API key, where the page cannot watch the answer come in, the limit leaves room for its download: seven minutes, seventeen for 4K', /after 7:00, it is sent again/.test(usualKey) && /after 17:00, it is sent again/.test(largeKey), `${usualKey} · ${largeKey}`)
  }

  // ---- 6. What is offered, and what is missing ------------------------------------------------
  {
    const { p, net, context } = await open(browser, helper, pictures, { access: { projectId: '' } })
    check('Vertex AI chosen without a project ID: Generate is off and says what is missing', (await generateButton(p).isDisabled()) && /the Project ID is missing/.test(await barText(p)), short(await barText(p), 140))
    await p.locator('aside input[aria-label="Google Cloud project ID"]').fill('typed-project')
    await p.waitForFunction(() => !document.querySelector('main button[disabled]'))
    await run(p)
    check('typed into the panel, the project ID is used right away', /\/projects\/typed-project\/locations\/global\//.test(net.vertex[0]?.url || ''), net.vertex[0]?.url)
    await modelMenu(p).selectOption('gemini-omni-1.1-flash')
    const omni = await barText(p)
    check('a Google model that is not offered through Vertex AI (Gemini Omni) says that it needs a Gemini key', /Gemini Omni 1\.1 Flash is not available through Vertex AI in this app — it needs a Gemini API key/.test(omni), short(omni, 160))
    check('… and the people settings are not shown for it', (await chip(p, 'Adults only').count()) === 0)
    await modelMenu(p).selectOption('gpt-image-2')
    const openai = await barText(p)
    check('OpenAI’s models are untouched: their own keys, no choice of access', /Set your OpenAI API key/.test(openai) && (await chip(p, 'Vertex AI \\(Google Cloud\\)').count()) === 0 && (await p.locator('aside').innerText()).includes('OpenAI API key 1'), short(openai, 100))
    await modelMenu(p).selectOption(NB3)
    await chip(p, 'Gemini API key').click()
    const key = await barText(p)
    check('back on “Gemini API key” the page asks for a key, and the people settings and the sign-in are gone', /Set your Google AI Studio API key/.test(key) && (await chip(p, 'Adults only').count()) === 0 && (await panelState(p).count()) === 0, short(key, 100))
    const stored = JSON.parse(await p.evaluate((k) => localStorage.getItem(k), ACCESS_KEY))
    check('the choice is remembered in this browser', stored.mode === 'key' && stored.projectId === 'typed-project')
    await close(p, context)
  }

  // ---- 7. Opened as a file --------------------------------------------------------------------
  {
    const { p, net, errors, context } = await open(browser, helper, pictures, { local: true })
    const state = await stateOf(p)
    check('opened as a file, the panel explains that signing in only works on the hosted site', state.status === 'local-file' && /only works on the hosted site, not from a file/.test(state.text), state.text)
    check('… with no sign-in button, and Google’s script is not fetched', (await signInButton(p).count()) === 0 && net.gisLoads === 0)
    check('… and Generate is off, saying the same', (await generateButton(p).isDisabled()) && /only works on the hosted site/.test(await barText(p)) && /choose “Gemini API key”/.test(await barText(p)), short(await barText(p), 160))
    await p.locator('aside [data-vertex-guide] summary').click()
    check('… and the guide shows no address to copy from here', (await p.locator('aside [data-vertex-origin]').count()) === 0 && /opened from a file/.test(await p.locator('aside [data-vertex-guide]').innerText()))
    await shot(p, '8-opened-as-a-file.png')
    check('no page errors', errors.length === 0, errors.join(' | '))
    await close(p, context)
  }

  // ---- 8. With “Gemini API key” chosen, every request is what it was before this change ----
  {
    const before = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nbr-before-')), 'nano-banana.html')
    let haveBefore = true
    try {
      fs.writeFileSync(before, execFileSync('git', ['show', `${BEFORE}:nano-banana.html`], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 }))
    } catch {
      haveBefore = false
    }
    const settings = { prompt: 'a lighthouse like in @1', systemInstruction: 'Be bold.', aspectRatio: '16:9', imageSize: '2K', thinkingLevel: 'medium', groundWebSearch: true, groundImageSearch: true }
    const session = async (page) => {
      // (nothing stored about the access: the state of every browser before this change)
      const { p, net, errors, context } = await open(browser, helper, pictures, { page, access: null, settings, keys: { 'nbr.apiKey': 'AIza-made-up-key' } })
      await p.locator('main input[type=file]').first().setInputFiles(refFiles)
      await p.waitForFunction(() => document.querySelectorAll('main img[alt^="ref"]').length === 2)
      await run(p)
      await openStudio(p)
      // (the studio has a thinking level of its own since; before, it was the
      // main page's — the same one is picked, so that the same is asked for)
      await p.locator('select#studio-thinking').selectOption('medium')
      await apply(p, 'make it warmer')
      await p.locator(`${DLG} section:nth-of-type(1) button:has(img[alt="Original"])`).first().click()
      await frame(p)
      await paint(p, [0.3, 0.4], [0.6, 0.5])
      const text = await apply(p, 'turn it into green glass')
      const requests = net.gemini.map((c) => ({ url: c.url.replace(ORIGIN, ''), method: c.method, key: c.headers['x-goog-api-key'], type: c.headers['content-type'], authorization: c.headers.authorization, body: c.body }))
      const out = { requests, text, gisLoads: net.gisLoads, vertex: net.vertex.length, errors, people: await chip(p, 'Adults only').count() }
      await close(p, context)
      return out
    }
    const now = await session(PAGE)
    check('with “Gemini API key” (the default) a generation, a studio edit and a painted edit go to the Gemini API with the key, as ever', now.requests.length === 3 && now.requests.every((r) => r.url.startsWith(`${GEMINI}/v1beta/models/${NB3}:generateContent`) && r.key === 'AIza-made-up-key' && !r.authorization) && /Done on the first try/.test(now.text), now.requests.map((r) => r.url.split('/').pop()).join(', '))
    const generation = now.requests[0]?.body.generationConfig || {}
    check('… asked the way tools/e2e/models.cjs sees it: the size, the thinking level, a picture — and no people fields, no PNG field of Vertex AI', generation.imageConfig?.imageSize === '2K' && generation.thinkingConfig?.thinkingLevel === 'MEDIUM' && (generation.responseModalities || []).includes('IMAGE') && !JSON.stringify(now.requests.map((r) => r.body)).match(/personGeneration|prominentPeople|imageOutputOptions/), JSON.stringify(generation.imageConfig))
    check('… Google’s sign-in script is never fetched, nothing goes to Vertex AI, and the people settings are not shown', now.gisLoads === 0 && now.vertex === 0 && now.people === 0)
    if (haveBefore) {
      const was = await session(before)
      const differing = now.requests.map((r, i) => (same(r, was.requests[i]) ? null : i)).filter((i) => i !== null)
      const size = JSON.stringify(now.requests).length
      check(`… and each of the three requests is byte for byte what the page built before this change (${BEFORE}) sends for the same clicks: address, headers, body`, was.requests.length === 3 && now.requests.length === 3 && differing.length === 0, differing.length ? `request(s) ${differing.join(', ')} differ` : `${size} characters compared`)
      check('no page errors on either page', now.errors.length === 0 && was.errors.length === 0, [...now.errors, ...was.errors].join(' | '))
    } else {
      check(`the page built before this change (${BEFORE}) could be read from git, to compare with`, false, 'git show failed')
    }
    fs.rmSync(path.dirname(before), { recursive: true, force: true })
  }

  await browser.close()
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
})()
