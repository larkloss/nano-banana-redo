// A painted area: the part of a picture the user allows an edit to change.
// Painted with a round brush; kept as the strokes themselves, in fractions of
// the picture, so the same area can be drawn at any size — on screen at any
// zoom, as the mask a model is sent, and at the picture's own resolution
// when the answer is pasted back.

export interface PaintStroke {
  // Where the brush went, 0–1 across and down the picture (a stroke may run
  // a little past its edges)
  points: { x: number; y: number }[]
  // Brush radius, as a share of the picture's shorter side
  r: number
  // Takes paint away instead of adding it
  erase: boolean
}

// Brush sizes, as a share of the picture's shorter side
export const BRUSH_SIZES = [
  { label: 'S', r: 0.02 },
  { label: 'M', r: 0.045 },
  { label: 'L', r: 0.09 },
]

// Colour of painted areas wherever they are shown (the same pink as "what
// changed" on an "only around arrows" result)
export const PAINT_TINT = { r: 217, g: 70, b: 239, a: 140 }

// A rectangle of the picture, in its own pixels
export interface PixelRect {
  x: number
  y: number
  width: number
  height: number
}

type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

// Draws the painted area as opaque white on a canvas that is transparent
// elsewhere (the area is the canvas's alpha). `view` is the part of the
// picture the canvas shows, `out` the canvas's size. `grow` widens the area
// by that many canvas pixels (and narrows what was erased by as many).
export function drawStrokes(
  ctx: Context,
  strokes: PaintStroke[],
  picture: { width: number; height: number },
  view: PixelRect,
  out: { width: number; height: number },
  grow = 0,
): void {
  const kx = out.width / view.width
  const ky = out.height / view.height
  const unit = Math.min(picture.width, picture.height)
  ctx.save()
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.strokeStyle = '#ffffff'
  ctx.fillStyle = '#ffffff'
  for (const stroke of strokes) {
    const r = stroke.r * unit * ((kx + ky) / 2) + (stroke.erase ? -grow : grow)
    const [first, ...rest] = stroke.points
    if (!first || r <= 0) continue
    ctx.globalCompositeOperation = stroke.erase ? 'destination-out' : 'source-over'
    const x = (p: { x: number }) => (p.x * picture.width - view.x) * kx
    const y = (p: { y: number }) => (p.y * picture.height - view.y) * ky
    // The dab where the brush went down (a canvas draws nothing for a line
    // of no length), then the line it was dragged along
    ctx.beginPath()
    ctx.arc(x(first), y(first), r, 0, Math.PI * 2)
    ctx.fill()
    if (rest.length === 0) continue
    ctx.lineWidth = 2 * r
    ctx.beginPath()
    ctx.moveTo(x(first), y(first))
    for (const p of rest) ctx.lineTo(x(p), y(p))
    ctx.stroke()
  }
  ctx.restore()
}

// Long side of the small copy the painted area is measured on
const MEASURE_MAX = 1024

// The box around everything painted, in picture pixels — a little generous,
// never too small. Null when nothing is painted (or all of it was erased).
export function paintedBounds(strokes: PaintStroke[], width: number, height: number): PixelRect | null {
  if (!strokes.some((s) => !s.erase && s.points.length > 0)) return null
  const scale = Math.min(1, MEASURE_MAX / Math.max(width, height))
  const w = Math.max(1, Math.round(width * scale))
  const h = Math.max(1, Math.round(height * scale))
  const canvas = new OffscreenCanvas(w, h)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  drawStrokes(ctx, strokes, { width, height }, { x: 0, y: 0, width, height }, { width: w, height: h })
  const data = ctx.getImageData(0, 0, w, h).data
  canvas.width = canvas.height = 0
  let x0 = w
  let y0 = h
  let x1 = -1
  let y1 = -1
  let solid = false
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const alpha = data[(y * w + x) * 4 + 3]
      if (alpha === 0) continue
      if (alpha > 127) solid = true
      if (x < x0) x0 = x
      if (x > x1) x1 = x
      if (y < y0) y0 = y
      if (y > y1) y1 = y
    }
  }
  if (!solid) return null
  // One small-copy pixel of slack either way, so the box holds every painted
  // pixel of the full-size picture too
  const left = Math.max(0, Math.floor(((x0 - 1) * width) / w) - 2)
  const top = Math.max(0, Math.floor(((y0 - 1) * height) / h) - 2)
  const right = Math.min(width, Math.ceil(((x1 + 2) * width) / w) + 2)
  const bottom = Math.min(height, Math.ceil(((y1 + 2) * height) / h) + 2)
  return { x: left, y: top, width: right - left, height: bottom - top }
}

// Whether anything is painted (for enabling "Apply"): the same question as
// `paintedBounds`, for a picture of this shape whose size is not at hand
export function hasPaint(strokes: PaintStroke[], aspect: number): boolean {
  if (typeof OffscreenCanvas === 'undefined') return strokes.some((s) => !s.erase)
  const shape = aspect > 0 && Number.isFinite(aspect) ? aspect : 1
  const width = shape >= 1 ? 320 : Math.max(8, Math.round(320 * shape))
  const height = shape >= 1 ? Math.max(8, Math.round(320 / shape)) : 320
  return paintedBounds(strokes, width, height) !== null
}

// ---------------------------------------------------------------------------
// What is sent
//
// The model edits a "base image" under a mask of the same size. That image
// has limits: at least 512 px on each side, no more pixels than a 2K picture
// (taken here as 2048 × 2048, and no side over 4096), and no longer than 8:1.
// A picture within them is sent whole. A larger one (4K) is not shrunk to
// fit — that would hand back a soft patch — but cut: the painted area with
// as much of the picture around it as the limits allow, at the picture's own
// resolution. Only a painted area too large even for that is sent smaller.
// ---------------------------------------------------------------------------

export const PAINT_MIN_SIDE = 512
const PIXEL_BUDGET = 2048 * 2048
const MAX_SIDE = 4096
const MAX_SHAPE = 8

export interface PaintPlan extends PixelRect {
  // (x, y, width, height: the part of the picture that is sent)
  // The size it is sent at — its own, unless it had to be made smaller
  sendWidth: number
  sendHeight: number
  // The whole picture goes
  whole: boolean
}

const shapeOf = (w: number, h: number) => Math.max(w / h, h / w)
const withinLimits = (w: number, h: number) =>
  w * h <= PIXEL_BUDGET && Math.max(w, h) <= MAX_SIDE && shapeOf(w, h) <= MAX_SHAPE

// Why a picture of this size can't be edited by painting, if it can't
export function paintProblem(width: number, height: number): string | null {
  if (Math.min(width, height) >= PAINT_MIN_SIDE) return null
  return (
    `Painted edits need a picture of at least ${PAINT_MIN_SIDE} px on its shorter side — ` +
    `this one is ${width}×${height}.`
  )
}

export function planPaintEdit(width: number, height: number, painted: PixelRect): PaintPlan | { problem: string } {
  const problem = paintProblem(width, height)
  if (problem) return { problem }
  if (withinLimits(width, height)) {
    return { x: 0, y: 0, width, height, sendWidth: width, sendHeight: height, whole: true }
  }

  // The least that goes: the painted area with a quarter of its size around
  // it on every side, and never under the smallest size the model takes
  let w = Math.min(width, Math.max(PAINT_MIN_SIDE, painted.width + 2 * Math.ceil(painted.width / 4)))
  let h = Math.min(height, Math.max(PAINT_MIN_SIDE, painted.height + 2 * Math.ceil(painted.height / 4)))
  if (w / h > MAX_SHAPE) h = Math.min(height, Math.ceil(w / MAX_SHAPE))
  if (h / w > MAX_SHAPE) w = Math.min(width, Math.ceil(h / MAX_SHAPE))
  if (shapeOf(w, h) > MAX_SHAPE) {
    return { problem: 'The painted area is too long and thin for this picture — paint a shorter stretch at a time.' }
  }

  let sendWidth: number
  let sendHeight: number
  if (withinLimits(w, h)) {
    // There is room for more of the picture around it: a square of the
    // largest size where that fits, otherwise whatever the limits leave
    const mostW = Math.min(width, MAX_SIDE)
    const mostH = Math.min(height, MAX_SIDE)
    const side = Math.floor(Math.sqrt(PIXEL_BUDGET))
    let gw = Math.min(mostW, Math.max(w, side))
    let gh = Math.min(mostH, Math.max(h, side))
    if (gw * gh > PIXEL_BUDGET) {
      if (gw > side) gh = Math.max(h, Math.floor(PIXEL_BUDGET / gw))
      else gw = Math.max(w, Math.floor(PIXEL_BUDGET / gh))
    } else if (gh === mostH && gw < mostW) {
      gw = Math.min(mostW, Math.floor(PIXEL_BUDGET / gh))
    } else if (gw === mostW && gh < mostH) {
      gh = Math.min(mostH, Math.floor(PIXEL_BUDGET / gw))
    }
    if (gw / gh > MAX_SHAPE) gw = gh * MAX_SHAPE
    if (gh / gw > MAX_SHAPE) gh = gw * MAX_SHAPE
    w = sendWidth = gw
    h = sendHeight = gh
  } else {
    // Too much painted to go at full size: this part of the picture, made
    // as small as it has to be
    const scale = Math.min(Math.sqrt(PIXEL_BUDGET / (w * h)), MAX_SIDE / w, MAX_SIDE / h)
    sendWidth = Math.max(PAINT_MIN_SIDE, Math.floor(w * scale))
    sendHeight = Math.max(PAINT_MIN_SIDE, Math.floor(h * scale))
  }

  // Centred on the painted area, as far as the picture's edges allow
  const x = Math.min(width - w, Math.max(0, Math.round(painted.x + painted.width / 2 - w / 2)))
  const y = Math.min(height - h, Math.max(0, Math.round(painted.y + painted.height / 2 - h / 2)))
  return { x, y, width: w, height: h, sendWidth, sendHeight, whole: false }
}
