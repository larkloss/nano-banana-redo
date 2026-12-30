// How long a request may go without an answer.
//
// A request that is on its way has no end of its own in a browser: if the
// connection stalls, or the other side never answers, it waits for ever —
// and the run with it, saying nothing. So each request gets a limit; one
// that runs into it is given up and sent again (it is not counted as a try).
//
// The limit is generous on purpose. A picture can take minutes at the high
// thinking level, and Google asks for at least 300 seconds for 4K: a request
// given up too early is made — and paid for — twice.

const MINUTE = 60_000

// `?answerLimit=<seconds>` in the address sets another one (to try things out)
function asked(): number | null {
  const search = (globalThis as { location?: { search?: string } }).location?.search ?? ''
  const seconds = Number(new URLSearchParams(search).get('answerLimit'))
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
}

export function answerLimitMs(imageSize?: string): number {
  return asked() ?? (imageSize === '4K' ? 8 * MINUTE : 5 * MINUTE)
}

export function limitWords(ms: number): string {
  const seconds = Math.round(ms / 1000)
  return seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`
}

// A request that got no answer within its limit
export class NoAnswer extends Error {
  readonly limitMs: number
  constructor(limitMs: number) {
    super(`No answer in ${limitWords(limitMs)}`)
    this.name = 'NoAnswer'
    this.limitMs = limitMs
  }
}

// Runs one request — from the moment it goes out to the last byte of its
// answer — under the limit. `run` gets the signal to send it with: aborted
// on Stop (`signal`), and when the limit is reached, which comes out as
// NoAnswer.
export async function withinLimit<T>(
  signal: AbortSignal,
  limitMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const limit = new AbortController()
  const stop = () => limit.abort(signal.reason)
  if (signal.aborted) stop()
  else signal.addEventListener('abort', stop, { once: true })
  let late = false
  const timer = setTimeout(() => {
    late = true
    limit.abort()
  }, limitMs)
  try {
    return await run(limit.signal)
  } catch (err) {
    // (Stop comes first: a run that was stopped is stopped)
    if (late && !signal.aborted) throw new NoAnswer(limitMs)
    throw err
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
}
