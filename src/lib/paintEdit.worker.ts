// Background thread for painted edits (see paintEditClient.ts)
import { composePaintEdit, preparePaintEdit, releasePaintEdit, type PaintJob } from './paintEdit'
import type { PaintStroke } from './paint'

type Request =
  | { id: number; type: 'prepare'; source: Blob; strokes: PaintStroke[] }
  | { id: number; type: 'compose'; answer: Blob }
  | { id: number; type: 'release' }

let job: PaintJob | null = null

async function handle(msg: Request): Promise<void> {
  try {
    if (msg.type === 'prepare') {
      const made = await preparePaintEdit(msg.source, msg.strokes)
      job = made.job
      self.postMessage({ id: msg.id, ok: true, outcome: made.prepared })
    } else if (msg.type === 'compose') {
      if (!job) throw new Error('not prepared')
      self.postMessage({ id: msg.id, ok: true, outcome: await composePaintEdit(job, msg.answer) })
    } else {
      if (job) releasePaintEdit(job)
      job = null
      self.postMessage({ id: msg.id, ok: true })
    }
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) })
  }
}

// One request at a time, in the order they arrive: with several keys or
// candidates the answers come in together, and each composite holds
// full-size copies of the picture while it works
let queue: Promise<void> = Promise.resolve()

self.onmessage = (event: MessageEvent<Request>) => {
  const msg = event.data
  queue = queue.then(() => handle(msg))
}
