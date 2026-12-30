// The limit on the wait for an answer (src/lib/answerLimit.ts), on its own:
// the file as it is, run in Node.
//
//   node tools/e2e/answer-limit.cjs
const fs = require('fs')
const path = require('path')
const ts = require('typescript')

const ROOT = path.resolve(__dirname, '../..')
const source = fs.readFileSync(path.join(ROOT, 'src/lib/answerLimit.ts'), 'utf8')
const code = ts.transpileModule(source, { compilerOptions: { module: 'commonjs', target: 'es2022' } }).outputText
const mod = { exports: {} }
new Function('exports', 'module', code)(mod.exports, mod)
const { withinLimit, sentWithin, readText, readBlob, answerLimitMs, limitWords, NoAnswer } = mod.exports

let passed = 0
let failed = 0
const check = (name, ok, detail = '') => {
  if (ok) passed += 1
  else failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const outcome = (promise) => promise.then((value) => ({ value }), (error) => ({ error }))
const said = (r) => (r.error ? `${r.error.name}: ${r.error.message}` : `answer: ${r.value}`)

// A stand-in for fetch: answers after `ms`, unless its signal ends it first
const request = (ms) => (signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    const timer = setTimeout(() => resolve('answer'), ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    })
  })
// An answer that arrives in pieces: one every `every` ms, `pieces` of them, then (unless `stall`) the end
const trickle = (pieces, every, stall = false) => (signal) =>
  new Response(
    new ReadableStream({
      async start(controller) {
        const ended = new Promise((resolve) => signal.addEventListener('abort', resolve))
        for (let i = 0; i < pieces; i += 1) {
          await Promise.race([sleep(every), ended])
          if (signal.aborted) return controller.error(new DOMException('Aborted', 'AbortError'))
          controller.enqueue(new TextEncoder().encode(`piece ${i + 1};`))
        }
        if (!stall) return controller.close()
        await ended
        controller.error(new DOMException('Aborted', 'AbortError'))
      },
    }),
  )

;(async () => {
  const never = new AbortController().signal

  let r = await outcome(withinLimit(never, 300, request(50)))
  check('an answer within the limit is passed on', r.value === 'answer', said(r))
  r = await outcome(withinLimit(never, 100, request(5000)))
  check('no answer within the limit: given up, as NoAnswer', r.error instanceof NoAnswer && !r.error.started && r.error.limitMs === 100, said(r))

  let stop = new AbortController()
  setTimeout(() => stop.abort(), 50)
  r = await outcome(withinLimit(stop.signal, 300, request(5000)))
  check('Stop during the wait is Stop, not NoAnswer', !(r.error instanceof NoAnswer) && r.error?.name === 'AbortError', said(r))
  stop = new AbortController()
  stop.abort()
  r = await outcome(withinLimit(stop.signal, 300, request(5000)))
  check('… and so is a run stopped beforehand', !(r.error instanceof NoAnswer) && Boolean(r.error), said(r))

  // An answer that is arriving is not given up, however long the whole of it takes
  let started = Date.now()
  r = await outcome(withinLimit(never, 300, async (signal, alive) => readText(trickle(8, 120)(signal), alive)))
  const took = Date.now() - started
  check('an answer that arrives piece by piece is read to its end although the whole takes far longer than the limit', r.value === 'piece 1;piece 2;piece 3;piece 4;piece 5;piece 6;piece 7;piece 8;' && took > 800, `${said(r).slice(0, 40)}… after ${took} ms, limit 300 ms`)
  started = Date.now()
  r = await outcome(withinLimit(never, 300, async (signal, alive) => readText(trickle(3, 100, true)(signal), alive)))
  check('… and one that stops arriving is given up after the limit of silence, and said to have stopped', r.error instanceof NoAnswer && r.error.started && /stopped arriving/.test(r.error.message) && Date.now() - started < 1500, said(r))

  r = await outcome(withinLimit(never, 300, async (signal, alive) => (await readBlob(trickle(6, 120)(signal), alive)).text()))
  check('… bytes (a video, a picture behind an address) are read the same way', r.value === 'piece 1;piece 2;piece 3;piece 4;piece 5;piece 6;', said(r).slice(0, 60))

  // What the page is told
  const told = []
  r = await outcome(sentWithin(never, 300, (sent) => told.push(sent), async (signal, alive) => readText(trickle(3, 50)(signal), alive)))
  check('the page is told that a request went out, that its answer began to arrive (once), and that it is over', JSON.stringify(told) === JSON.stringify([{ limitMs: 300 }, { limitMs: 300, arriving: true }, null]), JSON.stringify(told))
  told.length = 0
  r = await outcome(sentWithin(never, 100, (sent) => told.push(sent), request(5000)))
  check('… also when it was given up', r.error instanceof NoAnswer && JSON.stringify(told) === JSON.stringify([{ limitMs: 100 }, null]), JSON.stringify(told))

  // The limits themselves
  const MIN = 60_000
  check('five minutes for a picture; eight for a large one; fifteen for a video, which is made before the request is answered', answerLimitMs() === 5 * MIN && answerLimitMs('picture') === 5 * MIN && answerLimitMs('large') === 8 * MIN && answerLimitMs('video') === 15 * MIN)
  check('where the answer cannot be watched arriving, the limit covers its download too: seven minutes, seventeen for a large picture', answerLimitMs('picture', 0, true) === 7 * MIN && answerLimitMs('large', 0, true) === 17 * MIN)
  check('a large request gets a minute more for every 3 MB of it — a small one nothing', answerLimitMs('picture', 2_900_000) === 5 * MIN && answerLimitMs('picture', 3_000_000) === 6 * MIN && answerLimitMs('large', 40_000_000) === 21 * MIN, `${answerLimitMs('picture', 40_000_000) / MIN} min for 40 MB`)
  check('said in whole minutes, or in seconds', limitWords(5 * MIN) === '5 min' && limitWords(3000) === '3 s' && limitWords(90_000) === '90 s')

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})().catch((error) => {
  console.error(error)
  process.exit(1)
})
