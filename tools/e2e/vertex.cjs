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
async function open(browser, helper, pictures, { access = {}, settings = {}, keys = {}, cloud = false, local = false, page = PAGE, gis = {}, noScript = false } = {}) {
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
  await context.route('https://accounts.google.com/**', (route) => {
    net.gisLoads++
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
    const json = (payload, status = 200) => route.fulfill({ status, headers: cors, contentType: 'application/json', body: JSON.stringify(payload) }).catch(() => undefined)
    if (next.status) return json({ error: { code: next.status, message: next.message || '', status: next.name || '', ...(next.details ? { details: next.details } : {}) } }, next.status)
    if (next.block) return json({ promptFeedback: { blockReason: next.block } })
    if (next.finish) return json({ candidates: [{ content: { parts: [] }, finishReason: next.finish }] })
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
    return json({ candidates: [{ content: { parts: [...thoughts, { inlineData: picture }] }, finishReason: 'STOP' }] })
  }
  await context.route(VERTEX + '/**', (route) => answer(route, net.vertex))
  await context.route(GEMINI + '/**', (route) => answer(route, net.gemini))

  const address = local ? 'file://' + page : ORIGIN + '/'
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
    check('with Vertex AI chosen, Google’s sign-in script is fetched for the settings panel — and nothing is asked of it yet', net.gisLoads === 1 && (await gisState(p)).calls.length === 0, `${net.gisLoads} fetch(es)`)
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
    check('nothing else is in the request (no temperature, seed, responseMimeType… which Nano Banana 3 rejects)', same(Object.keys(body).sort(), ['contents', 'generationConfig', 'systemInstruction', 'tools']) && same(Object.keys(config(call)).sort(), ['imageConfig', 'responseModalities', 'thinkingConfig']), `${Object.keys(body)} / ${Object.keys(config(call))}`)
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

    // A painted edit
    await p.locator(`${DLG} section:nth-of-type(1) button:has(img[alt="Original"])`).first().click()
    await frame(p)
    await paint(p, [0.3, 0.4], [0.6, 0.5])
    const paintedText = await apply(p, 'turn it into green glass')
    const painted = net.vertex[net.vertex.length - 1]
    const pp = painted.body.contents[0].parts
    check('a painted edit goes to the same v1 endpoint, as the user’s turn: the base image, the mask, the instruction', painted.url === url(NB3) && painted.body.contents.length === 1 && painted.body.contents[0].role === 'user' && pp.length === 3 && same(pp[0].imageMetadata, { referenceType: 'BASE_IMAGE' }) && same(pp[1].imageMetadata, { referenceType: 'MASK' }) && pp[1].inlineData.mimeType === 'image/png' && /^Edit only inside the masked area of the image: turn it into green glass/.test(pp[2].text) && same(painted.painted.size, [640, 640]) && same(painted.painted.maskSize, [640, 640]) && painted.painted.white > 1000, JSON.stringify(painted.painted))
    check('… with no answer size, a PNG answer by Google Cloud’s name for it, the thinking level and the people settings — and no system instruction, which mask editing does not take', same(image(painted), { personGeneration: 'ALLOW_ADULT', prominentPeople: 'ALLOW_PROMINENT_PEOPLE', imageOutputOptions: { mimeType: 'image/png' } }) && same(config(painted).thinkingConfig, { thinkingLevel: 'MEDIUM' }) && !('responseFormat' in config(painted)) && same(Object.keys(painted.body).sort(), ['contents', 'generationConfig']) && bearer(painted) === gis.granted[0], JSON.stringify(config(painted)))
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
    check('a sign-in window that was closed: “Sign-in needed again”, why, and the button', /Sign-in needed again/.test(closed.text) && /closed before it finished/.test(closed.text) && /Sign in with Google/.test(closed.text), closed.text)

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
    // Tokens that last one second past the margin: every request after a pause needs a new one
    const { p, net, errors, context } = await open(browser, helper, pictures, { gis: { expiresIn: 301 }, settings: { targetCount: 2 } })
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
    // Three requests at a time, nobody signed in: one sign-in for all of them
    const { p, net, errors, context } = await open(browser, helper, pictures, { access: { lanes: 3 }, gis: { delay: 300 }, settings: { targetCount: 3 } })
    net.script.push({ hold: true }, { hold: true }, { hold: true })
    await p.locator('main button', { hasText: 'Generate 3 images' }).click()
    await p.waitForFunction(() => document.querySelectorAll('main img').length >= 0 && /Request 3:/.test(document.querySelector('main').innerText), null, { timeout: 15000 })
    for (let i = 0; i < 100 && net.held.length < 3; i++) await sleep(50)
    const during = await mainText(p)
    const gis = await gisState(p)
    check('three requests at a time share one sign-in', net.vertex.length === 3 && gis.calls.length === 1 && net.vertex.every((c) => bearer(c) === gis.granted[0]), `${net.vertex.length} requests, ${gis.calls.length} sign-in(s)`)
    check('… and are listed as requests, not as keys', /Request 1: generating/.test(during) && /Request 3: generating/.test(during) && !/Key 1/.test(during), short(during.match(/Request 1[^\n]*/)?.[0] || during, 80))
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
    check('… and the settings panel says “Sign-in needed again”', needed.status === 'needed' && /Sign-in needed again/.test(needed.text), needed.text)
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
    await setGis(p, { mode: 'click-only', expiresIn: 301 })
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
    check('403, the API is not enabled: said as that, with the project and what to do — not as a wrong API key', disabled.requests === 1 && /Vertex AI API is not enabled in the project “proj-42”/.test(disabled.text) && /Enable “Vertex AI API”/.test(disabled.text) && !/API key|Key 1/.test(disabled.text), short(disabled.text, 220))
    const role = await refusal({ status: 403, name: 'PERMISSION_DENIED', message: `Permission 'aiplatform.endpoints.predict' denied on resource '//aiplatform.googleapis.com/projects/${PROJECT}/locations/global/publishers/google/models/${NB3}' (or it may not exist).`, details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'IAM_PERMISSION_DENIED' }] })
    check('403, the role is missing: said as that, with the role to give', role.requests === 1 && /may not use Vertex AI in the project “proj-42”/.test(role.text) && /Vertex AI User/.test(role.text) && /Google said: Permission/.test(role.text) && !/API key|Key 1/.test(role.text), short(role.text, 220))
    const missing = await refusal({ status: 404, name: 'NOT_FOUND', message: `Publisher Model \`projects/${PROJECT}/locations/global/publishers/google/models/${NB3}\` was not found or your project does not have access to it.` })
    check('404: the model or the project was not found, with what to check', missing.requests === 1 && /did not find the model “gemini-nano-banana-3” in the project “proj-42”/.test(missing.text) && /check the Project ID/.test(missing.text) && !/your key/.test(missing.text), short(missing.text, 220))
    const person = await refusal({ status: 400, name: 'INVALID_ARGUMENT', message: 'Invalid value at \'generation_config.image_config.person_generation\': ALLOW_ALL is not available for this project.' })
    check('400 naming the people field: the message says which setting to change', person.requests === 1 && /did not accept the “People” setting/.test(person.text) && /Picture → People/.test(person.text) && /Google said: Invalid value/.test(person.text), short(person.text, 220))
    const prominent = await refusal({ status: 400, name: 'INVALID_ARGUMENT', message: 'imageConfig.prominentPeople: ALLOW_PROMINENT_PEOPLE is not supported for this model.' })
    check('400 naming the prominent-people field: likewise', prominent.requests === 1 && /did not accept the “Prominent people” setting/.test(prominent.text) && /Picture → Prominent people/.test(prominent.text), short(prominent.text, 220))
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
