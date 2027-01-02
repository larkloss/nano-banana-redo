// End-to-end check of subjects, in the built app with the model's answers
// faked: what a browser held before there were subjects is the first subject
// ("Abigail"), a new subject has a prompt and reference photos of its own,
// switching swaps all of them and never writes one subject's under another,
// a run sends the chosen subject's, the cloud sync carries them to another
// device (and never a key), and a settings file carries the prompts.
//
//   npm run build:single        (the page under test)
//   node tools/e2e/subjects.cjs
//
// Exits with status 1 if a check fails.
const { chromium } = require('playwright')
const fs = require('fs')
const path = require('path')
const PAGE = path.join(__dirname, '..', '..', 'nano-banana.html')
const ORIGIN = 'https://studio.test'
const SECRET = 'KEY-NOT-TO-BE-SYNCED-123'
// What the deployment's server takes as a name (worker/index.ts)
const KEY_PATTERN = /^(?:nbr\.[A-Za-z0-9._-]{1,80}|refs:[A-Za-z0-9_-]{1,40})$/
let pass = 0, fail = 0
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : '')); ok ? pass++ : fail++ }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// What this browser held before there were subjects
const OLD = {
  'nbr.apiKey': SECRET,
  'nbr.capDefault50': '1',
  'nbr.settings.v1': JSON.stringify({ targetCount: 1, prompt: 'abigail plain prompt', attemptsCap: 3, modelId: 'gemini-nano-banana-2.1' }),
  'nbr.promptModules.v1': JSON.stringify({
    mode: 'modular',
    modules: [
      { id: 'm1', name: 'Core Subject', enabled: true, text: 'ABIGAIL-CORE', variants: [{ id: 'v1', name: 'base', text: 'ABIGAIL-CORE' }], activeVariantId: 'v1', collapsed: false },
      { id: 'm2', name: 'Outfit', enabled: true, text: 'ABIGAIL-OUTFIT', variants: [], activeVariantId: null, collapsed: false },
    ],
  }),
}

// The deployment's sync, in memory: versions, conflicts, photos
const makeCloud = () => ({ on: false, keys: {}, blobs: {}, pushes: [], badNames: [] })
function answerCloud(cloud, route) {
  const request = route.request()
  const name = new URL(request.url()).pathname
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: { 'X-NBR-Cloud': '1' }, body: JSON.stringify(body) })
  if (name === '/api/snapshot') return json({ keys: cloud.keys })
  if (name === '/api/push') {
    const { changes } = request.postDataJSON()
    cloud.pushes.push(request.postData())
    // (as the deployment: no more than 100 changes at once)
    if (Object.keys(changes).length > 100) return json({ error: 'bad change count' }, 400)
    const conflicts = {}, missing = []
    for (const [key, change] of Object.entries(changes)) {
      if (!KEY_PATTERN.test(key) || /api.?key/i.test(key)) cloud.badNames.push(key)
      const stored = cloud.keys[key] || { value: null, version: 0 }
      if (!change.force && change.base !== stored.version) conflicts[key] = stored
      if (key.startsWith('refs:')) for (const item of JSON.parse(change.value || '[]')) if (!cloud.blobs[item.id]) missing.push(item.id)
    }
    if (Object.keys(conflicts).length > 0) return json({ conflicts }, 409)
    if (missing.length > 0) return json({ missingBlobs: missing }, 422)
    const versions = {}
    for (const [key, change] of Object.entries(changes)) {
      const version = (cloud.keys[key]?.version || 0) + 1
      cloud.keys[key] = { value: change.value, version }
      versions[key] = version
    }
    return json({ ok: true, versions })
  }
  const blob = name.match(/^\/api\/blob\/([^/]+)$/)
  if (blob && request.method() === 'PUT') {
    cloud.blobs[blob[1]] = { bytes: request.postDataBuffer(), type: request.headers()['content-type'] }
    return json({ ok: true })
  }
  if (blob && cloud.blobs[blob[1]]) return route.fulfill({ contentType: cloud.blobs[blob[1]].type, body: cloud.blobs[blob[1]].bytes })
  return route.fulfill({ status: 404, body: '' })
}

// A browser with the app in it, as the deployment serves it. Every request to
// the Gemini API is written down and answered with a small picture.
async function device(browser, cloud, picture, { seed = null, init = null } = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
  const p = await context.newPage()
  const errors = []
  p.on('pageerror', (e) => errors.push(e.message))
  const requests = []
  const gate = { hold: null, refuse: false }
  await context.route('https://generativelanguage.googleapis.com/**', async (route) => {
    const url = route.request().url()
    requests.push({ model: (url.match(/models\/([^:/?]+)/) || [])[1], body: route.request().postDataJSON() })
    if (gate.hold) await gate.hold
    if (gate.refuse) return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { code: 400, message: 'refused for the test', status: 'INVALID_ARGUMENT' } }) })
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: picture } }] }, finishReason: 'STOP' }] }) })
  })
  const html = fs.readFileSync(PAGE)
  await context.route(ORIGIN + '/**', (route) => {
    const name = new URL(route.request().url()).pathname
    if (name === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html })
    if (cloud && cloud.on) return answerCloud(cloud, route)
    return route.fulfill({ status: 404, body: '' })
  })
  if (init) await context.addInitScript(init)
  await p.goto(ORIGIN + '/')
  if (seed) {
    await p.evaluate((seed) => { localStorage.clear(); for (const [k, v] of Object.entries(seed)) localStorage.setItem(k, v) }, seed)
    if (cloud) cloud.on = true
    await p.reload()
  }
  await p.waitForSelector('[data-subjects]')
  // Another tab of the same browser
  const secondTab = async () => {
    const q = await context.newPage()
    q.on('pageerror', (e) => errors.push(e.message))
    await q.goto(ORIGIN + '/')
    await q.waitForSelector('[data-subjects]')
    return q
  }
  return { p, context, requests, errors, gate, secondTab }
}

// --- reading the page ------------------------------------------------------
const tabs = (p) => p.locator('[data-subjects] [role=tab]').evaluateAll((all) => all.map((t) => ({ name: t.textContent.trim(), on: t.getAttribute('aria-selected') === 'true', id: t.dataset.subject, disabled: t.disabled })))
const activeName = async (p) => ((await tabs(p)).find((t) => t.on) || {}).name
const tab = (p, name) => p.locator('[data-subjects] [role=tab]', { hasText: new RegExp(`^${name}$`) })
const barButton = (p, label) => p.locator('[data-subjects] button', { hasText: new RegExp(`^${label}$`) })
const photos = (p) => p.locator('[data-prompt-panel] img').evaluateAll((all) => all.map((i) => i.alt))
const moduleTexts = (p) => p.locator('[data-prompt-panel] textarea').evaluateAll((all) => all.map((t) => t.value))
const mode = (p, label) => p.locator('[data-prompt-panel] button', { hasText: new RegExp(`^${label}$`) }).first().click()
const header = (p) => p.locator('main header p').first().innerText()
const stored = (p) => p.evaluate(() => Object.fromEntries(Object.keys(localStorage).map((k) => [k, localStorage.getItem(k)])))
// The names of the photos kept under a slot (IndexedDB)
const slot = (p, name) => p.evaluate((name) => new Promise((resolve) => {
  const open = indexedDB.open('nbr-refs')
  open.onsuccess = () => {
    const db = open.result
    if (!db.objectStoreNames.contains('refs')) return resolve([])
    const get = db.transaction('refs').objectStore('refs').get(name)
    get.onsuccess = () => resolve((get.result || []).map((r) => r.name))
    get.onerror = () => resolve(['?'])
  }
  open.onerror = () => resolve(['?'])
}), name)
const addPhoto = (p, name, buffer) => p.locator('[data-prompt-panel] input[type=file]').setInputFiles({ name, mimeType: 'image/png', buffer })
const waitPhotos = (p, names) => p.waitForFunction((names) => [...document.querySelectorAll('[data-prompt-panel] img')].map((i) => i.alt).join('|') === names, names.join('|'), { timeout: 15000 })
const newSubject = async (p, name, how = 'Start empty') => {
  await barButton(p, '\\+ New subject').click()
  await p.locator('[data-subject-form=new] input').fill(name)
  await p.locator('[data-subject-form=new] button', { hasText: how }).click()
}
const generate = async (p, requests) => {
  const before = requests.length
  await p.click('main button:has-text("Generate 1 image")')
  await p.waitForFunction(() => ![...document.querySelectorAll('main button')].some((b) => b.textContent.trim() === 'Stop'), null, { timeout: 60000 })
  return requests[before] || { body: {} }
}
const sentText = (request) => (request.body.contents || []).flatMap((c) => c.parts || []).map((part) => part.text || '').join('\n')
const sentPhotos = (request) => (request.body.contents || []).flatMap((c) => c.parts || []).filter((part) => part.inlineData).map((part) => part.inlineData.data)
// (a change is stored after half a second, and pushed to the cloud a good second later)
const settled = async (cloud) => {
  await sleep(2600)
  for (let i = 0; i < 40 && cloud.busy; i++) await sleep(250)
}

;(async () => {
  const browser = await chromium.launch()
  // Three plain pictures, told apart by their colour
  const painter = await browser.newPage()
  const paint = (colour) => painter.evaluate(async (colour) => {
    const c = new OffscreenCanvas(320, 320); const x = c.getContext('2d')
    x.fillStyle = colour; x.fillRect(0, 0, 320, 320); x.fillStyle = '#222'; x.beginPath(); x.arc(160, 160, 60, 0, 7); x.fill()
    const blob = await c.convertToBlob({ type: 'image/png' })
    return new Promise((r) => { const f = new FileReader(); f.onload = () => r(f.result.split(',')[1]); f.readAsDataURL(blob) })
  }, colour)
  const [answer, abigailPng, gwenPng, gwen2Png] = [await paint('#888'), await paint('#c33'), await paint('#3c3'), await paint('#33c')]
  await painter.close()
  const buf = (b64) => Buffer.from(b64, 'base64')

  const cloud = makeCloud()

  // =========================================================================
  // 1. What was there before is the first subject
  // =========================================================================
  const a = await device(browser, cloud, answer, { seed: OLD })
  {
    const { p } = a
    await addPhoto(p, 'abigail.png', buf(abigailPng))
    await waitPhotos(p, ['abigail.png'])
    const t = await tabs(p)
    check('a browser from before shows one subject, “Abigail”, chosen', t.length === 1 && t[0].name === 'Abigail' && t[0].on, JSON.stringify(t))
    check('its prompt is the one that was there', (await moduleTexts(p)).join('|') === 'ABIGAIL-CORE|ABIGAIL-OUTFIT', (await moduleTexts(p)).join('|'))
    check('the page says whose pictures these are', /^Abigail fan-art/.test(await header(p)), await header(p))
    check('the first subject cannot be deleted (it can be renamed)', (await barButton(p, 'Delete').count()) === 0 && (await barButton(p, 'Rename').count()) === 1)
    await sleep(900)
    const s = await stored(p)
    check('nothing about subjects is stored while there is only that one', !Object.keys(s).some((k) => /subject/i.test(k)), Object.keys(s).filter((k) => /subject/i.test(k)).join(','))
    check('its photo is kept where the photos always were', (await slot(p, 'generator')).join(',') === 'abigail.png')
  }

  // =========================================================================
  // 2. A new subject has a prompt and photos of its own
  // =========================================================================
  let gwenId
  {
    const { p } = a
    await barButton(p, '\\+ New subject').click()
    await p.locator('[data-subject-form=new] button', { hasText: 'Start empty' }).click()
    check('a subject needs a name', /Give it a name/.test(await p.locator('[data-subject-form=new] [role=alert]').innerText()))
    await p.locator('[data-subject-form=new] input').fill('  abigail ')
    await p.locator('[data-subject-form=new] button', { hasText: 'Start empty' }).click()
    check('… and one that is not taken (whatever the capitals)', /already/.test(await p.locator('[data-subject-form=new] [role=alert]').innerText()) && (await tabs(p)).length === 1)
    await p.locator('[data-subject-form=new] input').fill('Gwen')
    await p.locator('[data-subject-form=new] button', { hasText: 'Start empty' }).click()
    const t = await tabs(p)
    gwenId = (t.find((x) => x.name === 'Gwen') || {}).id
    check('“Gwen” is made and chosen', t.map((x) => x.name).join(',') === 'Abigail,Gwen' && (await activeName(p)) === 'Gwen' && /^[a-z0-9]{8}$/.test(gwenId || ''), JSON.stringify(t))
    const texts = await moduleTexts(p)
    check('she starts with empty modules and no photos', texts.length >= 6 && texts.every((x) => x === '') && (await photos(p)).length === 0, `${texts.length} boxes, ${(await photos(p)).length} photos`)
    check('the page names her', /^Gwen fan-art/.test(await header(p)))
    check('a subject other than the first can be deleted', (await barButton(p, 'Delete').count()) === 1)

    await p.locator('[data-prompt-panel] textarea').nth(1).fill('GWEN-CORE')
    await mode(p, 'Simple')
    const plain = p.locator('[data-prompt-panel] textarea').first()
    check('her plain prompt is empty, and asks for her by name', (await plain.inputValue()) === '' && /Gwen artwork/.test(await plain.getAttribute('placeholder')), await plain.getAttribute('placeholder'))
    await plain.fill('gwen plain prompt')
    await mode(p, 'Modular')
    await addPhoto(p, 'gwen.png', buf(gwenPng))
    await waitPhotos(p, ['gwen.png'])

    await tab(p, 'Abigail').click()
    await waitPhotos(p, ['abigail.png'])
    check('back on Abigail: her modules, her photo', (await moduleTexts(p)).join('|') === 'ABIGAIL-CORE|ABIGAIL-OUTFIT' && (await photos(p)).join(',') === 'abigail.png', (await moduleTexts(p)).join('|'))
    await mode(p, 'Simple')
    check('… and her plain prompt', (await p.locator('[data-prompt-panel] textarea').first().inputValue()) === 'abigail plain prompt')
    await mode(p, 'Modular')
    await tab(p, 'Gwen').click()
    await waitPhotos(p, ['gwen.png'])
    const back = await moduleTexts(p)
    check('on Gwen again: her modules, her photo', back.filter(Boolean).join('|') === 'GWEN-CORE' && (await photos(p)).join(',') === 'gwen.png', back.join('|'))

    // A photo added a moment before switching is written under its own subject
    await addPhoto(p, 'gwen2.png', buf(gwen2Png))
    await waitPhotos(p, ['gwen.png', 'gwen2.png'])
    await tab(p, 'Abigail').click()
    await waitPhotos(p, ['abigail.png'])
    await sleep(900)
    const [main, hers] = [await slot(p, 'generator'), await slot(p, `generator_${gwenId}`)]
    check('a photo added just before switching is kept for the subject it was added to', hers.join(',') === 'gwen.png,gwen2.png' && main.join(',') === 'abigail.png', `generator: ${main} · generator_${gwenId}: ${hers}`)
    // … and typing just before switching
    await tab(p, 'Gwen').click()
    await waitPhotos(p, ['gwen.png', 'gwen2.png'])
    await p.locator('[data-prompt-panel] textarea').nth(2).fill('GWEN-HAIR')
    await tab(p, 'Abigail').click()
    await sleep(900)
    const s = await stored(p)
    check('what was typed just before switching is stored for the subject it was typed for', (s[`nbr.subject.${gwenId}.promptModules.v1`] || '').includes('GWEN-HAIR') && !s['nbr.promptModules.v1'].includes('GWEN'), '')
    check('Gwen’s plain prompt is stored as hers; the first subject’s stays in the settings', s[`nbr.subject.${gwenId}.prompt.v1`] === 'gwen plain prompt' && JSON.parse(s['nbr.settings.v1']).prompt === 'abigail plain prompt', s[`nbr.subject.${gwenId}.prompt.v1`])
    const meta = JSON.parse(s[`nbr.subject.${gwenId}.meta.v1`] || '{}')
    check('each subject has an entry of its own (no list that one device could write over another’s)', meta.name === 'Gwen' && meta.created > 0 && !Object.keys(s).some((k) => /subjects/.test(k)) && !s['nbr.subject.main.meta.v1'], JSON.stringify(meta))
  }

  // =========================================================================
  // 3. A run sends the chosen subject's prompt and photos
  // =========================================================================
  {
    const { p, requests, gate } = a
    await tab(p, 'Gwen').click()
    await waitPhotos(p, ['gwen.png', 'gwen2.png'])
    let release
    gate.hold = new Promise((r) => { release = r })
    const before = requests.length
    await p.click('main button:has-text("Generate 1 image")')
    await p.waitForFunction(() => [...document.querySelectorAll('main button')].some((b) => b.textContent.trim() === 'Stop'))
    check('the subject cannot be switched in the middle of a run', (await tabs(p)).every((t) => t.disabled) && (await barButton(p, '\\+ New subject').isDisabled()))
    gate.hold = null; release()
    await p.waitForFunction(() => ![...document.querySelectorAll('main button')].some((b) => b.textContent.trim() === 'Stop'), null, { timeout: 60000 })
    const forGwen = requests[before] || { body: {} }
    check('a run on Gwen sends her prompt', /GWEN-CORE/.test(sentText(forGwen)) && /GWEN-HAIR/.test(sentText(forGwen)) && !/ABIGAIL/.test(sentText(forGwen)), sentText(forGwen).slice(0, 120))
    check('… and her two photos, as the bytes they are', sentPhotos(forGwen).join('|') === [gwenPng, gwen2Png].join('|'), `${sentPhotos(forGwen).length} photos`)
    await mode(p, 'Simple')
    const plainRun = await generate(p, requests)
    check('in Simple mode it sends her plain prompt', sentText(plainRun).includes('gwen plain prompt') && !sentText(plainRun).includes('abigail'), sentText(plainRun).slice(0, 120))
    await mode(p, 'Modular')
    await tab(p, 'Abigail').click()
    await waitPhotos(p, ['abigail.png'])
    const forAbigail = await generate(p, requests)
    check('a run on Abigail sends hers', /ABIGAIL-CORE/.test(sentText(forAbigail)) && /ABIGAIL-OUTFIT/.test(sentText(forAbigail)) && !/GWEN/.test(sentText(forAbigail)) && sentPhotos(forAbigail).join('|') === abigailPng, sentText(forAbigail).slice(0, 120))
  }

  // =========================================================================
  // 4. After a reload; the cloud; another device
  // =========================================================================
  {
    const { p } = a
    await tab(p, 'Gwen').click()
    await sleep(3200)
    await p.reload()
    await p.waitForSelector('[data-subjects]')
    await waitPhotos(p, ['gwen.png', 'gwen2.png'])
    check('after a reload the page is on the subject it was on, with everything of hers', (await activeName(p)) === 'Gwen' && (await moduleTexts(p)).filter(Boolean).join('|') === 'GWEN-CORE|GWEN-HAIR', (await moduleTexts(p)).filter(Boolean).join('|'))
    await sleep(3200)
    const names = Object.keys(cloud.keys)
    const want = [`nbr.subject.${gwenId}.meta.v1`, `nbr.subject.${gwenId}.promptModules.v1`, `nbr.subject.${gwenId}.prompt.v1`, 'refs:generator', `refs:generator_${gwenId}`, 'nbr.promptModules.v1', 'nbr.settings.v1']
    check('the cloud sync holds the list, each subject’s prompt and each subject’s photos', want.every((n) => cloud.keys[n] && cloud.keys[n].value !== null), want.filter((n) => !cloud.keys[n]).join(','))
    check('… under names the server takes', cloud.badNames.length === 0, cloud.badNames.join(','))
    const hers = JSON.parse(cloud.keys[`refs:generator_${gwenId}`]?.value || '[]')
    check('her photos are in the cloud as the bytes they are', hers.length === 2 && hers.every((r) => cloud.blobs[r.id]) && cloud.blobs[hers[0].id].bytes.equals(buf(gwenPng)), `${hers.length} listed`)
    const everything = cloud.pushes.join('\n') + JSON.stringify(cloud.keys)
    check('no API key went to the cloud, nor which subject this browser is on', !everything.includes(SECRET) && !names.some((n) => /api.?key/i.test(n) || /active/.test(n)), names.filter((n) => /key|active/i.test(n)).join(','))
  }
  const b = await device(browser, cloud, answer)
  {
    const { p } = b
    const t = await tabs(p)
    check('another device shows both subjects, and starts on the first', t.map((x) => x.name).join(',') === 'Abigail,Gwen' && (await activeName(p)) === 'Abigail', JSON.stringify(t))
    await waitPhotos(p, ['abigail.png'])
    check('with Abigail’s prompt and photo', (await moduleTexts(p)).join('|') === 'ABIGAIL-CORE|ABIGAIL-OUTFIT')
    await tab(p, 'Gwen').click()
    await waitPhotos(p, ['gwen.png', 'gwen2.png'])
    check('… and Gwen’s prompt and both her photos', (await moduleTexts(p)).filter(Boolean).join('|') === 'GWEN-CORE|GWEN-HAIR', (await moduleTexts(p)).filter(Boolean).join('|'))
    await mode(p, 'Simple')
    check('… and her plain prompt', (await p.locator('[data-prompt-panel] textarea').first().inputValue()) === 'gwen plain prompt')
    await mode(p, 'Modular')
    const sent = await generate(p, b.requests).catch(() => ({ body: {} }))
    check('(no key on that device: nothing can be run there, and nothing was)', b.requests.length === 0 && sentText(sent) === '')

    // A rename there reaches the first device
    await barButton(p, 'Rename').click()
    await p.locator('[data-subject-form=rename] input').fill('Gwen Stacy')
    await p.locator('[data-subject-form=rename] button', { hasText: 'Rename' }).click()
    check('a subject is renamed', (await activeName(p)) === 'Gwen Stacy' && /^Gwen Stacy fan-art/.test(await header(p)))
    await sleep(3200)
    await a.p.reload()
    await a.p.waitForSelector('[data-subjects]')
    check('the new name shows on the first device, still on that subject', (await activeName(a.p)) === 'Gwen Stacy', JSON.stringify(await tabs(a.p)))
    check('no errors on the second device', b.errors.length === 0, b.errors.join(' | '))
    await b.context.close()
  }

  // =========================================================================
  // 5. Copying a prompt, renaming, deleting
  // =========================================================================
  {
    const { p } = a
    await waitPhotos(p, ['gwen.png', 'gwen2.png'])
    await newSubject(p, 'Mary', 'Copy')
    let t = await tabs(p)
    const maryId = (t.find((x) => x.name === 'Mary') || {}).id
    check('a subject made as a copy has the other’s modules, and no photos', (await activeName(p)) === 'Mary' && (await moduleTexts(p)).filter(Boolean).join('|') === 'GWEN-CORE|GWEN-HAIR' && (await photos(p)).length === 0, (await moduleTexts(p)).filter(Boolean).join('|'))
    await mode(p, 'Simple')
    check('… and its plain prompt', (await p.locator('[data-prompt-panel] textarea').first().inputValue()) === 'gwen plain prompt')
    await mode(p, 'Modular')
    await p.locator('[data-prompt-panel] textarea').nth(1).fill('MARY-CORE')
    await tab(p, 'Gwen Stacy').click()
    await waitPhotos(p, ['gwen.png', 'gwen2.png'])
    check('changing the copy leaves the one it was copied from alone', (await moduleTexts(p)).filter(Boolean).join('|') === 'GWEN-CORE|GWEN-HAIR')

    await tab(p, 'Abigail').click()
    await waitPhotos(p, ['abigail.png'])
    await newSubject(p, 'Annabeth', 'Copy')
    check('a copy of the first subject has its modules, with the saved variant', (await moduleTexts(p)).join('|') === 'ABIGAIL-CORE|ABIGAIL-OUTFIT', (await moduleTexts(p)).join('|'))
    await mode(p, 'Simple')
    check('… and its plain prompt (the one in the settings)', (await p.locator('[data-prompt-panel] textarea').first().inputValue()) === 'abigail plain prompt')
    await p.locator('[data-prompt-panel] textarea').first().fill('annabeth plain prompt')
    await sleep(900)
    let s = await stored(p)
    const annabethId = ((await tabs(p)).find((x) => x.name === 'Annabeth') || {}).id
    const copied = JSON.parse(s[`nbr.subject.${annabethId}.promptModules.v1`] || '{"modules":[]}').modules
    check('the copy’s modules and variants are entries of their own', copied.length === 2 && copied[0].id !== 'm1' && copied[0].variants[0].text === 'ABIGAIL-CORE' && copied[0].variants[0].id !== 'v1' && copied[0].activeVariantId === copied[0].variants[0].id, JSON.stringify(copied[0] || {}).slice(0, 160))
    check('typing its plain prompt does not change the first subject’s', JSON.parse(s['nbr.settings.v1']).prompt === 'abigail plain prompt' && s[`nbr.subject.${annabethId}.prompt.v1`] === 'annabeth plain prompt')

    // Rename: not to a name that is taken
    await barButton(p, 'Rename').click()
    await p.locator('[data-subject-form=rename] input').fill('mary')
    await p.locator('[data-subject-form=rename] button', { hasText: 'Rename' }).click()
    check('a subject is not renamed to a name that is taken', /already/.test(await p.locator('[data-subject-form=rename] [role=alert]').innerText()) && (await activeName(p)) === 'Annabeth')
    await p.keyboard.press('Escape')

    // Delete: asked first, and only the one subject goes
    await addPhoto(p, 'annabeth.png', buf(gwen2Png))
    await waitPhotos(p, ['annabeth.png'])
    await sleep(900)
    await barButton(p, 'Delete').click()
    await p.locator('[role=alertdialog] button', { hasText: 'Keep it' }).click()
    check('a deletion is asked about first, and can be called off', (await activeName(p)) === 'Annabeth' && (await p.locator('[role=alertdialog]').count()) === 0)
    await barButton(p, 'Delete').click()
    await p.locator('[role=alertdialog] button', { hasText: /^Delete Annabeth$/ }).click()
    await waitPhotos(p, ['abigail.png'])
    t = await tabs(p)
    check('deleted: the subject is gone and the page is on the first one', t.map((x) => x.name).join(',') === 'Abigail,Gwen Stacy,Mary' && (await activeName(p)) === 'Abigail', JSON.stringify(t))
    await sleep(3200)
    s = await stored(p)
const left = Object.keys(s).filter((k) => k.includes(annabethId))
    check('its prompt and photos are gone from this browser (a mark that it was deleted stays); the others’ are not', left.join(',') === `nbr.subject.${annabethId}.meta.v1` && Boolean(JSON.parse(s[left[0]]).removed) && (await slot(p, `generator_${annabethId}`)).length === 0 && (await slot(p, `generator_${gwenId}`)).length === 2 && (await slot(p, 'generator')).join(',') === 'abigail.png' && Boolean(s[`nbr.subject.${maryId}.promptModules.v1`]))
    const gone = [`nbr.subject.${annabethId}.promptModules.v1`, `nbr.subject.${annabethId}.prompt.v1`].every((n) => !cloud.keys[n] || cloud.keys[n].value === null) && ['[]', null, undefined].includes(cloud.keys[`refs:generator_${annabethId}`]?.value)
    const marked = JSON.parse(cloud.keys[`nbr.subject.${annabethId}.meta.v1`]?.value || '{}')
    check('… and from the cloud, which has the mark', gone && Boolean(marked.removed), JSON.stringify(marked))
    check('the first subject still has no Delete', (await barButton(p, 'Delete').count()) === 0)
    check('no errors on the first device', a.errors.length === 0, a.errors.join(' | '))
    check('the server was given no name it refuses', cloud.badNames.length === 0, cloud.badNames.join(','))
    await a.context.close()
  }

  // =========================================================================
  // 5b. Two tabs of one browser; two devices at once; the edit studio
  // =========================================================================
  {
    const one = await device(browser, null, answer, { seed: OLD })
    const { p } = one
    const q = await one.secondTab()
    await newSubject(p, 'Gwen')
    await p.locator('[data-prompt-panel] textarea').nth(1).fill('GWEN-CORE')
    await addPhoto(p, 'gwen.png', buf(gwenPng))
    await waitPhotos(p, ['gwen.png'])
    await q.waitForFunction(() => document.querySelectorAll('[data-subjects] [role=tab]').length === 2, null, { timeout: 10000 }).catch(() => undefined)
    check('a subject made in one tab shows in the other tab, which stays where it was', (await tabs(q)).map((x) => x.name).join(',') === 'Abigail,Gwen' && (await activeName(q)) === 'Abigail', JSON.stringify(await tabs(q)))
    await newSubject(q, 'Peter')
    await q.locator('[data-subjects] button', { hasText: /^Rename$/ }).click()
    await q.locator('[data-subject-form=rename] input').fill('Peter Parker')
    await q.locator('[data-subject-form=rename] button', { hasText: 'Rename' }).click()
    await p.waitForFunction(() => document.querySelectorAll('[data-subjects] [role=tab]').length === 3, null, { timeout: 10000 }).catch(() => undefined)
    await sleep(900)
    check('a subject made (and renamed) in the second tab does not take the first tab’s away', (await tabs(p)).map((x) => x.name).join(',') === 'Abigail,Gwen,Peter Parker' && (await activeName(p)) === 'Gwen' && (await tabs(q)).map((x) => x.name).join(',') === 'Abigail,Gwen,Peter Parker', JSON.stringify(await tabs(p)))
    await p.reload()
    await p.waitForSelector('[data-subjects]')
    await waitPhotos(p, ['gwen.png'])
    check('… and after a reload each tab is on its own subject, with everything there', (await activeName(p)) === 'Gwen' && (await moduleTexts(p)).filter(Boolean).join('|') === 'GWEN-CORE' && (await activeName(q)) === 'Peter Parker', `${await activeName(p)} / ${await activeName(q)}`)

    // The second tab goes to Gwen; the first deletes her
    const gwen = ((await tabs(p)).find((x) => x.name === 'Gwen') || {}).id
    await tab(q, 'Gwen').click()
    await waitPhotos(q, ['gwen.png'])
    await barButton(p, 'Delete').click()
    await p.locator('[role=alertdialog] button', { hasText: /^Delete Gwen$/ }).click()
    await q.waitForFunction(() => document.querySelectorAll('[data-subjects] [role=tab]').length === 2, null, { timeout: 10000 }).catch(() => undefined)
    await sleep(1200)
    const s = await stored(q)
    check('a subject deleted in one tab is gone from the other, which moves to the first subject and writes nothing back', (await tabs(q)).map((x) => x.name).join(',') === 'Abigail,Peter Parker' && (await activeName(q)) === 'Abigail' && !s[`nbr.subject.${gwen}.promptModules.v1`] && (await slot(q, `generator_${gwen}`)).length === 0, JSON.stringify(await tabs(q)))

    // A photo added and the subject deleted at once: the photo does not come back
    await tab(p, 'Peter Parker').click()
    const peter = ((await tabs(p)).find((x) => x.name === 'Peter Parker') || {}).id
    await addPhoto(p, 'peter.png', buf(gwen2Png))
    await waitPhotos(p, ['peter.png'])
    await barButton(p, 'Delete').click()
    await p.locator('[role=alertdialog] button', { hasText: /^Delete Peter Parker$/ }).click()
    await sleep(1200)
    check('a subject deleted a moment after a photo was added takes the photo with it', (await slot(p, `generator_${peter}`)).length === 0 && (await tabs(p)).length === 1, (await slot(p, `generator_${peter}`)).join(','))

    // A form that was open when a run starts is closed, not left to act on
    await newSubject(p, 'Gwen')
    await p.locator('[data-prompt-panel] textarea').nth(1).fill('GWEN-CORE')
    await addPhoto(p, 'gwen.png', buf(gwenPng))
    await waitPhotos(p, ['gwen.png'])
    await barButton(p, 'Delete').click()
    let release
    one.gate.hold = new Promise((r) => { release = r })
    await p.click('main button:has-text("Generate 1 image")')
    await p.waitForFunction(() => [...document.querySelectorAll('main button')].some((b) => b.textContent.trim() === 'Stop'))
    check('a question that was open when a run started is closed for the run', (await p.locator('[role=alertdialog]').count()) === 0 && (await p.locator('[data-subject-form]').count()) === 0)
    one.gate.hold = null; release()
    await p.waitForFunction(() => ![...document.querySelectorAll('main button')].some((b) => b.textContent.trim() === 'Stop'), null, { timeout: 60000 })
    check('… and the subject is still there after it', (await activeName(p)) === 'Gwen' && (await p.locator('[role=alertdialog]').count()) === 0)

    // A picture of hers is saved under her name
    const [download] = await Promise.all([p.waitForEvent('download'), p.locator('main button[title^="Download"]').first().click()])
    check('a picture made for Gwen is saved under her name', /^gwen-/.test(download.suggestedFilename()), download.suggestedFilename())

    // The edit studio: its reference photos are named, and a retry sends the ones the edit was made with
    await p.locator('button:has-text("✏️ Edit")').first().click()
    await p.waitForSelector('[role=dialog] svg')
    check('under the edit studio the subject cannot be switched', (await tabs(p)).every((t) => t.disabled))
    const box = p.locator('[role=dialog] label', { hasText: 'reference photos' })
    check('the studio says whose reference photos it would send', /Gwen’s reference photos \(1\)/.test(await box.innerText()), await box.innerText())
    await box.locator('input').check()
    await p.locator('[role=dialog] textarea').last().fill('keep her face like @1')
    one.gate.refuse = true
    await p.click('[role=dialog] button:has-text("Apply edit")')
    await p.waitForSelector('[role=dialog] button:has-text("Try this edit again")', { timeout: 60000 })
    const first = one.requests[one.requests.length - 1]
    check('an edit with reference photos sends Gwen’s', sentPhotos(first).includes(gwenPng) && !sentPhotos(first).includes(abigailPng), `${sentPhotos(first).length} pictures`)
    await p.keyboard.press('Escape')
    await p.waitForSelector('[role=dialog]', { state: 'detached' })
    await tab(p, 'Abigail').click()
    await addPhoto(p, 'abigail.png', buf(abigailPng))
    await waitPhotos(p, ['abigail.png'])
    await p.locator('button:has-text("✏️ Edit")').first().click()
    await p.waitForSelector('[role=dialog] button:has-text("Try this edit again")')
    one.gate.refuse = false
    const before = one.requests.length
    await p.click('[role=dialog] button:has-text("Try this edit again")')
    await p.waitForFunction(() => /Done in|Done on/.test(document.querySelector('[role=dialog]').innerText), null, { timeout: 60000 })
    const again = one.requests[before] || { body: {} }
    check('tried again from another subject’s tab, it still sends Gwen’s photo, not the other subject’s', sentPhotos(again).includes(gwenPng) && !sentPhotos(again).includes(abigailPng), `${sentPhotos(again).length} pictures`)
    check('… while a new edit there would send that tab’s', /Abigail’s reference photos \(1\)/.test(await p.locator('[role=dialog] label', { hasText: 'reference photos' }).innerText()))
    await p.keyboard.press('Escape')
    await p.waitForSelector('[role=dialog]', { state: 'detached' })
    const [edited] = await Promise.all([p.waitForEvent('download'), p.locator('main button[title^="Download"]').first().click()])
    check('the edited picture is saved under Gwen’s name as well', /^gwen-.*edit/.test(edited.suggestedFilename()), edited.suggestedFilename())
    check('no errors in the two tabs', one.errors.length === 0, one.errors.join(' | '))
    await one.context.close()
  }
  {
    // Two devices, both open, each makes a subject: no question about which wins, and both stay
    const shared = makeCloud()
    const first = await device(browser, shared, answer, { seed: OLD })
    await sleep(3000)
    const second = await device(browser, shared, answer)
    await newSubject(first.p, 'Gwen')
    await first.p.locator('[data-prompt-panel] textarea').nth(1).fill('GWEN-CORE')
    await addPhoto(first.p, 'gwen.png', buf(gwenPng))
    await waitPhotos(first.p, ['gwen.png'])
    await sleep(3200)
    await newSubject(second.p, 'Mary')
    await second.p.locator('[data-prompt-panel] textarea').nth(1).fill('MARY-CORE')
    await addPhoto(second.p, 'mary.png', buf(gwen2Png))
    await waitPhotos(second.p, ['mary.png'])
    await sleep(3200)
    const asked = await second.p.locator('text=Which version should win').count()
    check('two devices that each made a subject are not asked which one wins', asked === 0 && shared.badNames.length === 0, `${asked} questions`)
    await first.p.reload(); await first.p.waitForSelector('[data-subjects]')
    await second.p.reload(); await second.p.waitForSelector('[data-subjects]')
    const [t1, t2] = [await tabs(first.p), await tabs(second.p)]
    check('after a reload both devices have both subjects', t1.map((x) => x.name).join(',') === 'Abigail,Gwen,Mary' && t2.map((x) => x.name).join(',') === 'Abigail,Gwen,Mary', `${t1.map((x) => x.name)} / ${t2.map((x) => x.name)}`)
    await tab(first.p, 'Mary').click()
    await waitPhotos(first.p, ['mary.png'])
    check('… each with the other’s prompt and photo', (await moduleTexts(first.p)).filter(Boolean).join('|') === 'MARY-CORE')
    // A deletion on one reaches the other, whatever is left of it there
    await barButton(first.p, 'Delete').click()
    await first.p.locator('[role=alertdialog] button', { hasText: /^Delete Mary$/ }).click()
    await sleep(3200)
    await second.p.reload(); await second.p.waitForSelector('[data-subjects]')
    await sleep(1500)
    const mary = t2.find((x) => x.name === 'Mary').id
    const s2 = await stored(second.p)
    check('a subject deleted on one device is gone on the other after a reload, prompt and photos', (await tabs(second.p)).map((x) => x.name).join(',') === 'Abigail,Gwen' && !s2[`nbr.subject.${mary}.promptModules.v1`] && (await slot(second.p, `generator_${mary}`)).length === 0, JSON.stringify(await tabs(second.p)))
    check('no errors on the two devices', first.errors.length + second.errors.length === 0, [...first.errors, ...second.errors].join(' | '))
    await first.context.close(); await second.context.close()
  }

  // =========================================================================
  // 5c. What a second review found
  // =========================================================================
  {
    // Opening the deployment, and looking at the tabs, stores and sends nothing new
    const cloud = makeCloud()
    const { p, errors, context } = await device(browser, cloud, answer, { seed: OLD })
    await sleep(3200)
    await tab(p, 'Abigail').click()
    await barButton(p, 'Rename').click()
    await p.locator('[data-subject-form=rename] button[type=submit]').click()
    await sleep(3200)
    const s = await stored(p)
    const sent = Object.keys(cloud.keys)
    check('a browser that only opens the deployment sends no photo list and stores nothing about subjects', !sent.includes('refs:generator') && !sent.some((k) => /subject/.test(k)) && !Object.keys(s).some((k) => /subject/.test(k)) && (await p.evaluate(() => sessionStorage.getItem('nbrdevice.subject.active.v1'))) === null, `${sent.filter((k) => /refs|subject/.test(k))} / ${Object.keys(s).filter((k) => /subject/.test(k))}`)
    // … and a device whose photo never reached the cloud keeps it when it opens after that
    const other = await device(browser, null, answer, { seed: OLD })
    await addPhoto(other.p, 'abigail.png', buf(gwenPng))
    await waitPhotos(other.p, ['abigail.png'])
    await sleep(1200)
    await other.context.route(ORIGIN + '/api/**', (route) => answerCloud(cloud, route))
    await other.p.reload(); await other.p.waitForSelector('[data-subjects]')
    await waitPhotos(other.p, ['abigail.png']).catch(() => undefined)
    await sleep(3200)
    check('a photo that never reached the cloud is kept, and goes up, when the device opens after another one did', (await photos(other.p)).join(',') === 'abigail.png' && JSON.parse(cloud.keys['refs:generator']?.value || '[]').length === 1 && Object.keys(cloud.blobs).length === 1, `${await photos(other.p)} / ${cloud.keys['refs:generator']?.value}`)
    check('no errors on opening', errors.length + other.errors.length === 0, [...errors, ...other.errors].join(' | '))
    await context.close(); await other.context.close()
  }
  {
    // Two tabs: the prompt written in one is what the other shows, and a form open on a subject that goes is closed
    const one = await device(browser, null, answer, { seed: OLD })
    const { p } = one
    const q = await one.secondTab()
    await newSubject(p, 'Gwen')
    await p.locator('[data-prompt-panel] textarea').nth(1).fill('GWEN-CORE')
    await sleep(1200)
    await tab(q, 'Gwen').click()
    await q.waitForFunction(() => [...document.querySelectorAll('[data-prompt-panel] textarea')].some((t) => t.value === 'GWEN-CORE'), null, { timeout: 8000 }).catch(() => undefined)
    check('the other tab shows a subject with the prompt written since it was made', (await moduleTexts(q)).filter(Boolean).join('|') === 'GWEN-CORE', (await moduleTexts(q)).filter(Boolean).join('|'))
    await q.locator('[data-prompt-panel] textarea').nth(2).fill('ADDED-IN-TAB-2')
    await sleep(1200)
    await p.reload(); await p.waitForSelector('[data-subjects]')
    check('… so that what is written there next is added to it, not put in its place', (await moduleTexts(p)).filter(Boolean).join('|') === 'GWEN-CORE|ADDED-IN-TAB-2', (await moduleTexts(p)).filter(Boolean).join('|'))
    await barButton(q, 'Rename').click()
    await q.locator('[data-subject-form=rename] input').fill('Gwendolyn')
    await barButton(p, 'Delete').click()
    await p.locator('[role=alertdialog] button', { hasText: /^Delete Gwen$/ }).click()
    await q.waitForFunction(() => document.querySelectorAll('[data-subjects] [role=tab]').length === 1, null, { timeout: 8000 }).catch(() => undefined)
    const open = await q.locator('[data-subject-form]').count()
    check('a rename form open on a subject another tab deletes is closed, and renames nothing', open === 0 && (await tabs(q)).map((x) => x.name).join(',') === 'Abigail' && !(await stored(q))['nbr.subject.main.meta.v1'], `${open} forms, ${JSON.stringify(await tabs(q))}`)
    check('no errors in the two tabs', one.errors.length === 0, one.errors.join(' | '))
    await one.context.close()
  }
  {
    // Two devices: one deletes a subject, the other renames it — whichever answer, the subject is whole
    const shared = makeCloud()
    const first = await device(browser, shared, answer, { seed: OLD })
    await newSubject(first.p, 'Gwen')
    await first.p.locator('[data-prompt-panel] textarea').nth(1).fill('GWEN-CORE')
    await addPhoto(first.p, 'gwen.png', buf(gwenPng))
    await waitPhotos(first.p, ['gwen.png'])
    await sleep(3500)
    const second = await device(browser, shared, answer)
    await tab(second.p, 'Gwen').click()
    await waitPhotos(second.p, ['gwen.png'])
    const gwen = (await tabs(second.p)).find((x) => x.name === 'Gwen').id
    await barButton(first.p, 'Delete').click()
    await first.p.locator('[role=alertdialog] button', { hasText: /^Delete Gwen$/ }).click()
    await sleep(3500)
    // (the deployment lets go of photos that no list names any more)
    shared.blobs = {}
    await barButton(second.p, 'Rename').click()
    await second.p.locator('[data-subject-form=rename] input').fill('Gwen Stacy')
    await second.p.locator('[data-subject-form=rename] button[type=submit]').click()
    await second.p.locator('button', { hasText: /^Keep this one$/ }).click({ timeout: 15000 })
    await sleep(4000)
    const kept = { meta: shared.keys[`nbr.subject.${gwen}.meta.v1`]?.value, modules: shared.keys[`nbr.subject.${gwen}.promptModules.v1`]?.value || '', refs: JSON.parse(shared.keys[`refs:generator_${gwen}`]?.value || '[]') }
    check('deleted there, renamed here, “Keep this one”: the cloud has the subject whole — name, prompt, photo', /Gwen Stacy/.test(kept.meta) && kept.modules.includes('GWEN-CORE') && kept.refs.length === 1 && Object.keys(shared.blobs).length === 1, `${kept.meta} / ${kept.modules.length} chars / ${kept.refs.length} photos / ${Object.keys(shared.blobs).length} stored`)
    await second.p.reload(); await second.p.waitForSelector('[data-subjects]')
    await first.p.reload(); await first.p.waitForSelector('[data-subjects]')
    await tab(first.p, 'Gwen Stacy').click().catch(() => undefined)
    await waitPhotos(first.p, ['gwen.png']).catch(() => undefined)
    check('… and both devices show it so after a reload', (await activeName(second.p)) === 'Gwen Stacy' && (await photos(second.p)).join(',') === 'gwen.png' && (await moduleTexts(second.p)).filter(Boolean).join('|') === 'GWEN-CORE' && (await photos(first.p)).join(',') === 'gwen.png' && (await moduleTexts(first.p)).filter(Boolean).join('|') === 'GWEN-CORE', `${await activeName(second.p)} ${await photos(second.p)} / ${await activeName(first.p)} ${await photos(first.p)}`)
    // The other way round: renamed there, deleted here, and the cloud's version is taken
    await barButton(first.p, 'Rename').click()
    await first.p.locator('[data-subject-form=rename] input').fill('Gwendolyn')
    await first.p.locator('[data-subject-form=rename] button[type=submit]').click()
    await sleep(3500)
    await barButton(second.p, 'Delete').click()
    await second.p.locator('[role=alertdialog] button', { hasText: /^Delete Gwen Stacy$/ }).click()
    await second.p.locator('button', { hasText: /^Use the cloud version$/ }).click({ timeout: 15000 })
    await second.p.waitForFunction(() => [...document.querySelectorAll('[data-subjects] [role=tab]')].some((t) => t.textContent.trim() === 'Gwendolyn'), null, { timeout: 15000 }).catch(() => undefined)
    await tab(second.p, 'Gwendolyn').click().catch(() => undefined)
    await waitPhotos(second.p, ['gwen.png']).catch(() => undefined)
    await sleep(3500)
    const after = { modules: shared.keys[`nbr.subject.${gwen}.promptModules.v1`]?.value || '', refs: JSON.parse(shared.keys[`refs:generator_${gwen}`]?.value || '[]') }
    check('renamed there, deleted here, “Use the cloud version”: the subject is back whole here, and stays whole in the cloud', (await photos(second.p)).join(',') === 'gwen.png' && (await moduleTexts(second.p)).filter(Boolean).join('|') === 'GWEN-CORE' && after.modules.includes('GWEN-CORE') && after.refs.length === 1, `${await photos(second.p)} / ${(await moduleTexts(second.p)).filter(Boolean)} / cloud ${after.modules.length} chars, ${after.refs.length} photos`)
    check('no errors, and no name the deployment would refuse', first.errors.length + second.errors.length === 0 && shared.badNames.length === 0, [...first.errors, ...second.errors, ...shared.badNames].join(' | '))
    await first.context.close(); await second.context.close()
  }
  {
    // More to send than the deployment takes at once: it goes up in parts
    const cloud = makeCloud()
    const many = { ...OLD }
    for (let i = 0; i < 70; i++) {
      const id = `b${String(i).padStart(7, '0')}`
      many[`nbr.subject.${id}.meta.v1`] = JSON.stringify({ name: `Subject ${i}`, created: 1000 + i })
      many[`nbr.subject.${id}.promptModules.v1`] = JSON.stringify({ mode: 'simple', modules: [] })
    }
    const { p, errors, context } = await device(browser, cloud, answer, { seed: many })
    for (let i = 0; i < 40 && Object.keys(cloud.keys).filter((k) => /\.meta\.v1$/.test(k)).length < 70; i++) await sleep(500)
    const sizes = cloud.pushes.map((body) => Object.keys(JSON.parse(body).changes).length)
    check('a browser with more than 100 entries to send sends them in parts, and all arrive', Object.keys(cloud.keys).filter((k) => /\.meta\.v1$/.test(k)).length === 70 && Math.max(...sizes) <= 100 && (await tabs(p)).length === 71, `pushes of ${sizes.join(', ')}`)
    check('no errors with many subjects', errors.length === 0, errors.join(' | '))
    await context.close()
  }

  // 5d. What a third review found
  {
    // Two devices change the same subject and nobody deletes it: an answer is about what was asked, and the rest of the other device's work stays
    const shared = makeCloud()
    const first = await device(browser, shared, answer, { seed: OLD })
    await newSubject(first.p, 'Gwen')
    await first.p.locator('[data-prompt-panel] textarea').nth(1).fill('GWEN-CORE')
    await addPhoto(first.p, 'gwen.png', buf(gwenPng))
    await waitPhotos(first.p, ['gwen.png'])
    await sleep(3500)
    const second = await device(browser, shared, answer)
    await tab(second.p, 'Gwen').click()
    await waitPhotos(second.p, ['gwen.png'])
    const gwen = (await tabs(second.p)).find((x) => x.name === 'Gwen').id
    const inCloud = () => ({ meta: shared.keys[`nbr.subject.${gwen}.meta.v1`]?.value || '', modules: shared.keys[`nbr.subject.${gwen}.promptModules.v1`]?.value || '', refs: JSON.parse(shared.keys[`refs:generator_${gwen}`]?.value || '[]').map((r) => r.name) })
    await first.p.locator('[data-prompt-panel] textarea').nth(2).fill('A-NEW-WORK')
    await addPhoto(first.p, 'gwen2.png', buf(gwen2Png))
    await waitPhotos(first.p, ['gwen.png', 'gwen2.png'])
    await sleep(3500)
    const before = shared.pushes.length
    await second.p.locator('[data-prompt-panel] textarea').nth(1).fill('B-CORE')
    await second.p.locator('button', { hasText: /^Keep this one$/ }).click({ timeout: 15000 })
    await sleep(4000)
    const forced = shared.pushes.slice(before).flatMap((body) => Object.entries(JSON.parse(body).changes).filter(([, change]) => change.force).map(([name]) => name))
    let c = inCloud()
    check('both changed a subject’s prompt, “Keep this one”: only the prompt is put over the cloud’s — the photo the other device added stays', forced.join(',') === `nbr.subject.${gwen}.promptModules.v1` && c.modules.includes('B-CORE') && c.refs.join(',') === 'gwen.png,gwen2.png' && Object.keys(shared.blobs).length === 2, `forced ${forced.join(',')} / photos ${c.refs}`)
    await first.p.reload(); await first.p.waitForSelector('[data-subjects]')
    await waitPhotos(first.p, ['gwen.png', 'gwen2.png']).catch(() => undefined)
    check('… and is still there on the device that added it', (await photos(first.p)).join(',') === 'gwen.png,gwen2.png' && (await slot(first.p, `generator_${gwen}`)).length === 2, `${await photos(first.p)}`)
    // Renamed on both, and this one also wrote more of the prompt: taking the cloud's name keeps that
    await second.p.reload(); await second.p.waitForSelector('[data-subjects]')
    await waitPhotos(second.p, ['gwen.png', 'gwen2.png']).catch(() => undefined)
    await barButton(first.p, 'Rename').click()
    await first.p.locator('[data-subject-form=rename] input').fill('Gwen A')
    await first.p.locator('[data-subject-form=rename] button[type=submit]').click()
    await sleep(3500)
    await second.p.locator('[data-prompt-panel] textarea').nth(2).fill('B-LATER-WORK')
    await barButton(second.p, 'Rename').click()
    await second.p.locator('[data-subject-form=rename] input').fill('Gwen B')
    await second.p.locator('[data-subject-form=rename] button[type=submit]').click()
    await second.p.locator('button', { hasText: /^Use the cloud version$/ }).click({ timeout: 15000 })
    await second.p.waitForFunction(() => [...document.querySelectorAll('[data-subjects] [role=tab]')].some((t) => t.textContent.trim() === 'Gwen A'), null, { timeout: 15000 }).catch(() => undefined)
    await sleep(4000)
    c = inCloud()
    check('renamed on both, “Use the cloud version”: the name is the cloud’s, and what this device wrote in the prompt is kept and goes up', (await activeName(second.p)) === 'Gwen A' && (await moduleTexts(second.p)).includes('B-LATER-WORK') && c.modules.includes('B-LATER-WORK') && /Gwen A/.test(c.meta) && c.refs.length === 2, `${await activeName(second.p)} / ${(await moduleTexts(second.p)).filter(Boolean)} / cloud ${/B-LATER-WORK/.test(c.modules)}`)
    // The other device then writes on without being asked anything
    await first.p.reload(); await first.p.waitForSelector('[data-subjects]')
    await first.p.locator('[data-prompt-panel] textarea').nth(3).fill('A-LATER-WORK')
    await sleep(3500)
    c = inCloud()
    check('… and the other device’s next change is taken without a question', (await first.p.locator('button', { hasText: /^Keep this one$/ }).count()) === 0 && c.modules.includes('A-LATER-WORK') && c.modules.includes('B-LATER-WORK'), `banner ${await first.p.locator('button', { hasText: /^Keep this one$/ }).count()}`)

    // Deleted there while its photo list was empty, and a photo added here: that is asked about, not dropped
    await newSubject(first.p, 'Mary')
    await first.p.locator('[data-prompt-panel] textarea').nth(1).fill('MARY-CORE')
    await addPhoto(first.p, 'mary.png', buf(abigailPng))
    await waitPhotos(first.p, ['mary.png'])
    await sleep(3500)
    // (the button shows when the photo is pointed at)
    await first.p.locator('[data-prompt-panel] button[title="Remove reference"]').first().evaluate((b) => b.click())
    await sleep(3500)
    const mary = (await tabs(first.p)).find((x) => x.name === 'Mary').id
    await second.p.reload(); await second.p.waitForSelector('[data-subjects]')
    await tab(second.p, 'Mary').click()
    const emptyList = shared.keys[`refs:generator_${mary}`]?.value
    await barButton(first.p, 'Delete').click()
    await first.p.locator('[role=alertdialog] button', { hasText: /^Delete Mary$/ }).click()
    await sleep(3500)
    await addPhoto(second.p, 'mary2.png', buf(gwen2Png))
    const asked = await second.p.locator('button', { hasText: /^Keep this one$/ }).click({ timeout: 15000 }).then(() => true, () => false)
    await sleep(4000)
    const m = { meta: shared.keys[`nbr.subject.${mary}.meta.v1`]?.value || '', modules: shared.keys[`nbr.subject.${mary}.promptModules.v1`]?.value || '', refs: JSON.parse(shared.keys[`refs:generator_${mary}`]?.value || '[]').map((r) => r.name) }
    check('deleted there with an empty photo list, a photo added here: it is asked about, and “Keep this one” keeps the subject whole', emptyList === '[]' && asked && /Mary/.test(m.meta) && m.modules.includes('MARY-CORE') && m.refs.join(',') === 'mary2.png', `list before ${emptyList} / asked ${asked} / ${m.meta} / ${m.refs}`)
    check('no errors, and no name the deployment would refuse', first.errors.length + second.errors.length === 0 && shared.badNames.length === 0, [...first.errors, ...second.errors, ...shared.badNames].join(' | '))
    await first.context.close(); await second.context.close()
  }
  {
    // Two tabs on one settings file: the tab that only takes in what the other stored does not write the file
    const init = () => {
      const handle = {
        name: 'prompts.json',
        getFile: async () => new File([localStorage.getItem('testfile') || ''], 'prompts.json'),
        createWritable: async () => ({ write: async (text) => { localStorage.setItem('testfile', text); sessionStorage.setItem('writes', String(Number(sessionStorage.getItem('writes') || 0) + 1)) }, close: async () => undefined }),
        queryPermission: async () => 'granted',
      }
      window.showSaveFilePicker = async () => handle
      window.showOpenFilePicker = async () => [handle]
    }
    const one = await device(browser, null, answer, { seed: OLD, init })
    const { p } = one
    const file = () => p.evaluate(() => JSON.parse(localStorage.getItem('testfile') || 'null'))
    const panelButton = (page, label) => page.locator('aside button, button', { hasText: new RegExp(`^${label}$`) }).first()
    await newSubject(p, 'Gwen')
    await p.locator('[data-prompt-panel] textarea').nth(1).fill('GWEN-CORE')
    await panelButton(p, 'Save as…').click()
    await p.waitForFunction(() => (localStorage.getItem('testfile') || '').includes('GWEN-CORE'), null, { timeout: 15000 })
    const q = await one.secondTab()
    await panelButton(q, 'Open…').click()
    await q.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Reload from file'), null, { timeout: 15000 })
    await sleep(1500)
    await q.evaluate(() => sessionStorage.setItem('writes', '0'))
    await tab(p, 'Abigail').click()
    const core = (await moduleTexts(p)).indexOf('ABIGAIL-CORE')
    await p.locator('[data-prompt-panel] textarea').nth(core).fill('ABIGAIL-EDITED-IN-TAB-1')
    await p.waitForFunction(() => (localStorage.getItem('testfile') || '').includes('ABIGAIL-EDITED-IN-TAB-1'), null, { timeout: 15000 })
    await tab(p, 'Gwen').click()
    await p.locator('[data-prompt-panel] textarea').nth(2).fill('GWEN-MORE')
    await p.waitForFunction(() => (localStorage.getItem('testfile') || '').includes('GWEN-MORE'), null, { timeout: 15000 })
    await sleep(3000)
    const f = await file()
    const writes = await q.evaluate(() => Number(sessionStorage.getItem('writes') || 0))
    check('a tab that only takes in what another tab wrote for a subject does not write the settings file (the first subject’s newer modules stay in it)', writes === 0 && JSON.stringify(f.workspace).includes('ABIGAIL-EDITED-IN-TAB-1') && JSON.stringify(f.subjects).includes('GWEN-MORE'), `${writes} writes by the other tab / ${f.workspace.modules.map((x) => x.text).join('|')}`)
    await tab(q, 'Gwen').click()
    check('… and shows what the other tab wrote', (await moduleTexts(q)).includes('GWEN-MORE'), (await moduleTexts(q)).filter(Boolean).join('|'))
    check('no errors in the two tabs with a file', one.errors.length === 0, one.errors.join(' | '))
    await one.context.close()
  }

  // =========================================================================
  // 6. The settings file (where the page is not the deployment)
  // =========================================================================
  {
    // The file pickers of the browser, standing in: one file, kept in the page
    const init = () => {
      const handle = {
        name: 'prompts.json',
        getFile: async () => new File([sessionStorage.getItem('file') || ''], 'prompts.json'),
        createWritable: async () => ({ write: async (text) => { sessionStorage.setItem('file', text); sessionStorage.setItem('writes', String(Number(sessionStorage.getItem('writes') || 0) + 1)) }, close: async () => undefined }),
        queryPermission: async () => 'granted',
      }
      window.showSaveFilePicker = async () => handle
      window.showOpenFilePicker = async () => [handle]
    }
    const { p, errors } = await device(browser, null, answer, { seed: OLD, init })
    const file = () => p.evaluate(() => JSON.parse(sessionStorage.getItem('file') || 'null'))
    const panelButton = (label) => p.locator('aside button, button', { hasText: new RegExp(`^${label}$`) }).first()
    await panelButton('Save as…').click()
    await p.waitForFunction(() => sessionStorage.getItem('file'))
    let f = await file()
    check('with one subject the file is what it always was (no subjects in it)', f.workspace.modules[0].text === 'ABIGAIL-CORE' && f.settings.prompt === 'abigail plain prompt' && !('subjects' in f), Object.keys(f).join(','))
    await newSubject(p, 'Gwen')
    await p.locator('[data-prompt-panel] textarea').nth(1).fill('GWEN-CORE')
    await p.waitForFunction(() => (sessionStorage.getItem('file') || '').includes('GWEN-CORE'), null, { timeout: 15000 })
    f = await file()
    const id = f.subjects.list[1].id
    check('with two, the file has the list and the second one’s prompt — and the first one’s where it was', f.subjects.list.map((x) => x.name).join(',') === 'Abigail,Gwen' && f.subjects.others[id].workspace.modules[1].text === 'GWEN-CORE' && f.workspace.modules[0].text === 'ABIGAIL-CORE', JSON.stringify(f.subjects.list))
    check('no API key is in the file', !JSON.stringify(f).includes(SECRET))

    // A file from before subjects, opened: the first subject takes it, Gwen stays
    await sleep(1500)
    await p.evaluate(() => sessionStorage.setItem('file', JSON.stringify({ version: 1, updatedAt: Date.now() + 5000, workspace: { mode: 'modular', modules: [{ id: 'x1', name: 'Core Subject', enabled: true, text: 'ABIGAIL-FROM-OLD-FILE', variants: [], activeVariantId: null, collapsed: false }] }, settings: { targetCount: 1, prompt: 'old file plain', attemptsCap: 3 } })))
    await panelButton('Reload from file').click()
    await tab(p, 'Abigail').click()
    await p.waitForFunction(() => [...document.querySelectorAll('[data-prompt-panel] textarea')].some((t) => t.value === 'ABIGAIL-FROM-OLD-FILE'), null, { timeout: 15000 })
    check('a file from before subjects is taken for the first subject', (await moduleTexts(p)).join('|') === 'ABIGAIL-FROM-OLD-FILE')
    await tab(p, 'Gwen').click()
    check('… and leaves the other subject as it is', (await moduleTexts(p)).filter(Boolean).join('|') === 'GWEN-CORE', (await moduleTexts(p)).filter(Boolean).join('|'))

    // A file with a subject this browser does not have: it is added; the local one is kept
    await sleep(2000)
    await p.evaluate(() => {
      const f = JSON.parse(sessionStorage.getItem('file'))
      f.updatedAt = Date.now() + 9000
      f.subjects = { list: [{ id: 'main', name: 'Abigail Chase' }, { id: 'aaaa1111', name: 'Thalia' }], others: { aaaa1111: { workspace: { mode: 'simple', modules: [] }, prompt: 'thalia plain prompt' } } }
      sessionStorage.setItem('file', JSON.stringify(f))
    })
    await panelButton('Reload from file').click()
    await p.waitForFunction(() => document.querySelectorAll('[data-subjects] [role=tab]').length === 3, null, { timeout: 15000 })
    const t = await tabs(p)
    check('a file with another subject adds it, takes its names, and keeps the subject only this browser has', t.map((x) => x.name).join(',') === 'Abigail Chase,Thalia,Gwen' && (await activeName(p)) === 'Gwen', JSON.stringify(t))
    await tab(p, 'Thalia').click()
    check('… with that subject’s prompt', (await p.locator('[data-prompt-panel] textarea').first().inputValue()) === 'thalia plain prompt')
    await sleep(1200)
    await p.reload()
    await p.waitForSelector('[data-subjects]')
    check('… and all of it is there after a reload', (await tabs(p)).map((x) => x.name).join(',') === 'Abigail Chase,Thalia,Gwen' && (await activeName(p)) === 'Thalia' && (await p.locator('[data-prompt-panel] textarea').first().inputValue()) === 'thalia plain prompt', JSON.stringify(await tabs(p)))
    // (the stand-in file is not remembered over a reload: it is opened again, and holds what the page holds)
    await panelButton('Open…').click()
    await p.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Reload from file'), null, { timeout: 15000 })
    check('opening the file again changes nothing', (await tabs(p)).map((x) => x.name).join(',') === 'Abigail Chase,Thalia,Gwen' && (await activeName(p)) === 'Thalia', JSON.stringify(await tabs(p)))
    // What is deleted here is deleted in the file, and says so for the other machines
    await barButton(p, 'Delete').click()
    await p.locator('[role=alertdialog] button', { hasText: /^Delete Thalia$/ }).click()
    await p.waitForFunction(() => (JSON.parse(sessionStorage.getItem('file')).subjects.removed || []).includes('aaaa1111'), null, { timeout: 15000 }).catch(() => undefined)
    f = await file()
    check('a deleted subject leaves the file, which says that it was deleted', f.subjects.list.map((x) => x.name).join(',') === 'Abigail Chase,Gwen' && (f.subjects.removed || []).join(',') === 'aaaa1111' && !f.subjects.others.aaaa1111, JSON.stringify(f.subjects.removed))
    // … and a file that says so takes the subject away where it still is
    await sleep(1500)
    await p.evaluate((id) => {
      const f = JSON.parse(sessionStorage.getItem('file'))
      f.updatedAt = Date.now() + 20000
      f.subjects.list = f.subjects.list.filter((x) => x.id !== id)
      delete f.subjects.others[id]
      f.subjects.removed = [...(f.subjects.removed || []), id]
      sessionStorage.setItem('file', JSON.stringify(f))
    }, id)
    await panelButton('Reload from file').click()
    await p.waitForFunction(() => document.querySelectorAll('[data-subjects] [role=tab]').length === 1, null, { timeout: 15000 }).catch(() => undefined)
    check('a file that says a subject was deleted takes it away here too', (await tabs(p)).map((x) => x.name).join(',') === 'Abigail Chase' && !(await stored(p))[`nbr.subject.${id}.promptModules.v1`], JSON.stringify(await tabs(p)))

    // A file taken in by "Open…" that lacks a subject of this browser: what the page then holds is written back
    await newSubject(p, 'Mary')
    await p.locator('[data-prompt-panel] textarea').nth(1).fill('MARY-CORE')
    await p.waitForFunction(() => (sessionStorage.getItem('file') || '').includes('MARY-CORE'), null, { timeout: 15000 })
    await panelButton('Turn off').click()
    await sleep(600)
    await p.evaluate(() => {
      const f = JSON.parse(sessionStorage.getItem('file'))
      const mary = f.subjects.list.find((x) => x.name === 'Mary').id
      f.updatedAt = Date.now() + 40000
      f.subjects.list = f.subjects.list.filter((x) => x.id !== mary)
      delete f.subjects.others[mary]
      sessionStorage.setItem('file', JSON.stringify(f)); sessionStorage.setItem('writes', '0')
    })
    await panelButton('Open…').click()
    await p.waitForFunction(() => (sessionStorage.getItem('file') || '').includes('MARY-CORE'), null, { timeout: 8000 }).catch(() => undefined)
    f = await file()
    check('a file opened without a subject this browser has: the subject is kept, and the file gets it', (await tabs(p)).map((x) => x.name).join(',') === 'Abigail Chase,Mary' && f.subjects.list.map((x) => x.name).join(',') === 'Abigail Chase,Mary' && JSON.stringify(f).includes('MARY-CORE'), f.subjects.list.map((x) => x.name).join(','))
    // A subject deleted here and brought back by an older copy of the file keeps the photos it is then given
    const mary = (await tabs(p)).find((x) => x.name === 'Mary').id
    const backup = await p.evaluate(() => sessionStorage.getItem('file'))
    await tab(p, 'Mary').click()
    await barButton(p, 'Delete').click()
    await p.locator('[role=alertdialog] button', { hasText: /^Delete Mary$/ }).click()
    await p.waitForFunction((id) => (JSON.parse(sessionStorage.getItem('file')).subjects?.removed || []).includes(id), mary, { timeout: 15000 }).catch(() => undefined)
    await sleep(1200)
    await p.evaluate((backup) => { const f = JSON.parse(backup); f.updatedAt = Date.now() + 60000; sessionStorage.setItem('file', JSON.stringify(f)) }, backup)
    await panelButton('Reload from file').click()
    await p.waitForFunction(() => document.querySelectorAll('[data-subjects] [role=tab]').length === 2, null, { timeout: 15000 }).catch(() => undefined)
    await tab(p, 'Mary').click().catch(() => undefined)
    await addPhoto(p, 'mary-again.png', buf(gwen2Png))
    await waitPhotos(p, ['mary-again.png']).catch(() => undefined)
    await sleep(1200)
    check('a subject deleted and then brought back by an older file has its prompt, and keeps a photo given to it', (await moduleTexts(p)).filter(Boolean).join('|') === 'MARY-CORE' && (await slot(p, `generator_${mary}`)).join(',') === 'mary-again.png', `${(await moduleTexts(p)).filter(Boolean)} / ${await slot(p, `generator_${mary}`)}`)
    // A file that lists a subject but has no prompt for it leaves the prompt the browser has
    await p.evaluate((id) => {
      const f = JSON.parse(sessionStorage.getItem('file'))
      f.updatedAt = Date.now() + 90000
      delete f.subjects.others[id]
      sessionStorage.setItem('file', JSON.stringify(f))
    }, mary)
    await panelButton('Reload from file').click()
    await sleep(2500)
    check('a file that lists a subject without a prompt for it leaves the prompt as it is', (await moduleTexts(p)).filter(Boolean).join('|') === 'MARY-CORE' && ((await stored(p))[`nbr.subject.${mary}.promptModules.v1`] || '').includes('MARY-CORE'), (await moduleTexts(p)).filter(Boolean).join('|'))
    check('no errors with the settings file', errors.length === 0, errors.join(' | '))
    await p.context().close()
  }

  await browser.close()
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
})().catch((e) => { console.error(e); process.exit(1) })
