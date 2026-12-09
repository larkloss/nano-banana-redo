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
  width: number
  height: number
  strokes: PaintStroke[]
  plan: PaintPlan
  // The box around the paint, in picture pixels
  painted: PixelRect
}

// What is sent, and the small pictures that show the painted area
export interface PaintPrepared {
  plan: PaintPlan
  // The picture's own size
  width: number
  height: number
  // The image the model edits, and the black-and-white mask of the same size
  base: Blob
  mask: Blob
  // A see-through tint of the painted area, to lay over the picture
  tint: Blob
  // The picture, small, with the painted area tinted
  guide: Blob
}

export interface PaintEditInfo {
  // The part of the picture that was sent, and at which size
  sent: PaintPlan
  // It had to be sent smaller than it is: the painted part is softer
  softer: boolean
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
}

export type PaintComposite =
  | { kind: 'ok'; blob: Blob; info: PaintEditInfo }
  // An answer that can't be used: one failed attempt
  | { kind: 'reject'; reason: string }

function discard(canvas: OffscreenCanvas): void {
  canvas.width = canvas.height = 0
}

export async function preparePaintEdit(
  source: Blob,
  strokes: PaintStroke[],
): Promise<{ job: PaintJob; prepared: PaintPrepared }> {
  const bitmap = await createImageBitmap(source)
  try {
    const width = bitmap.width
    const height = bitmap.height
    const painted = paintedBounds(strokes, width, height)
    if (!painted) throw new Error('Nothing is painted — paint the area that may change first.')
    const plan = planPaintEdit(width, height, painted)
    if ('problem' in plan) throw new Error(plan.problem)

    const mask = await renderMask(strokes, width, height, plan)
    const base = await renderBase(source, bitmap, plan)
    const { tint, guide } = await renderViews(bitmap, strokes)
    return {
      job: { source: bitmap, width, height, strokes, plan, painted },
      prepared: { plan, width, height, base, mask, tint, guide },
    }
  } catch (err) {
    bitmap.close()
    throw err
  }
}

export function releasePaintEdit(job: PaintJob): void {
  job.source.close()
}

// The mask: pure white where the paint is, pure black elsewhere, exactly the
// size of the image that is sent
async function renderMask(strokes: PaintStroke[], width: number, height: number, plan: PaintPlan): Promise<Blob> {
  const canvas = new OffscreenCanvas(plan.sendWidth, plan.sendHeight)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  drawStrokes(ctx, strokes, { width, height }, plan, { width: plan.sendWidth, height: plan.sendHeight })
  const image = ctx.getImageData(0, 0, plan.sendWidth, plan.sendHeight)
  const data = image.data
  let white = 0
  for (let i = 0; i < data.length; i += 4) {
    const on = data[i + 3] > 127
    if (on) white++
    data[i] = data[i + 1] = data[i + 2] = on ? 255 : 0
    data[i + 3] = 255
  }
  if (white === 0) {
    discard(canvas)
    throw new Error('Nothing is painted — paint the area that may change first.')
  }
  ctx.putImageData(image, 0, 0)
  const blob = await canvas.convertToBlob({ type: 'image/png' })
  discard(canvas)
  return blob
}

// The image the model edits. A whole picture goes as the bytes it is held
// in; a part of one is cut out losslessly.
async function renderBase(source: Blob, bitmap: ImageBitmap, plan: PaintPlan): Promise<Blob> {
  const asHeld = source.type === 'image/png' || source.type === 'image/jpeg'
  if (plan.whole && asHeld && source.size <= MAX_BASE_BYTES) return source
  const canvas = new OffscreenCanvas(plan.sendWidth, plan.sendHeight)
  const ctx = canvas.getContext('2d')!
  const exact = plan.sendWidth === plan.width && plan.sendHeight === plan.height
  ctx.imageSmoothingEnabled = !exact
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bitmap, plan.x, plan.y, plan.width, plan.height, 0, 0, plan.sendWidth, plan.sendHeight)
  let blob = await canvas.convertToBlob({ type: 'image/png' })
  // (only what the model looks at: the result is made from the original)
  if (blob.size > MAX_BASE_BYTES) blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.95 })
  discard(canvas)
  return blob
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
      return { kind: 'reject', reason: SHAPE_REJECT }
    }
    const outside = await compareOutside(job, result)

    // Everything below happens inside the box around the paint (with a
    // little room, so the paint's edge is inside it) — the rest of the
    // picture is only ever copied
    const region = clip(grow(job.painted, 2), plan)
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
      for (let c = 0; c < 4; c++) {
        const was = to[j + c]
        const now = a >= 1 ? from[j + c] : Math.round(was + (from[j + c] - was) * a)
        if (c < 3) changed += Math.abs(now - was)
        to[j + c] = now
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
        softer: plan.sendWidth < plan.width || plan.sendHeight < plan.height,
        answer: answerSize,
        outsideChanged: outside.share > OUTSIDE_SHARE || outside.mean > OUTSIDE_MEAN,
        outsideShare: outside.share,
        outsideMean: outside.mean,
        insideChange: count > 0 ? changed / (count * 3) : 0,
        feather,
      },
    }
  } finally {
    result.close()
  }
}

const grow = (r: PixelRect, by: number): PixelRect => ({
  x: r.x - by,
  y: r.y - by,
  width: r.width + 2 * by,
  height: r.height + 2 * by,
})

function clip(r: PixelRect, to: PixelRect): PixelRect {
  const x = Math.max(r.x, to.x)
  const y = Math.max(r.y, to.y)
  return {
    x,
    y,
    width: Math.min(r.x + r.width, to.x + to.width) - x,
    height: Math.min(r.y + r.height, to.y + to.height) - y,
  }
}

// How much of the answer each pixel of `region` takes: 0 outside the paint,
// rising from its edge to 1 a short way in. The picture's own edge is not an
// edge of the paint: paint that runs off the picture is taken fully there.
function blendWeights(job: PaintJob, region: PixelRect): { weight: Float32Array; feather: number } {
  const { width: W, height: H } = job
  const rw = region.width
  const rh = region.height
  const canvas = new OffscreenCanvas(rw, rh)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  drawStrokes(ctx, job.strokes, { width: W, height: H }, region, { width: rw, height: rh })
  const alpha = ctx.getImageData(0, 0, rw, rh).data
  discard(canvas)
  const n = rw * rh
  const outside = new Uint8Array(n)
  for (let p = 0; p < n; p++) outside[p] = alpha[p * 4 + 3] > 127 ? 0 : 1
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
  const mine = await smallCopy(job.source, plan, w, h)
  const theirs = await smallCopy(result, { x: 0, y: 0, width: result.width, height: result.height }, w, h)

  const canvas = new OffscreenCanvas(w, h)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  // (two pixels wider than the paint: its edge blurs into its surroundings
  // on a small copy)
  drawStrokes(ctx, job.strokes, { width: W, height: H }, plan, { width: w, height: h }, 2)
  const paint = ctx.getImageData(0, 0, w, h).data
  discard(canvas)

  let count = 0
  let large = 0
  let sum = 0
  for (let p = 0; p < w * h; p++) {
    const j = p * 4
    if (paint[j + 3] > 0) continue
    const d = Math.max(
      Math.abs(mine[j] - theirs[j]),
      Math.abs(mine[j + 1] - theirs[j + 1]),
      Math.abs(mine[j + 2] - theirs[j + 2]),
    )
    count++
    sum += d
    if (d > OUTSIDE_LEVELS) large++
  }
  return count > 0 ? { share: large / count, mean: sum / count } : { share: 0, mean: 0 }
}

// `rect` of a picture, shrunk to w×h by the browser's best resampling
async function smallCopy(source: ImageBitmap, rect: PixelRect, w: number, h: number): Promise<Uint8ClampedArray> {
  const canvas = new OffscreenCanvas(w, h)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  let small: ImageBitmap | null = null
  try {
    small = await createImageBitmap(source, rect.x, rect.y, rect.width, rect.height, {
      resizeWidth: w,
      resizeHeight: h,
      resizeQuality: 'high',
    })
    ctx.drawImage(small, 0, 0)
  } catch {
    // (a browser that can't resize while cutting: its canvas does it)
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(source, rect.x, rect.y, rect.width, rect.height, 0, 0, w, h)
  } finally {
    small?.close()
  }
  const data = ctx.getImageData(0, 0, w, h).data
  discard(canvas)
  return data
}
