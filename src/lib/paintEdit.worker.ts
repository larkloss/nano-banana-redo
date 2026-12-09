// Background thread for painted edits (see paintEditClient.ts)
import { composePaintEdit, preparePaintEdit, replanPaintEdit, releasePaintEdit, type PaintJob } from './paintEdit'
import type { PaintStroke } from './paint'

type Request =
  | { id: number; type: 'prepare'; source: Blob; strokes: PaintStroke[]; modelShapes: boolean }
  // The same edit planned the other way: answers to it are composed against it
  | { id: number; type: 'replan'; modelShapes: boolean }
  | { id: number; type: 'compose'; answer: Blob; replanned: boolean }
  | { id: number; type: 'release' }

let job: PaintJob | null = null
let replanned: PaintJob | null = null

async function handle(msg: Request): Promise<void> {
  try {
    if (msg.type === 'prepare') {
      const made = await preparePaintEdit(msg.source, msg.strokes, msg.modelShapes)
      job = made.job
      self.postMessage({ id: msg.id, ok: true, outcome: made.prepared })
    } else if (msg.type === 'replan') {
      if (!job) throw new Error('not prepared')
      const made = await replanPaintEdit(job, msg.modelShapes)
      replanned = made.job
      self.postMessage({ id: msg.id, ok: true, outcome: made.sent })
    } else if (msg.type === 'compose') {
      const target = msg.replanned ? replanned : job
      if (!target) throw new Error('not prepared')
      self.postMessage({ id: msg.id, ok: true, outcome: await composePaintEdit(target, msg.answer) })
    } else {
      if (job) releasePaintEdit(job)
      job = replanned = null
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
