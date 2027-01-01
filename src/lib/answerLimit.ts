// How long a request may go without an answer.
//
// A request that is on its way has no end of its own in a browser: if the
// connection stalls, or the other side never answers, it waits for ever —
// and the run with it, saying nothing. So each request gets a limit; one
// that runs into it is given up and sent again (it is not counted as a try).
//
// The limit is generous on purpose. A picture can take minutes at the high
// thinking level, and Google asks for at least 300 seconds for 4K: a request
// given up too early is made — and paid for — twice. And it is a limit on
// silence, not on the whole exchange: where the page reads the answer
// itself, every piece that arrives starts the wait afresh, so that an answer
// that is coming in slowly is never thrown away.

const MINUTE = 60_000

// A browser does not say how much of a request has left. So a large one —
// reference photos go out as they are — gets more time: a minute for every
// 3 MB, which is what a slow line (50 KB a second) gets out.
const UPLOAD_BYTES_A_MINUTE = 3_000_000

// `?answerLimit=<seconds>` in the address sets another one (to try things out)
function asked(): number | null {
  const search = (globalThis as { location?: { search?: string } }).location?.search ?? ''
  const seconds = Number(new URLSearchParams(search).get('answerLimit'))
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
}

// What is asked for: a picture, a large one (4K, or a maker's slowest
// settings), or a video — which is made before the request is answered at all
export type Asked = 'picture' | 'large' | 'video'
const BASE: Record<Asked, number> = { picture: 5 * MINUTE, large: 8 * MINUTE, video: 15 * MINUTE }

// Where the page cannot watch the answer come in (Google's library reads it
// by itself), the limit has to cover the download too: the same slow line
// needs two minutes for a picture and nine for a 4K one (some 27 MB as text).
const UNSEEN_DOWNLOAD: Record<Asked, number> = { picture: 2 * MINUTE, large: 9 * MINUTE, video: 0 }

// `bytes`: the size of the request (as near as the caller knows it).
// `unseen`: the answer cannot be watched arriving.
export function answerLimitMs(what: Asked = 'picture', bytes = 0, unseen = false): number {
  const base = asked() ?? BASE[what] + (unseen ? UNSEEN_DOWNLOAD[what] : 0)
  return base + Math.floor(bytes / UPLOAD_BYTES_A_MINUTE) * MINUTE
}

export function limitWords(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  return seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`
}

// A request that got no answer within its limit — or whose answer began to
// arrive and then stopped (`started`)
export class NoAnswer extends Error {
  readonly limitMs: number
  readonly started: boolean
  constructor(limitMs: number, started = false) {
    super(
      started ? `The answer stopped arriving — nothing for ${limitWords(limitMs)}` : `No answer in ${limitWords(limitMs)}`,
    )
    this.name = 'NoAnswer'
    this.limitMs = limitMs
    this.started = started
  }
}

// Runs one request — from the moment it goes out to the last byte of its
// answer — under the limit. `run` gets the signal to send it with: aborted
// on Stop (`signal`), and when the limit is reached, which comes out as
// NoAnswer. It also gets `alive`, to call whenever a piece of the answer has
// arrived: the wait starts afresh then.
export async function withinLimit<T>(
  signal: AbortSignal,
  limitMs: number,
  run: (signal: AbortSignal, alive: () => void) => Promise<T>,
): Promise<T> {
  const limit = new AbortController()
  const stop = () => limit.abort(signal.reason)
  if (signal.aborted) stop()
  else signal.addEventListener('abort', stop, { once: true })
  let late = false
  let started = false
  const giveUp = () => {
    late = true
    limit.abort()
  }
  let timer = setTimeout(giveUp, limitMs)
  const alive = () => {
    if (late) return
    started = true
    clearTimeout(timer)
    timer = setTimeout(giveUp, limitMs)
  }
  try {
    return await run(limit.signal, alive)
  } catch (err) {
    // (Stop comes first: a run that was stopped is stopped)
    if (late && !signal.aborted) throw new NoAnswer(limitMs, started)
    throw err
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
}

// What a caller tells the page about a request (GenerateParams.onSent): it
// went out just now, to be waited for this long; its answer has begun to
// arrive; or (null) it is over, and nothing is on its way.
export type Sent = { limitMs: number; arriving?: boolean } | null

// withinLimit, with the page told (see Sent)
export function sentWithin<T>(
  signal: AbortSignal,
  limitMs: number,
  onSent: ((sent: Sent) => void) | undefined,
  run: (signal: AbortSignal, alive: () => void) => Promise<T>,
): Promise<T> {
  return withinLimit(signal, limitMs, async (limited, alive) => {
    let arriving = false
    onSent?.({ limitMs })
    try {
      return await run(limited, () => {
        alive()
        if (!arriving) onSent?.({ limitMs, arriving: true })
        arriving = true
      })
    } finally {
      onSent?.(null)
    }
  })
}

// The text of an answer, read piece by piece — each one is a sign of life
export async function readText(response: Response, alive: () => void): Promise<string> {
  // (the answer has begun: its status and headers are here)
  alive()
  if (!response.body) return response.text()
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    alive()
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

// … and its bytes, likewise
export async function readBlob(response: Response, alive: () => void): Promise<Blob> {
  alive()
  if (!response.body) return response.blob()
  const reader = response.body.getReader()
  const pieces: BlobPart[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    alive()
    pieces.push(value)
  }
  return new Blob(pieces, { type: response.headers.get('content-type') ?? '' })
}
