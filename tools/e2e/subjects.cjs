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
  const gate = { hold: null }
  await context.route('https://generativelanguage.googleapis.com/**', async (route) => {
    const url = route.request().url()
    requests.push({ model: (url.match(/models\/([^:/?]+)/) || [])[1], body: route.request().postDataJSON() })
    if (gate.hold) await gate.hold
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
  return { p, context, requests, errors, gate }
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
    const list = JSON.parse(s['nbr.subjects.v1'] || '{}').subjects || []
    check('the list of subjects is stored once there are two', list.map((x) => `${x.id}:${x.name}`).join(',') === `main:Abigail,${gwenId}:Gwen`, JSON.stringify(list))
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
    const want = ['nbr.subjects.v1', `nbr.subject.${gwenId}.promptModules.v1`, `nbr.subject.${gwenId}.prompt.v1`, 'refs:generator', `refs:generator_${gwenId}`, 'nbr.promptModules.v1', 'nbr.settings.v1']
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
    check('its prompt and photos are gone from this browser; the others’ are not', !Object.keys(s).some((k) => k.includes(annabethId)) && (await slot(p, `generator_${annabethId}`)).length === 0 && (await slot(p, `generator_${gwenId}`)).length === 2 && (await slot(p, 'generator')).join(',') === 'abigail.png' && Boolean(s[`nbr.subject.${maryId}.promptModules.v1`]))
    const gone = [`nbr.subject.${annabethId}.promptModules.v1`, `nbr.subject.${annabethId}.prompt.v1`].every((n) => !cloud.keys[n] || cloud.keys[n].value === null) && ['[]', null, undefined].includes(cloud.keys[`refs:generator_${annabethId}`]?.value)
    const listed = JSON.parse(cloud.keys['nbr.subjects.v1'].value).subjects.map((x) => x.name).join(',')
    check('… and from the cloud', gone && listed === 'Abigail,Gwen Stacy,Mary', listed)
    check('the first subject still has no Delete', (await barButton(p, 'Delete').count()) === 0)
    check('no errors on the first device', a.errors.length === 0, a.errors.join(' | '))
    check('the server was given no name it refuses', cloud.badNames.length === 0, cloud.badNames.join(','))
    await a.context.close()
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
    check('no errors with the settings file', errors.length === 0, errors.join(' | '))
    await p.context().close()
  }

  await browser.close()
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
})().catch((e) => { console.error(e); process.exit(1) })
