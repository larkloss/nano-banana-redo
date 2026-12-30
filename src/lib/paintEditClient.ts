import type { GenerateCaller, GenerateParams } from './gemini'
import type { ImageSize, ParsedImagePart, ParsedResponse, ThinkingChoice } from '../types'
import type { PaintPlan, PaintStroke } from './paint'
import { base64ToBlob } from './imageUtils'
import { blobToBase64 } from '../edit/lib/mask'
import { EditorDead, untilAborted } from './localEditClient'
import {
  composePaintEdit,
  preparePaintEdit,
  replanPaintEdit,
  releasePaintEdit,
  type PaintComposite,
  type PaintEditInfo,
  type PaintPrepared,
  type PaintSend,
} from './paintEdit'
import { answerLimitMs, readText, sentWithin, type Sent } from './answerLimit'
import { PNG_ANSWER, vertexGenerate, type SafetySetting } from './vertex'
import PaintEditWorker from './paintEdit.worker?worker&inline'

// What this page has learned about the model, for as long as it is open.
//
// A part of any shape is sent as long as nothing says otherwise. Once the
// model has answered such a part in a shape of its own — and then answered a
// part in one of its own shapes properly — painted edits are planned in its
// shapes from the start (see planPaintEdit).
let modelShapesOnly = false
// A lossless answer is asked for until the API has refused the request with
// that field and taken the same request without it
let askForPng = true

// Whether painted edits are planned in the model's own shapes by now (the
// studio plans ahead of Apply the same way the edit will be)
export const paintsInModelShapes = () => modelShapesOnly

// One painted edit: what is sent for it (the image, the mask), and the
// compositor that turns each answer into the picture that is kept. The pixel
// work runs in a Web Worker so the page stays responsive; if a worker can't
// be started (an unusual browser setup), it runs here instead, less smoothly.
export interface PaintEditor {
  prepared: PaintPrepared
  // Whether `prepared` is planned in the model's own shapes
  modelShapes: boolean
  // The same edit planned in the model's own shapes: made when an answer
  // shows the need, once. Fails with what is wrong when no part in such a
  // shape holds the painted area.
  reshape(): Promise<PaintSend>
  // `reshaped`: the answer is to what `reshape` made
  compose(answer: Blob, reshaped?: boolean): Promise<PaintComposite>
  release(): void
  // What is known about each composite, by the part it travels as
  extras: WeakMap<ParsedImagePart, PaintEditInfo>
  // Set when the answers showed that this edit can't work (the model won't
  // keep to the shape it is sent) — the run ends with it
  problem: string | null
}

// Throws what is wrong with the edit itself (nothing painted, a picture too
// small), in words for the user
export async function createPaintEditor(source: Blob, strokes: PaintStroke[]): Promise<PaintEditor> {
  const modelShapes = modelShapesOnly
  try {
    return await workerEditor(source, strokes, modelShapes)
  } catch {
    return inThreadEditor(source, strokes, modelShapes)
  }
}

// Made at most once, also when asked for by several answers at a time
function once<T>(make: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | null = null
  return () => (made ??= make())
}

async function workerEditor(source: Blob, strokes: PaintStroke[], modelShapes: boolean): Promise<PaintEditor> {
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
    prepared = await call<PaintPrepared>({ type: 'prepare', source, strokes, modelShapes })
  } catch (err) {
    worker.terminate()
    throw err
  }
  return {
    prepared,
    modelShapes,
    reshape: once(() => call<PaintSend>({ type: 'replan', modelShapes: true })),
    compose: (answer, reshaped = false) => call<PaintComposite>({ type: 'compose', answer, replanned: reshaped }),
    // Also drops any composite still being worked on
    release: () => {
      worker.terminate()
      fail(new EditorDead('released'))
    },
    extras: new WeakMap(),
    problem: null,
  }
}

async function inThreadEditor(source: Blob, strokes: PaintStroke[], modelShapes: boolean): Promise<PaintEditor> {
  const { job, prepared } = await preparePaintEdit(source, strokes, modelShapes)
  const reshape = once(() => replanPaintEdit(job, true))
  return {
    prepared,
    modelShapes,
    reshape: async () => (await reshape()).sent,
    compose: async (answer, reshaped = false) => composePaintEdit(reshaped ? (await reshape()).job : job, answer),
    release: () => releasePaintEdit(job),
    extras: new WeakMap(),
    problem: null,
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
//
// Through Vertex AI (Google Cloud) the same parts go to its own endpoint
// (see vertex.ts), with what differs there: the turn is marked as the
// user's, the people settings ride along, a lossless answer is asked for by
// another name, and no answer size is sent — the answer always has the base
// image's size there, and a size above 2K would be refused.
// ---------------------------------------------------------------------------

const API = 'https://generativelanguage.googleapis.com/v1beta/models'

export interface PaintRequest {
  modelId: string
  // The user's instruction for the painted area
  instruction: string
  thinkingLevel: ThinkingChoice
  // Set when the edit goes through Vertex AI: the people settings, as the
  // imageConfig fields they are sent as (peopleConfig in vertex.ts), and the
  // content filters (filtersConfig)
  vertex?: { people: Record<string, string>; filters: { safetySettings?: SafetySetting[] } }
}

// The instruction as the model gets it
export function buildPaintPrompt(instruction: string): string {
  return [
    `Edit only inside the masked area of the image: ${instruction}`,
    'Match the lighting, colours, grain and style of what is around the masked area, so the edit blends in.',
  ].join('\n')
}

// The 1K sizes Nano Banana 3 draws, one for each shape it answers in
const MODEL_1K_SIZES: [number, number][] = [
  [1024, 1024],
  [512, 2048],
  [2048, 512],
  [352, 2816],
  [2816, 352],
  [832, 1248],
  [1248, 832],
  [864, 1152],
  [1152, 864],
  [895, 1120],
  [1120, 895],
  [756, 1344],
  [1344, 756],
  [1493, 640],
]

// The answer size to ask for: the smallest the model has that is not smaller
// than what is sent, so the answer goes back in without being enlarged. "1K"
// only when what is sent fits inside one of its 1K pictures (a little over,
// and a 1K answer would come back smaller than the part); a base image is
// never larger than its "2K" ones.
export function paintImageSize(plan: PaintPlan): ImageSize {
  return MODEL_1K_SIZES.some(([w, h]) => plan.sendWidth <= w && plan.sendHeight <= h) ? '1K' : '2K'
}

// `png`: ask for a lossless answer (otherwise the painted part arrives as a
// JPEG, with its artefacts, next to lossless surroundings)
async function requestBody(send: PaintSend, request: PaintRequest, png: boolean): Promise<string> {
  const [base, mask] = await Promise.all([blobToBase64(send.base), blobToBase64(send.mask)])
  const parts = [
    {
      inlineData: { mimeType: send.base.type || 'image/png', data: base },
      imageMetadata: { referenceType: 'BASE_IMAGE' },
    },
    { inlineData: { mimeType: 'image/png', data: mask }, imageMetadata: { referenceType: 'MASK' } },
    { text: buildPaintPrompt(request.instruction) },
  ]
  if (request.vertex) {
    return JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: ['TEXT', 'IMAGE'],
        thinkingConfig: { thinkingLevel: request.thinkingLevel.toUpperCase() },
        imageConfig: { ...request.vertex.people, ...PNG_ANSWER },
      },
      ...request.vertex.filters,
    })
  }
  return JSON.stringify({
    contents: [{ parts }],
    generationConfig: {
      responseModalities: ['TEXT', 'IMAGE'],
      thinkingConfig: { thinkingLevel: request.thinkingLevel.toUpperCase() },
      imageConfig: { imageSize: paintImageSize(send.plan) },
      ...(png ? { responseFormat: { image: { mimeType: 'IMAGE_PNG' } } } : {}),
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
// text (see errors.ts). Under the limit every request has (answerLimit.ts):
// a picture can take minutes at the high thinking level, and the limit
// leaves room for that; one that gets no answer at all is sent again.
function post(
  apiKey: string,
  modelId: string,
  body: string,
  signal: AbortSignal,
  onSent?: (sent: Sent) => void,
): Promise<ParsedResponse> {
  return sentWithin(signal, answerLimitMs(undefined, body.length), onSent, (limited, alive) =>
    exchange(apiKey, modelId, body, limited, alive),
  )
}
async function exchange(
  apiKey: string,
  modelId: string,
  body: string,
  signal: AbortSignal,
  alive: () => void,
): Promise<ParsedResponse> {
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
    answer = JSON.parse(await readText(response, alive)) as ApiResponse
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

// What the turn says when the model won't keep to the shape it is sent. (No
// figures in it: the retry engine reads three-digit numbers in an error as
// an HTTP status.)
const wrongShape = (again: boolean) =>
  'Nano Banana 3 answered with a picture of another shape than it was sent' +
  (again ? ' — also when it was sent a part in one of its own shapes' : '') +
  ', so the answer can’t be pasted into the painted area. Paint a smaller area, or one spot at a time.'

const samePlan = (a: PaintPlan, b: PaintPlan) =>
  a.x === b.x &&
  a.y === b.y &&
  a.width === b.width &&
  a.height === b.height &&
  a.sendWidth === b.sendWidth &&
  a.sendHeight === b.sendHeight

// Stands in for the provider call of a painted edit: asks the model, and
// turns its answer into the composited picture before the retry engine sees
// it — or into a failed attempt when the answer can't be used, so the retry
// loop simply tries again. `inner` is only used in mock mode (no key, no
// network): it supplies the mock's pauses and refusals, and the "answer" is
// what was sent with the painted area's colours inverted.
//
// An answer in another shape than what was sent is not such a failed
// attempt: the next answer to the same request would come in that shape
// too, and every one is paid for. The first time, the edit is planned again
// in the model's own shapes and that is sent, once. If the answer to it
// fits, the page plans that way from then on. If it is off as well — or no
// part in such a shape holds the painted area — the edit ends there, for
// every key.
export function makePaintCaller(
  inner: GenerateCaller,
  editor: PaintEditor,
  request: PaintRequest,
  mock: boolean,
): GenerateCaller {
  // What goes instead of `editor.prepared` once an answer has asked for it:
  // every later call (any key) sends this
  let reshaped: PaintSend | null = null
  // The same for every attempt and every key (the key travels in a header)
  const bodies = new Map<string, Promise<string>>()
  const body = (send: PaintSend, png: boolean) => {
    const name = `${send === reshaped ? 'reshaped' : 'prepared'} ${png}`
    let made = bodies.get(name)
    if (!made) bodies.set(name, (made = requestBody(send, request, png)))
    return made
  }

  const ask = async (send: PaintSend, params: GenerateParams, signal: AbortSignal): Promise<ParsedResponse> => {
    if (mock) {
      const parsed = await inner(params, signal)
      return parsed.images.length > 0 ? { ...parsed, images: [await mockAnswer(send)] } : parsed
    }
    // Through Vertex AI: signed with the Google sign-in, always for a PNG
    if (request.vertex) {
      return vertexGenerate(request.modelId, await body(send, true), signal, {
        enough: params.enough,
        onSent: params.onSent,
      })
    }
    const png = askForPng
    try {
      return await post(params.apiKey, request.modelId, await body(send, png), signal, params.onSent)
    } catch (err) {
      if (!png || (err as { status?: unknown } | null)?.status !== 400) throw err
      // Refused as a broken request, with the field for a lossless answer
      // in it: that field may be why (a refused request costs nothing). Once
      // more without it — and if this goes through, never with it again. If
      // it is refused too, that refusal is the one reported.
      const parsed = await post(params.apiKey, request.modelId, await body(send, false), signal, params.onSent)
      askForPng = false
      return parsed
    }
  }

  // The answer's picture composited, or null when it can't be read
  const compose = async (parsed: ParsedResponse, toReshaped: boolean, signal: AbortSignal) => {
    const raw = parsed.images[0]
    try {
      return await untilAborted(
        editor.compose(raw.blob ?? base64ToBlob(raw.base64, raw.mimeType), toReshaped),
        signal,
      )
    } catch (err) {
      if (signal.aborted || err instanceof EditorDead) throw err
      return null
    }
  }
  const end = (problem: string): never => {
    editor.problem = problem
    // No status, no "network": the engine treats it as fatal for this key
    throw new Error(problem)
  }
  const unreadable: ParsedResponse = { images: [], finishReason: 'STOP', text: 'the answer could not be read' }

  return async (params, signal) => {
    // (ended by another key's answer: nothing more is sent)
    if (editor.problem) throw new Error(editor.problem)
    let toReshaped = reshaped !== null
    let parsed = await ask(reshaped ?? editor.prepared, params, signal)
    if (parsed.images.length === 0) return parsed
    let outcome = await compose(parsed, toReshaped, signal)
    if (outcome?.kind === 'reject' && outcome.shape) {
      // Already in one of the model's shapes: nothing else to send
      if (toReshaped || editor.modelShapes) return end(wrongShape(toReshaped))
      let next: PaintSend | null = null
      try {
        next = reshaped ?? (await untilAborted(editor.reshape(), signal))
      } catch (err) {
        if (signal.aborted || err instanceof EditorDead) throw err
        // (no part in a shape of the model's holds the painted area)
      }
      if (!next || samePlan(next.plan, editor.prepared.plan)) return end(wrongShape(false))
      reshaped = next
      toReshaped = true
      parsed = await ask(next, params, signal)
      if (parsed.images.length === 0) return parsed
      outcome = await compose(parsed, true, signal)
      if (outcome?.kind === 'reject' && outcome.shape) return end(wrongShape(true))
    }
    if (!outcome) return unreadable
    if (outcome.kind === 'reject') return { images: [], finishReason: 'STOP', text: outcome.reason }
    // (a part in the model's shape came back in that shape: from now on)
    if (toReshaped) modelShapesOnly = true
    // The composite travels on as the bytes the compositor wrote
    const part: ParsedImagePart = { base64: '', mimeType: outcome.blob.type, blob: outcome.blob }
    editor.extras.set(part, outcome.info)
    return { ...parsed, images: [part] }
  }
}

async function mockAnswer(send: PaintSend): Promise<ParsedImagePart> {
  const [base, mask] = await Promise.all([createImageBitmap(send.base), createImageBitmap(send.mask)])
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
