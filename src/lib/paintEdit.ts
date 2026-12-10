// Pure pixel work for painted edits: no network, no UI. Runs in a Web Worker
// when it can (see paintEditClient.ts), so a 4K picture never freezes the page.
//
// A painted edit asks the model to change only the painted area (its "hard
// mask" editing). The model is trusted for the new content, not for leaving
// the rest alone: whatever it returns — a JPEG, another size, changes where
// it had no business — the picture that is kept is put together here, from
// the ORIGINAL's pixels everywhere and the answer's pixels inside the
// painted area only. The blend between the two lies entirely inside the
// paint, so nothing outside it moves by even one level.
import { distanceToSet } from './imageMath'
import {
  PAINT_TINT,
  drawStrokes,
  paintedBounds,
  planPaintEdit,
  sentShare,
  type PaintPlan,
  type PaintStroke,
  type PixelRect,
} from './paint'

// Width of the blend at the paint's edge, as a share of the picture's shorter
// side (and never more than a good half of how deep the paint goes: a thin
// stroke still takes the answer fully along its middle)
const FEATHER = 0.006
const FEATHER_MIN = 2
// How far the answer's shape may be from what was sent and still be pasted
const SHAPE_TOLERANCE = 0.03
const SHAPE_REJECT = 'the model changed the picture’s shape'
// Above this a lossless base image makes the request too large (inline data
// tops out near 20 MB, and the bytes travel as text a third longer)
const MAX_BASE_BYTES = 12 * 1024 * 1024
// Long sides of the small pictures made here: for comparing the answer with
// the original away from the paint, the tint that shows the painted area,
// and the picture in the chat bubble
const COMPARE_MAX = 512
const TINT_MAX = 768
const GUIDE_MAX = 640
// Away from the paint the answer should be the original. A level difference
// this large (on the small copies, where recompression noise has averaged
// out) is a real change …
const OUTSIDE_LEVELS = 24
// … and this much of them, or this much difference on average, is reported
const OUTSIDE_SHARE = 0.02
const OUTSIDE_MEAN = 6

export interface PaintJob {
  source: ImageBitmap
  // The picture as it is held (a whole picture is sent as these bytes)
  held: Blob
  width: number
  height: number
  strokes: PaintStroke[]
  plan: PaintPlan
  // The mask exactly as it was sent: 1 where it is white, row by row, at the
  // size sent. What is pasted goes by these very pixels, not by a second
  // drawing of the strokes (which lands a pixel differently here and there).
  mask: Uint8Array
  // The box around its white pixels, in pixels of the mask
  inked: PixelRect
  // The part that is sent has see-through pixels, and went laid on white
  flattened: boolean
}

// What is sent: the image the model edits and the black-and-white mask of
// the same size
export interface PaintSend {
  plan: PaintPlan
  // The picture's own size
  width: number
  height: number
  base: Blob
  mask: Blob
  // The part that is sent has see-through pixels: the model only takes a
  // picture without any, so `base` is that part laid on white
  flattened: boolean
}

// … and the small pictures that show the painted area
export interface PaintPrepared extends PaintSend {
  // A see-through tint of the painted area, to lay over the picture
  tint: Blob
  // The picture, small, with the painted area tinted
  guide: Blob
}

export interface PaintEditInfo {
  // The part of the picture that was sent, and at which size
  sent: PaintPlan
  // The answer has fewer pixels than the part it was pasted into, which was
  // enlarged to fit: the painted part is softer than the rest
  softer: boolean
  // The size the part was sent at, and the size the answer came at, as a
  // share of the part's own (1: its own size)
  sentShare: number
  answerShare: number
  answer: { width: number; height: number }
  // The answer differs from the original away from the paint (none of that
  // is in the result; the painted part may not line up with what is around it)
  outsideChanged: boolean
  outsideShare: number
  outsideMean: number
  // Average change inside the painted area, in levels
  insideChange: number
  // Width of the blend at the paint's edge, in picture pixels
  feather: number
  // The picture is see-through in the part that was sent: the model saw it
  // on white, and the painted part of the result is solid
  flattened: boolean
  // The answer came as a JPEG (a lossless one is what is asked for): the
  // painted part carries its compression
  jpeg?: boolean
}

export type PaintComposite =
  | { kind: 'ok'; blob: Blob; info: PaintEditInfo }
  // An answer that can't be used: one failed attempt. `shape`: because it
  // came in another shape than what was sent — which the next answer to the
  // same request will too
  | { kind: 'reject'; reason: string; shape?: boolean }

function discard(canvas: OffscreenCanvas): void {
  canvas.width = canvas.height = 0
}

const NOTHING_PAINTED = 'Nothing is painted — paint the area that may change first.'

// `modelShapes`: plan the part that is sent in one of the model's own shapes
// (see planPaintEdit)
export async function preparePaintEdit(
  source: Blob,
  strokes: PaintStroke[],
  modelShapes = false,
): Promise<{ job: PaintJob; prepared: PaintPrepared }> {
  const bitmap = await createImageBitmap(source)
  try {
    const { job, sent } = await planned(bitmap, source, strokes, modelShapes)
    const { tint, guide } = await renderViews(bitmap, strokes)
    return { job, prepared: { ...sent, tint, guide } }
  } catch (err) {
    bitmap.close()
    throw err
  }
}

// The same edit planned the other way (`modelShapes` or not), next to the
// job it was prepared as: both read the one decoded picture
export function replanPaintEdit(job: PaintJob, modelShapes: boolean): Promise<{ job: PaintJob; sent: PaintSend }> {
  return planned(job.source, job.held, job.strokes, modelShapes)
}

async function planned(
  bitmap: ImageBitmap,
  held: Blob,
  strokes: PaintStroke[],
  modelShapes: boolean,
): Promise<{ job: PaintJob; sent: PaintSend }> {
  const width = bitmap.width
  const height = bitmap.height
  const painted = paintedBounds(strokes, width, height)
  if (!painted) throw new Error(NOTHING_PAINTED)
  const plan = planPaintEdit(width, height, painted, modelShapes)
  if ('problem' in plan) throw new Error(plan.problem)
  const mask = await renderMask(strokes, width, height, plan)
  const { base, flattened } = await renderBase(held, bitmap, plan)
  return {
    job: { source: bitmap, held, width, height, strokes, plan, mask: mask.white, inked: mask.inked, flattened },
    sent: { plan, width, height, base, mask: mask.blob, flattened },
  }
}

// (jobs planned from one another share the decoded picture: release once)
export function releasePaintEdit(job: PaintJob): void {
  job.source.close()
}

// The mask: pure white where the paint is, pure black elsewhere, exactly the
// size of the image that is sent
async function renderMask(
  strokes: PaintStroke[],
  width: number,
  height: number,
  plan: PaintPlan,
): Promise<{ blob: Blob; white: Uint8Array; inked: PixelRect }> {
  const w = plan.sendWidth
  const h = plan.sendHeight
  const canvas = new OffscreenCanvas(w, h)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  drawStrokes(ctx, strokes, { width, height }, plan, { width: w, height: h })
  const image = ctx.getImageData(0, 0, w, h)
  const data = image.data
  const white = new Uint8Array(w * h)
  let x0 = w
  let y0 = h
  let x1 = -1
  let y1 = -1
  for (let p = 0; p < w * h; p++) {
    const i = p * 4
    const on = data[i + 3] > 127
    data[i] = data[i + 1] = data[i + 2] = on ? 255 : 0
    data[i + 3] = 255
    if (!on) continue
    white[p] = 1
    const x = p % w
    const y = (p - x) / w
    if (x < x0) x0 = x
    if (x > x1) x1 = x
    if (y < y0) y0 = y
    if (y > y1) y1 = y
  }
  if (x1 < 0) {
    discard(canvas)
    throw new Error(NOTHING_PAINTED)
  }
  ctx.putImageData(image, 0, 0)
  const blob = await canvas.convertToBlob({ type: 'image/png' })
  discard(canvas)
  return { blob, white, inked: { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 } }
}

// The part of the picture a plan sends, drawn at the size it is sent at
// (`read`: its pixels are going to be looked at)
function drawBase(bitmap: ImageBitmap, plan: PaintPlan, read = false): OffscreenCanvas {
  const canvas = new OffscreenCanvas(plan.sendWidth, plan.sendHeight)
  const ctx = canvas.getContext('2d', read ? { willReadFrequently: true } : undefined)!
  const exact = plan.sendWidth === plan.width && plan.sendHeight === plan.height
  ctx.imageSmoothingEnabled = !exact
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bitmap, plan.x, plan.y, plan.width, plan.height, 0, 0, plan.sendWidth, plan.sendHeight)
  return canvas
}

// Whether anything on a canvas is see-through, however faintly (read a
// strip at a time: the whole of a large canvas need not be held twice)
function hasClearPixels(canvas: OffscreenCanvas): boolean {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  const STRIP = 256
  for (let y = 0; y < canvas.height; y += STRIP) {
    const data = ctx.getImageData(0, y, canvas.width, Math.min(STRIP, canvas.height - y)).data
    for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true
  }
  return false
}

// The image the model edits. A whole picture goes as the bytes it is held
// in; a part of one is cut out losslessly. The model only edits a picture
// without see-through pixels (a request with one is rejected), so a part
// that has any is sent laid on white — the result is still made from the
// picture itself, and is see-through wherever nothing was painted.
async function renderBase(
  held: Blob,
  bitmap: ImageBitmap,
  plan: PaintPlan,
): Promise<{ base: Blob; flattened: boolean }> {
  const asHeld = held.type === 'image/png' || held.type === 'image/jpeg'
  const sendHeld = plan.whole && asHeld && held.size <= MAX_BASE_BYTES
  // (a JPEG has no see-through pixels: nothing to look for)
  if (sendHeld && held.type === 'image/jpeg') return { base: held, flattened: false }
  const canvas = drawBase(bitmap, plan, true)
  const flattened = hasClearPixels(canvas)
  if (sendHeld && !flattened) {
    discard(canvas)
    return { base: held, flattened }
  }
  if (flattened) {
    const ctx = canvas.getContext('2d')!
    ctx.globalCompositeOperation = 'destination-over'
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.globalCompositeOperation = 'source-over'
  }
  let blob = await canvas.convertToBlob({ type: 'image/png' })
  // (only what the model looks at: the result is made from the original)
  if (blob.size > MAX_BASE_BYTES) blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.95 })
  discard(canvas)
  return { base: blob, flattened }
}

async function renderViews(bitmap: ImageBitmap, strokes: PaintStroke[]): Promise<{ tint: Blob; guide: Blob }> {
  const width = bitmap.width
  const height = bitmap.height
  const whole = { x: 0, y: 0, width, height }
  const sized = (max: number) => {
    const scale = Math.min(1, max / Math.max(width, height))
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
  }
  const tinted = (size: { width: number; height: number }) => {
    const canvas = new OffscreenCanvas(size.width, size.height)
    const ctx = canvas.getContext('2d')!
    drawStrokes(ctx, strokes, { width, height }, whole, size)
    ctx.globalCompositeOperation = 'source-in'
    ctx.fillStyle = `rgba(${PAINT_TINT.r}, ${PAINT_TINT.g}, ${PAINT_TINT.b}, ${PAINT_TINT.a / 255})`
    ctx.fillRect(0, 0, size.width, size.height)
    return canvas
  }

  const tintCanvas = tinted(sized(TINT_MAX))
  const tint = await tintCanvas.convertToBlob({ type: 'image/png' })
  discard(tintCanvas)

  const small = sized(GUIDE_MAX)
  const guideCanvas = new OffscreenCanvas(small.width, small.height)
  const ctx = guideCanvas.getContext('2d')!
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, small.width, small.height)
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bitmap, 0, 0, small.width, small.height)
  const layer = tinted(small)
  ctx.drawImage(layer, 0, 0)
  discard(layer)
  const guide = await guideCanvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 })
  discard(guideCanvas)
  return { tint, guide }
}

// The picture that is kept: the original with the answer's pixels inside the
// painted area. Always a lossless PNG of the picture's own size — a JPEG
// would re-encode, and shift, every pixel the edit was meant to leave alone.
export async function composePaintEdit(job: PaintJob, answer: Blob): Promise<PaintComposite> {
  const { plan, width: W, height: H } = job
  let result: ImageBitmap
  try {
    result = await createImageBitmap(answer)
  } catch {
    return { kind: 'reject', reason: 'the answer could not be read' }
  }
  try {
    const sentShape = plan.sendWidth / plan.sendHeight
    if (Math.abs(result.width / result.height / sentShape - 1) > SHAPE_TOLERANCE) {
      return { kind: 'reject', reason: SHAPE_REJECT, shape: true }
    }
    const outside = await compareOutside(job, result)

    // Everything below happens inside the box around the paint (with a
    // little room, so the paint's edge is inside it) — the rest of the
    // picture is only ever copied
    const region = pasteRegion(job)
    const rw = region.width
    const rh = region.height
    const { weight, feather } = blendWeights(job, region)

    // The answer's pixels for that box. It may have come at another size:
    // then it is resampled to the picture's own, smoothly.
    const kx = result.width / plan.width
    const ky = result.height / plan.height
    const layer = new OffscreenCanvas(rw, rh)
    const lctx = layer.getContext('2d', { willReadFrequently: true })!
    lctx.imageSmoothingEnabled = !(kx === 1 && ky === 1)
    lctx.imageSmoothingQuality = 'high'
    lctx.drawImage(result, (region.x - plan.x) * kx, (region.y - plan.y) * ky, rw * kx, rh * ky, 0, 0, rw, rh)
    const answerSize = { width: result.width, height: result.height }
    // (read: the decoded answer is not needed again)
    result.close()
    const from = lctx.getImageData(0, 0, rw, rh).data
    discard(layer)

    const out = new OffscreenCanvas(W, H)
    const octx = out.getContext('2d', { willReadFrequently: true })!
    octx.drawImage(job.source, 0, 0)
    const base = octx.getImageData(region.x, region.y, rw, rh)
    const to = base.data
    let changed = 0
    let count = 0
    for (let p = 0; p < rw * rh; p++) {
      const a = weight[p]
      // (outside the paint nothing is written at all)
      if (a <= 0) continue
      const j = p * 4
      const wasSolid = to[j + 3]
      const nowSolid = from[j + 3]
      if (a >= 1 || (wasSolid === 255 && nowSolid === 255)) {
        for (let c = 0; c < 4; c++) {
          const was = to[j + c]
          const now = a >= 1 ? from[j + c] : Math.round(was + (from[j + c] - was) * a)
          if (c < 3) changed += Math.abs(now - was)
          to[j + c] = now
        }
      } else {
        // At the paint's edge of a see-through picture: each side counts for
        // as much as it is solid, so the colour stored under a clear pixel
        // (which is never seen) does not darken the edge
        const solid = wasSolid + (nowSolid - wasSolid) * a
        for (let c = 0; c < 3; c++) {
          const was = to[j + c]
          const now =
            solid > 0 ? Math.round((was * wasSolid * (1 - a) + from[j + c] * nowSolid * a) / solid) : was
          changed += Math.abs(now - was)
          to[j + c] = now
        }
        to[j + 3] = Math.round(solid)
      }
      count++
    }
    octx.putImageData(base, region.x, region.y)
    const blob = await out.convertToBlob({ type: 'image/png' })
    discard(out)
    return {
      kind: 'ok',
      blob,
      info: {
        sent: plan,
        softer: answerSize.width * answerSize.height < plan.width * plan.height,
        sentShare: sentShare(plan),
        answerShare: Math.min(answerSize.width / plan.width, answerSize.height / plan.height),
        answer: answerSize,
        outsideChanged: outside.share > OUTSIDE_SHARE || outside.mean > OUTSIDE_MEAN,
        outsideShare: outside.share,
        outsideMean: outside.mean,
        insideChange: count > 0 ? changed / (count * 3) : 0,
        feather,
        flattened: job.flattened,
        jpeg: answer.type === 'image/jpeg',
      },
    }
  } finally {
    result.close()
  }
}

// The box of the picture that holds everything white in the mask, with two
// pixels of room, in picture pixels. (It may reach past the part that was
// sent, never past the picture.)
function pasteRegion(job: PaintJob): PixelRect {
  const { plan, inked, width: W, height: H } = job
  const fx = plan.width / plan.sendWidth
  const fy = plan.height / plan.sendHeight
  const x0 = Math.max(0, plan.x + Math.floor(inked.x * fx) - 2)
  const y0 = Math.max(0, plan.y + Math.floor(inked.y * fy) - 2)
  const x1 = Math.min(W, plan.x + Math.ceil((inked.x + inked.width) * fx) + 2)
  const y1 = Math.min(H, plan.y + Math.ceil((inked.y + inked.height) * fy) + 2)
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
}

// How much of the answer each pixel of `region` takes: 0 outside the paint,
// rising from its edge to 1 a short way in. The paint is what the mask that
// was sent says it is. A part sent at its own size: exactly the mask's white
// pixels. A part sent at another size: where the strokes, drawn at the
// picture's own size, AND the mask, enlarged, both say paint — so nothing
// the model was told to preserve is ever pasted over. The picture's own edge
// is not an edge of the paint: paint that runs off the picture is taken
// fully there.
function blendWeights(job: PaintJob, region: PixelRect): { weight: Float32Array; feather: number } {
  const { plan, mask, width: W, height: H } = job
  const rw = region.width
  const rh = region.height
  const sw = plan.sendWidth
  const sh = plan.sendHeight
  const exact = sw === plan.width && sh === plan.height
  let drawn: Uint8ClampedArray | null = null
  if (!exact) {
    const canvas = new OffscreenCanvas(rw, rh)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    drawStrokes(ctx, job.strokes, { width: W, height: H }, region, { width: rw, height: rh })
    drawn = ctx.getImageData(0, 0, rw, rh).data
    discard(canvas)
  }
  const n = rw * rh
  const outside = new Uint8Array(n)
  for (let y = 0; y < rh; y++) {
    // The mask's row and column for this pixel (its centre, when the mask
    // has another size)
    const py = region.y - plan.y + y
    const my = exact ? py : Math.floor(((py + 0.5) * sh) / plan.height)
    for (let x = 0; x < rw; x++) {
      const p = y * rw + x
      const px = region.x - plan.x + x
      const mx = exact ? px : Math.floor(((px + 0.5) * sw) / plan.width)
      const white = px >= 0 && py >= 0 && mx < sw && my < sh && mask[my * sw + mx] === 1
      outside[p] = white && (!drawn || drawn[p * 4 + 3] > 127) ? 0 : 1
    }
  }
  // Depth into the paint becomes the weight in place
  const weight = distanceToSet(outside, rw, rh)
  let deepest = 0
  for (let p = 0; p < n; p++) if (!outside[p] && weight[p] > deepest) deepest = weight[p]
  const feather = Math.max(1, Math.min(Math.max(FEATHER_MIN, FEATHER * Math.min(W, H)), deepest * 0.6))
  for (let p = 0; p < n; p++) {
    if (outside[p]) {
      weight[p] = 0
      continue
    }
    const t = Math.min(1, weight[p] / feather)
    weight[p] = t * t * (3 - 2 * t)
  }
  return { weight, feather }
}

// How much the answer differs from what was sent, away from the paint. On
// small copies of both: enough to tell a changed or shifted picture from the
// faint noise of a re-encoded one.
async function compareOutside(job: PaintJob, result: ImageBitmap): Promise<{ share: number; mean: number }> {
  const { plan, width: W, height: H } = job
  const scale = Math.min(1, COMPARE_MAX / Math.max(plan.sendWidth, plan.sendHeight))
  const w = Math.max(1, Math.round(plan.sendWidth * scale))
  const h = Math.max(1, Math.round(plan.sendHeight * scale))
  // Both small copies are made the same way: a picture of its own, shrunk by
  // one and the same call. So what was sent is first drawn again as it went
  // (the part cut out, pixel for pixel when it went at its own size) —
  // shrinking a part straight out of the big picture gives other pixels than
  // shrinking the same part as a picture of its own, enough on line art to
  // look like a change.
  const sent = drawBase(job.source, plan).transferToImageBitmap()
  const mine = await smallCopy(sent, w, h)
  sent.close()
  const theirs = await smallCopy(result, w, h)

  const canvas = new OffscreenCanvas(w, h)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  // (two pixels wider than the paint: its edge blurs into its surroundings
  // on a small copy)
  drawStrokes(ctx, job.strokes, { width: W, height: H }, plan, { width: w, height: h }, 2)
  const paint = ctx.getImageData(0, 0, w, h).data
  discard(canvas)

  // As shown, not as stored: what a see-through pixel's colour is stored as
  // says nothing where none of it shows. And as shown on black and on white
  // alike — an answer may come back with the clear parts filled in, and that
  // is no change to the picture. The background on which the two differ
  // least is the one that counts.
  let count = 0
  const large = [0, 0]
  const sum = [0, 0]
  for (let p = 0; p < w * h; p++) {
    const j = p * 4
    if (paint[j + 3] > 0) continue
    const am = mine[j + 3] / 255
    const at = theirs[j + 3] / 255
    count++
    for (let ground = 0; ground < 2; ground++) {
      const under = ground * 255
      let d = 0
      for (let c = 0; c < 3; c++) {
        const a = mine[j + c] * am + under * (1 - am)
        const b = theirs[j + c] * at + under * (1 - at)
        d = Math.max(d, Math.abs(a - b))
      }
      sum[ground] += d
      if (d > OUTSIDE_LEVELS) large[ground]++
    }
  }
  if (count === 0) return { share: 0, mean: 0 }
  const ground = sum[0] <= sum[1] ? 0 : 1
  return { share: large[ground] / count, mean: sum[ground] / count }
}

// A picture shrunk to w×h by the browser's best resampling
async function smallCopy(picture: ImageBitmap, w: number, h: number): Promise<Uint8ClampedArray> {
  const canvas = new OffscreenCanvas(w, h)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  let small: ImageBitmap | null = null
  try {
    small = await createImageBitmap(picture, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' })
    ctx.drawImage(small, 0, 0)
  } catch {
    // (a browser that can't resize this way: its canvas does it)
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(picture, 0, 0, w, h)
  } finally {
    small?.close()
  }
  const data = ctx.getImageData(0, 0, w, h).data
  discard(canvas)
  return data
}
