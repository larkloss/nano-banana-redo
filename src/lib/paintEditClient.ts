import type { GenerateCaller } from './gemini'
import type { ParsedImagePart, ParsedResponse, ThinkingChoice } from '../types'
import type { PaintStroke } from './paint'
import { base64ToBlob } from './imageUtils'
import { blobToBase64 } from '../edit/lib/mask'
import { imageSizeForPixels } from './models'
import { EditorDead, untilAborted } from './localEditClient'
import {
  composePaintEdit,
  preparePaintEdit,
  releasePaintEdit,
  type PaintComposite,
  type PaintEditInfo,
  type PaintPrepared,
} from './paintEdit'
import PaintEditWorker from './paintEdit.worker?worker&inline'

// One painted edit: what is sent for it (the image, the mask), and the
// compositor that turns each answer into the picture that is kept. The pixel
// work runs in a Web Worker so the page stays responsive; if a worker can't
// be started (an unusual browser setup), it runs here instead, less smoothly.
export interface PaintEditor {
  prepared: PaintPrepared
  compose(answer: Blob): Promise<PaintComposite>
  release(): void
  // What is known about each composite, by the part it travels as
  extras: WeakMap<ParsedImagePart, PaintEditInfo>
}

// Throws what is wrong with the edit itself (nothing painted, a picture too
// small), in words for the user
export async function createPaintEditor(source: Blob, strokes: PaintStroke[]): Promise<PaintEditor> {
  try {
    return await workerEditor(source, strokes)
  } catch {
    return inThreadEditor(source, strokes)
  }
}

async function workerEditor(source: Blob, strokes: PaintStroke[]): Promise<PaintEditor> {
  const worker: Worker = new PaintEditWorker()
  let nextId = 1
  let dead: Error | null = null
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  const fail = (error: Error) => {
    dead = error
    pending.forEach((p) => p.reject(error))
    pending.clear()
  }
  worker.onmessage = (event: MessageEvent<{ id: number; ok: boolean; outcome?: unknown; error?: string }>) => {
    const entry = pending.get(event.data.id)
    if (!entry) return
    pending.delete(event.data.id)
    if (event.data.ok) entry.resolve(event.data.outcome)
    else entry.reject(new Error(event.data.error ?? 'painted edit failed'))
  }
  worker.onerror = (event) => fail(new EditorDead(event.message || 'painted edit worker failed'))
  const call = <T>(message: Record<string, unknown>) =>
    new Promise<T>((resolve, reject) => {
      if (dead) return reject(dead)
      const id = nextId++
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      worker.postMessage({ ...message, id })
    })

  let prepared: PaintPrepared
  try {
    prepared = await call<PaintPrepared>({ type: 'prepare', source, strokes })
  } catch (err) {
    worker.terminate()
    throw err
  }
  return {
    prepared,
    compose: (answer) => call<PaintComposite>({ type: 'compose', answer }),
    // Also drops any composite still being worked on
    release: () => {
      worker.terminate()
      fail(new EditorDead('released'))
    },
    extras: new WeakMap(),
  }
}

async function inThreadEditor(source: Blob, strokes: PaintStroke[]): Promise<PaintEditor> {
  const { job, prepared } = await preparePaintEdit(source, strokes)
  return {
    prepared,
    compose: (answer) => composePaintEdit(job, answer),
    release: () => releasePaintEdit(job),
    extras: new WeakMap(),
  }
}

// ---------------------------------------------------------------------------
// The request
//
// Hard mask-based editing: the image to edit and a black-and-white mask of
// the same size, each tagged with what it is (Part.imageMetadata), then the
// instruction. The model may only change what is white in the mask. The
// request is written out by hand: the tags need the v1beta API, and the SDK
// version this app ships with does not know them and would leave them out —
// the model would then see two untagged pictures and edit freely.
// ---------------------------------------------------------------------------

const API = 'https://generativelanguage.googleapis.com/v1beta/models'

export interface PaintRequest {
  modelId: string
  // The user's instruction for the painted area
  instruction: string
  thinkingLevel: ThinkingChoice
}

// The instruction as the model gets it
export function buildPaintPrompt(instruction: string): string {
  return [
    `Edit only inside the masked area of the image: ${instruction}`,
    'Match the lighting, colours, grain and style of what is around the masked area, so the edit blends in.',
  ].join('\n')
}

async function requestBody(prepared: PaintPrepared, request: PaintRequest): Promise<string> {
  const [base, mask] = await Promise.all([blobToBase64(prepared.base), blobToBase64(prepared.mask)])
  return JSON.stringify({
    contents: [
      {
        parts: [
          {
            inlineData: { mimeType: prepared.base.type || 'image/png', data: base },
            imageMetadata: { referenceType: 'BASE_IMAGE' },
          },
          { inlineData: { mimeType: 'image/png', data: mask }, imageMetadata: { referenceType: 'MASK' } },
          { text: buildPaintPrompt(request.instruction) },
        ],
      },
    ],
    generationConfig: {
      responseModalities: ['TEXT', 'IMAGE'],
      thinkingConfig: { thinkingLevel: request.thinkingLevel.toUpperCase() },
      // About the size of what was sent, so the answer goes back in without
      // being enlarged
      imageConfig: { imageSize: imageSizeForPixels(prepared.plan.sendWidth, prepared.plan.sendHeight) },
    },
  })
}

interface ApiPart {
  text?: string
  thought?: boolean
  inlineData?: { mimeType?: string; data?: string }
}
interface ApiResponse {
  candidates?: { content?: { parts?: ApiPart[] }; finishReason?: string }[]
  promptFeedback?: { blockReason?: string }
}

// Sends it. Failures come out the way the SDK's do, so the retry engine
// treats them alike: the HTTP status on the error, the API's own JSON as its
// text (see errors.ts). No time limit of its own — a picture can take
// minutes at the high thinking level; Stop ends it.
async function send(apiKey: string, modelId: string, body: string, signal: AbortSignal): Promise<ParsedResponse> {
  const response = await fetch(`${API}/${modelId}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body,
    signal,
  })
  if (!response.ok) {
    const text = (await response.text().catch(() => '')).trim()
    throw Object.assign(new Error(text || `HTTP ${response.status}`), { status: response.status })
  }
  let answer: ApiResponse
  try {
    answer = (await response.json()) as ApiResponse
  } catch (err) {
    if (signal.aborted) throw err
    return { images: [], finishReason: 'STOP', text: 'the answer could not be read' }
  }
  const candidate = answer.candidates?.[0]
  // (the model's thinking arrives as parts of its own: not results)
  const parts = (candidate?.content?.parts ?? []).filter((part) => !part.thought)
  const images = parts.flatMap((part): ParsedImagePart[] =>
    part.inlineData?.data && part.inlineData.mimeType?.startsWith('image/')
      ? [{ base64: part.inlineData.data, mimeType: part.inlineData.mimeType }]
      : [],
  )
  const text = parts
    .filter((part) => typeof part.text === 'string')
    .map((part) => part.text)
    .join(' ')
  return {
    images,
    blockReason: answer.promptFeedback?.blockReason,
    finishReason: candidate?.finishReason,
    text: text || undefined,
  }
}

// Stands in for the provider call of a painted edit: asks the model, and
// turns its answer into the composited picture before the retry engine sees
// it — or into a failed attempt when the answer can't be used, so the retry
// loop simply tries again. `inner` is only used in mock mode (no key, no
// network): it supplies the mock's pauses and refusals, and the "answer" is
// what was sent with the painted area's colours inverted.
export function makePaintCaller(
  inner: GenerateCaller,
  editor: PaintEditor,
  request: PaintRequest,
  mock: boolean,
): GenerateCaller {
  // The same for every attempt and every key (the key travels in a header)
  let body: Promise<string> | null = null
  return async (params, signal) => {
    let parsed: ParsedResponse
    if (mock) {
      parsed = await inner(params, signal)
      if (parsed.images.length > 0) parsed = { ...parsed, images: [await mockAnswer(editor.prepared)] }
    } else {
      body ??= requestBody(editor.prepared, request)
      parsed = await send(params.apiKey, request.modelId, await body, signal)
    }
    if (parsed.images.length === 0) return parsed
    const raw = parsed.images[0]
    let outcome: PaintComposite
    try {
      outcome = await untilAborted(editor.compose(raw.blob ?? base64ToBlob(raw.base64, raw.mimeType)), signal)
    } catch (err) {
      if (signal.aborted || err instanceof EditorDead) throw err
      return { images: [], finishReason: 'STOP', text: 'the answer could not be read' }
    }
    if (outcome.kind === 'reject') return { images: [], finishReason: 'STOP', text: outcome.reason }
    // The composite travels on as the bytes the compositor wrote
    const part: ParsedImagePart = { base64: '', mimeType: outcome.blob.type, blob: outcome.blob }
    editor.extras.set(part, outcome.info)
    return { ...parsed, images: [part] }
  }
}

async function mockAnswer(prepared: PaintPrepared): Promise<ParsedImagePart> {
  const [base, mask] = await Promise.all([createImageBitmap(prepared.base), createImageBitmap(prepared.mask)])
  try {
    const canvas = new OffscreenCanvas(base.width, base.height)
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(base, 0, 0)
    // White inverts what is under it, black leaves it alone
    ctx.globalCompositeOperation = 'difference'
    ctx.drawImage(mask, 0, 0, base.width, base.height)
    // (a JPEG, as the real model answers)
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 })
    canvas.width = canvas.height = 0
    return { base64: '', mimeType: blob.type, blob }
  } finally {
    base.close()
    mask.close()
  }
}
