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
    check('no page errors', errors.length === 0, errors.join(' | '))
    await p.close()
  }
  {
    // Someone who had picked the model before it: their choice stays
    const { p, requests } = await open(browser, picture, { modelId: BEFORE })
    check('a saved choice of the earlier model is kept', (await menu(p).inputValue()) === BEFORE)
    await generate(p, 1)
    check('and that model is the one asked', requests[0]?.model === BEFORE, String(requests[0]?.model))
    await menu(p).selectOption(NEWEST)
    await generate(p, 2)
    check('picking the newest model in the menu switches to it', requests[1]?.model === NEWEST, String(requests[1]?.model))
    await p.close()
  }

  await browser.close()
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
})()
