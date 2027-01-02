// End-to-end check of which image model is asked, in the built app with the
// model's answers faked: the newest model is the one a fresh browser starts
// on and is asked the way its documentation says, an earlier choice that was
// saved is kept, and the edit studio offers it and uses it.
//
//   npm run build:single        (the page under test)
//   node tools/e2e/models.cjs
//
// Exits with status 1 if a check fails.
const { chromium } = require('playwright')
const path = require('path')
const APP = 'file://' + path.join(__dirname, '..', '..', 'nano-banana.html')
const NEWEST = 'gemini-nano-banana-3'
const BEFORE = 'gemini-nano-banana-2.1'
let pass = 0, fail = 0
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : '')); ok ? pass++ : fail++ }

// A page with the app in it; every request to the Gemini API is written down
// and answered with a small picture
async function open(browser, picture, stored = {}) {
  const p = await browser.newPage({ viewport: { width: 1440, height: 950 } })
  const errors = []; p.on('pageerror', (e) => errors.push(e.message))
  const requests = []
  await p.route('https://generativelanguage.googleapis.com/**', async (route) => {
    const url = route.request().url()
    requests.push({ model: (url.match(/models\/([^:/?]+)/) || [])[1], body: route.request().postDataJSON() })
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: picture } }] }, finishReason: 'STOP' }] }) })
  })
  await p.goto(APP)
  await p.evaluate((stored) => {
    localStorage.clear(); localStorage.setItem('nbr.apiKey', 'g')
    localStorage.setItem('nbr.settings.v1', JSON.stringify({ targetCount: 1, prompt: 'x', attemptsCap: 3, ...stored })); localStorage.setItem('nbr.capDefault50', '1')
    localStorage.setItem('nbr.promptModules.v1', JSON.stringify({ mode: 'simple', modules: [] }))
  }, stored)
  await p.reload()
  return { p, requests, errors }
}
const generate = async (p, count) => {
  await p.click('button:has-text("Generate 1 image")')
  await p.waitForFunction((n) => document.querySelectorAll('main img[alt^="Generated"]').length >= n, count, { timeout: 60000 })
}
// The model menu of the settings panel (the first select on the page that offers the newest model)
const menu = (p) => p.locator(`select:has(option[value="${NEWEST}"])`).first()

;(async () => {
  const browser = await chromium.launch()
  // A plain 640×640 picture, drawn in a page
  const painter = await browser.newPage()
  const picture = await painter.evaluate(async () => {
    const c = new OffscreenCanvas(640, 640); const x = c.getContext('2d')
    const g = x.createLinearGradient(0, 0, 640, 640); g.addColorStop(0, '#f4c542'); g.addColorStop(1, '#3a6ea5')
    x.fillStyle = g; x.fillRect(0, 0, 640, 640); x.fillStyle = '#222'; x.beginPath(); x.arc(320, 320, 120, 0, 7); x.fill()
    const blob = await c.convertToBlob({ type: 'image/png' })
    return new Promise((r) => { const f = new FileReader(); f.onload = () => r(f.result.split(',')[1]); f.readAsDataURL(blob) })
  })
  await painter.close()

  {
    const { p, requests, errors } = await open(browser, picture)
    const options = await menu(p).locator('option').evaluateAll((all) => all.map((o) => o.value))
    check('a fresh browser starts on the newest model, listed first', (await menu(p).inputValue()) === NEWEST && options[0] === NEWEST && options[1] === BEFORE, options.slice(0, 3).join(', '))
    await p.locator('button', { hasText: /^4K$/ }).first().click()
    await generate(p, 1)
    const sent = requests[0] || {}
    const config = sent.body?.generationConfig || {}
    check('it is asked by its own name', sent.model === NEWEST, String(sent.model))
    check('with the size picked, at the "high" thinking level, for a picture', config.imageConfig?.imageSize === '4K' && config.thinkingConfig?.thinkingLevel === 'HIGH' && (config.responseModalities || []).includes('IMAGE'), JSON.stringify({ imageConfig: config.imageConfig, thinkingConfig: config.thinkingConfig }))
    check('no size the app does not offer is on the page (8K)', (await p.locator('button', { hasText: /^8K$/ }).count()) === 0)

    // The edit studio offers it and uses it
    await p.locator('button:has-text("✏️ Edit")').first().click()
    await p.waitForSelector('[role=dialog] svg')
    check('the edit studio starts on it too', (await p.locator('[role=dialog] #studio-model').inputValue()) === NEWEST)
    await p.locator('[role=dialog] textarea').last().fill('make it warmer')
    await p.click('[role=dialog] button:has-text("Apply edit")')
    await p.waitForFunction(() => /Done in|Done on|Gave up|went wrong|Stopped/.test(document.querySelector('[role=dialog]').innerText), null, { timeout: 60000 })
    const edit = requests[requests.length - 1] || {}
    const parts = edit.body?.contents?.[0]?.parts || []
    check('an edit goes to it, with the picture attached', requests.length === 2 && edit.model === NEWEST && parts.some((part) => part.inlineData), `${requests.length} requests, ${edit.model}`)

    // The thinking level is the user's choice on this model: the studio has
    // its own (High until another is picked there), the main page its own
    const thinking = p.locator('[role=dialog] #studio-thinking')
    const levels = await thinking.locator('option').evaluateAll((all) => all.map((o) => o.value))
    check('the studio offers the three thinking levels, on "high" to begin with', levels.join(',') === 'minimal,medium,high' && (await thinking.inputValue()) === 'high', levels.join(','))
    await thinking.selectOption('medium')
    await p.locator('[role=dialog] textarea').last().fill('and a little brighter')
    await p.click('[role=dialog] button:has-text("Apply edit")')
    await p.waitForFunction((n) => (document.querySelector('[role=dialog]').innerText.match(/Done in|Done on/g) || []).length >= n, 2, { timeout: 60000 })
    const second = requests[requests.length - 1] || {}
    check('an edit is asked at the level picked there', requests.length === 3 && second.body?.generationConfig?.thinkingConfig?.thinkingLevel === 'MEDIUM', JSON.stringify(second.body?.generationConfig?.thinkingConfig))
    await p.locator('[role=dialog] #studio-model').selectOption(BEFORE)
    check('the choice is not offered for a model that does not have it in this app', (await p.locator('[role=dialog] #studio-thinking').count()) === 0)
    await p.keyboard.press('Escape')
    await p.waitForSelector('[role=dialog]', { state: 'detached' })
    const chip = (label) => p.locator('aside button, button').filter({ hasText: new RegExp(`^${label}$`) }).first()
    await p.waitForTimeout(800)
    const shown = { chip: await chip('High').getAttribute('class'), stored: await p.evaluate(() => localStorage.getItem('nbr.settings.v1')), studio: await p.evaluate(() => localStorage.getItem('nbr.studio.v1')) }
    check('the studio’s choice is remembered as the studio’s; the main page stays on its own', /border-blue-500/.test(shown.chip) && /"thinkingLevel":"high"/.test(shown.stored) && /"thinking":"medium"/.test(shown.studio), `${(shown.stored.match(/"thinkingLevel":"[a-z]*"/) || ['not stored'])[0]} · ${shown.studio}`)
    await chip('Minimal').click()
    await generate(p, 4)
    const third = requests[requests.length - 1] || {}
    check('a picture is generated at the level picked on the main page', third.model === NEWEST && third.body?.generationConfig?.thinkingConfig?.thinkingLevel === 'MINIMAL', JSON.stringify(third.body?.generationConfig?.thinkingConfig))
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }
  {
    // Someone who had picked the model before it: their choice stays
    // (… and had the main page's thinking level on Minimal)
    const { p, requests } = await open(browser, picture, { modelId: BEFORE, thinkingLevel: 'minimal' })
    check('a saved choice of the earlier model is kept', (await menu(p).inputValue()) === BEFORE)
    check('which has no thinking choice on the main page', (await p.locator('button').filter({ hasText: /^Minimal$/ }).count()) === 0)
    await generate(p, 1)
    check('and that model is the one asked, at "high" as before', requests[0]?.model === BEFORE && requests[0]?.body?.generationConfig?.thinkingConfig?.thinkingLevel === 'HIGH', `${requests[0]?.model} ${JSON.stringify(requests[0]?.body?.generationConfig?.thinkingConfig)}`)
    // The edit studio starts on the newest model all the same, at "high"
    await p.locator('button:has-text("✏️ Edit")').first().click()
    await p.waitForSelector('[role=dialog] svg')
    check('the edit studio starts on the newest model at "high", whatever the main page draws with and thinks at', (await p.locator('[role=dialog] #studio-model').inputValue()) === NEWEST && (await p.locator('[role=dialog] #studio-thinking').inputValue()) === 'high', await p.locator('[role=dialog] #studio-model').inputValue())
    await p.locator('[role=dialog] textarea').last().fill('make it warmer')
    await p.click('[role=dialog] button:has-text("Apply edit")')
    await p.waitForFunction(() => /Done in|Done on|Gave up|went wrong|Stopped/.test(document.querySelector('[role=dialog]').innerText), null, { timeout: 60000 })
    const edit = requests[requests.length - 1] || {}
    check('an edit is asked of it, at the "high" thinking level', requests.length === 2 && edit.model === NEWEST && edit.body?.generationConfig?.thinkingConfig?.thinkingLevel === 'HIGH', `${edit.model} ${JSON.stringify(edit.body?.generationConfig?.thinkingConfig)}`)
    await p.keyboard.press('Escape')
    await p.waitForSelector('[role=dialog]', { state: 'detached' })
    check('the main page stays on the model it was on', (await menu(p).inputValue()) === BEFORE)
    // A chain that was edited with another model goes on with that one
    await p.locator('button:has-text("✏️ Edit")').first().click()
    await p.waitForSelector('[role=dialog] svg')
    check('a chain opened again is on the model of its last edit', (await p.locator('[role=dialog] #studio-model').inputValue()) === NEWEST)
    await p.locator('[role=dialog] #studio-model').selectOption(BEFORE)
    await p.locator('[role=dialog] textarea').last().fill('a little brighter')
    await p.click('[role=dialog] button:has-text("Apply edit")')
    await p.waitForFunction((n) => (document.querySelector('[role=dialog]').innerText.match(/Done in|Done on/g) || []).length >= n, 2, { timeout: 60000 })
    await p.keyboard.press('Escape')
    await p.waitForSelector('[role=dialog]', { state: 'detached' })
    await p.locator('button:has-text("✏️ Edit")').first().click()
    await p.waitForSelector('[role=dialog] svg')
    check('… also when that was another model than the newest', (await p.locator('[role=dialog] #studio-model').inputValue()) === BEFORE && requests[requests.length - 1]?.model === BEFORE, await p.locator('[role=dialog] #studio-model').inputValue())
    await p.keyboard.press('Escape')
    await p.waitForSelector('[role=dialog]', { state: 'detached' })
    await menu(p).selectOption(NEWEST)
    const made = requests.length
    await p.click('button:has-text("Generate 1 image")')
    await p.waitForFunction((n) => document.querySelectorAll('main img[alt^="Generated"]').length > n, await p.locator('main img[alt^="Generated"]').count(), { timeout: 60000 })
    check('picking the newest model in the menu switches to it, at the main page’s own thinking level', requests[made]?.model === NEWEST && requests[made]?.body?.generationConfig?.thinkingConfig?.thinkingLevel === 'MINIMAL', `${requests[made]?.model} ${JSON.stringify(requests[made]?.body?.generationConfig?.thinkingConfig)}`)
    await p.close()
  }
  {
    // No Google key in this browser (another maker's only): the studio cannot
    // ask the newest model, and starts on the main page's
    const OTHER = 'gpt-image-2'
    const { p } = await open(browser, picture, { modelId: OTHER })
    await p.evaluate(() => { localStorage.removeItem('nbr.apiKey'); localStorage.setItem('nbr.openaiApiKey', 'o') })
    await p.reload()
    await p.locator('input[type=file]').last().setInputFiles({ name: 'mine.png', mimeType: 'image/png', buffer: Buffer.from(picture, 'base64') })
    await p.waitForSelector('[role=dialog] #studio-model', { timeout: 20000 })
    check('without a Google key the studio starts on the main page’s model', (await p.locator('[role=dialog] #studio-model').inputValue()) === OTHER, await p.locator('[role=dialog] #studio-model').inputValue())
    await p.close()
  }

  await browser.close()
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
})()
