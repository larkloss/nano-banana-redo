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
  { label: 'XS', r: 0.006 },
  { label: 'S', r: 0.02 },
  { label: 'M', r: 0.045 },
  { label: 'L', r: 0.09 },
]
// The one a fresh studio starts with
export const DEFAULT_BRUSH = 0.045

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

// The small copy the painted area is measured on: about this long, but never
// so small that its shorter side drops under MEASURE_SHORT (the finest brush
// on a long thin picture must still cover a pixel of it); only past
// MEASURE_LONGEST does the long side win
const MEASURE_LONG = 1024
const MEASURE_SHORT = 256
const MEASURE_LONGEST = 8192

// A canvas to measure on: off the page where the browser has that kind (in a
// worker it is the only kind), otherwise an ordinary one
function scratchCanvas(width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height)
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return canvas
}

// The box around everything painted, in picture pixels — a little generous,
// never too small. Null when nothing is painted (or all of it was erased).
// The one answer to "is anything painted": the studio asks it before Apply,
// the worker again when the edit is prepared.
export function paintedBounds(strokes: PaintStroke[], width: number, height: number): PixelRect | null {
  if (!strokes.some((s) => !s.erase && s.points.length > 0)) return null
  const long = Math.max(width, height)
  const short = Math.max(1, Math.min(width, height))
  const scale = Math.min(1, Math.max(MEASURE_LONG / long, MEASURE_SHORT / short), MEASURE_LONGEST / long)
  const w = Math.max(1, Math.round(width * scale))
  const h = Math.max(1, Math.round(height * scale))
  const canvas = scratchCanvas(w, h)
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as Context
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
  let left = Math.max(0, Math.floor(((x0 - 1) * width) / w) - 2)
  let top = Math.max(0, Math.floor(((y0 - 1) * height) / h) - 2)
  let right = Math.min(width, Math.ceil(((x1 + 2) * width) / w) + 2)
  let bottom = Math.min(height, Math.ceil(((y1 + 2) * height) / h) + 2)
  // That slack can make an area look too large for a cut it fits. The brush
  // itself says how far paint can reach at most (where it went, plus its
  // radius, plus a pixel for the soft edge): the box is never wider than that.
  const reach = brushReach(strokes, width, height)
  if (reach.x < right && reach.x + reach.width > left && reach.y < bottom && reach.y + reach.height > top) {
    left = Math.max(left, reach.x)
    top = Math.max(top, reach.y)
    right = Math.min(right, reach.x + reach.width)
    bottom = Math.min(bottom, reach.y + reach.height)
  }
  return { x: left, y: top, width: right - left, height: bottom - top }
}

// The box no paint can lie outside of: every brush stroke's path, widened by
// its radius and one pixel (erasing only ever takes away)
function brushReach(strokes: PaintStroke[], width: number, height: number): PixelRect {
  const unit = Math.min(width, height)
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const stroke of strokes) {
    if (stroke.erase) continue
    const r = stroke.r * unit + 1
    for (const p of stroke.points) {
      x0 = Math.min(x0, p.x * width - r)
      x1 = Math.max(x1, p.x * width + r)
      y0 = Math.min(y0, p.y * height - r)
      y1 = Math.max(y1, p.y * height + r)
    }
  }
  const left = Math.max(0, Math.floor(x0))
  const top = Math.max(0, Math.floor(y0))
  return {
    x: left,
    y: top,
    width: Math.min(width, Math.ceil(x1)) - left,
    height: Math.min(height, Math.ceil(y1)) - top,
  }
}

// ---------------------------------------------------------------------------
// What is sent
//
// The model edits a "base image" under a mask of the same size. That image
// has limits: at least 512 px on each side, no longer than 8:1, and no more
// than a 2K picture's worth of 32-px patches (4096 of them, counting a
// started patch as a whole one — which every 2K size the model itself draws
// keeps to, 5632 × 704 included).
//
// A picture within the limits is sent whole. A larger one (4K) is not shrunk
// to fit — that would hand back a soft patch — but cut: the painted area with
// some of the picture around it, at the picture's own resolution. The cut is
// one of the model's own 2K sizes wherever the picture has room for one, so
// the answer can come back in the very shape and size that was sent. Only a
// painted area that fits no cut at full size is sent smaller, and then as
// little smaller as it can be.
// ---------------------------------------------------------------------------

export const PAINT_MIN_SIDE = 512
const PATCH = 32
const PATCH_BUDGET = 4096
const MAX_SHAPE = 8
// How far a part's shape may be off the shape it is sent in (1%: not to be seen)
const SHAPE_SLACK = 1.01

// The 2K sizes Nano Banana 3 draws, one for each shape it answers in
const MODEL_SIZES: [number, number][] = [
  [2048, 2048],
  [1024, 4096],
  [4096, 1024],
  [704, 5632],
  [5632, 704],
  [1664, 2496],
  [2496, 1664],
  [1752, 2336],
  [2336, 1752],
  [1817, 2272],
  [2272, 1817],
  [1530, 2720],
  [2720, 1530],
  [3061, 1312],
]

export interface PaintPlan extends PixelRect {
  // (x, y, width, height: the part of the picture that is sent)
  // The size it is sent at — its own, unless it had to be made smaller (or,
  // in a model's shape only, a part under 512 px larger)
  sendWidth: number
  sendHeight: number
  // The whole picture goes, as it is
  whole: boolean
}

const shapeOf = (w: number, h: number) => Math.max(w / h, h / w)
const patchesOf = (w: number, h: number) => Math.ceil(w / PATCH) * Math.ceil(h / PATCH)
const withinLimits = (w: number, h: number) =>
  Math.min(w, h) >= PAINT_MIN_SIDE && shapeOf(w, h) <= MAX_SHAPE && patchesOf(w, h) <= PATCH_BUDGET

const shareOf = (cut: Cut) => Math.min(cut.sendWidth / cut.width, cut.sendHeight / cut.height)

// How much smaller than its own size a part is sent (1: not at all)
export const sentShare = (plan: PaintPlan) => Math.min(plan.sendWidth / plan.width, plan.sendHeight / plan.height)

// Why a picture of this size can't be edited by painting, if it can't
export function paintProblem(width: number, height: number): string | null {
  if (Math.min(width, height) >= PAINT_MIN_SIDE) return null
  return (
    `Painted edits need a picture of at least ${PAINT_MIN_SIDE} px on its shorter side — ` +
    `this one is ${width}×${height}.`
  )
}

// A part that could be sent: its size, the size it would go at, and — once
// placed — where it lies and the least room it leaves around the paint
interface Cut {
  width: number
  height: number
  sendWidth: number
  sendHeight: number
}
interface Placed extends Cut {
  x: number
  y: number
  margin: number
}

// Centred on the painted area, as far as the picture's edges allow. The room
// it leaves is the least on any side — not counting a side where the cut
// ends at the picture's own edge: there is no more picture to show there.
function place(width: number, height: number, painted: PixelRect, cut: Cut): Placed {
  const x = Math.min(width - cut.width, Math.max(0, Math.round(painted.x + painted.width / 2 - cut.width / 2)))
  const y = Math.min(height - cut.height, Math.max(0, Math.round(painted.y + painted.height / 2 - cut.height / 2)))
  const margin = Math.min(
    x === 0 ? Infinity : painted.x - x,
    y === 0 ? Infinity : painted.y - y,
    x + cut.width === width ? Infinity : x + cut.width - (painted.x + painted.width),
    y + cut.height === height ? Infinity : y + cut.height - (painted.y + painted.height),
  )
  return { ...cut, x, y, margin }
}

// The one with the most room around the paint; of equals, the larger
function roomiest(cuts: Placed[]): Placed | null {
  let best: Placed | null = null
  for (const cut of cuts) {
    if (
      !best ||
      cut.margin > best.margin ||
      (cut.margin === best.margin && cut.width * cut.height > best.width * best.height)
    ) {
      best = cut
    }
  }
  return best
}

// The one that is made least small; of equals, the larger
function sharpest(cuts: Placed[]): Placed | null {
  let best: Placed | null = null
  for (const cut of cuts) {
    const share = cut.sendWidth / cut.width
    const bestShare = best ? best.sendWidth / best.width : 0
    if (!best || share > bestShare || (share === bestShare && cut.width * cut.height > best.width * best.height)) {
      best = cut
    }
  }
  return best
}

// Parts in the model's own shapes that hold the painted area, three kinds:
// `exact` — one of its 2K sizes, cut at the picture's own resolution;
// `within` — where the picture is too small for that size, the largest part
// of that shape the picture has (sent as it is, or, under 512 px, enlarged
// to the 2K size); `smaller` — where the paint is too large for that size,
// the shape enlarged by the smallest factor that holds it, sent at the 2K size
function modelCuts(width: number, height: number, painted: PixelRect) {
  const exact: Cut[] = []
  const within: Cut[] = []
  const smaller: Cut[] = []
  for (const [w, h] of MODEL_SIZES) {
    const most = Math.min(width / w, height / h)
    const least = Math.max(painted.width / w, painted.height / h)
    // (a picture a hair off the shape still counts: the part is then the
    // picture's own, and the two directions are scaled a fraction apart)
    if (least > most * SHAPE_SLACK) continue
    if (most >= 1 && least <= 1) {
      exact.push({ width: w, height: h, sendWidth: w, sendHeight: h })
    } else if (most < 1) {
      const cw = Math.min(width, Math.round(most * w))
      const ch = Math.min(height, Math.round(most * h))
      if (cw < painted.width || ch < painted.height) continue
      const own = withinLimits(cw, ch)
      within.push({ width: cw, height: ch, sendWidth: own ? cw : w, sendHeight: own ? ch : h })
    } else {
      const cw = Math.min(width, Math.max(painted.width, Math.ceil(least * w)))
      const ch = Math.min(height, Math.max(painted.height, Math.ceil(least * h)))
      smaller.push({ width: cw, height: ch, sendWidth: w, sendHeight: h })
    }
  }
  return { exact, within, smaller }
}

// A part of any shape at the picture's own resolution: the painted area with
// the same room on every side, as much as the patch budget allows
function freeCut(width: number, height: number, painted: PixelRect): Cut | null {
  const sized = (room: number): Cut | null => {
    let w = Math.min(width, Math.max(PAINT_MIN_SIDE, painted.width + 2 * room))
    let h = Math.min(height, Math.max(PAINT_MIN_SIDE, painted.height + 2 * room))
    if (w > h * MAX_SHAPE) h = Math.min(height, Math.ceil(w / MAX_SHAPE))
    if (h > w * MAX_SHAPE) w = Math.min(width, Math.ceil(h / MAX_SHAPE))
    return withinLimits(w, h) ? { width: w, height: h, sendWidth: w, sendHeight: h } : null
  }
  let best = sized(0)
  if (!best) return null
  // (more room never makes a part fit that did not fit with less)
  let low = 0
  let high = Math.max(width, height)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const cut = sized(mid)
    if (cut) {
      best = cut
      low = mid
    } else {
      high = mid - 1
    }
  }
  // Up to whole patches where the picture has the pixels: no more patches
  // than before, a little more of the picture
  const w = Math.min(width, Math.ceil(best.width / PATCH) * PATCH)
  const h = Math.min(height, Math.ceil(best.height / PATCH) * PATCH)
  return withinLimits(w, h) ? { width: w, height: h, sendWidth: w, sendHeight: h } : best
}

// A part of any shape that has to be sent smaller: the box around the paint
// itself (widened where it is longer than the model takes), at the largest
// size the patch budget allows — tried a whole patch at a time across and
// down, since that is where the budget steps. Null only for paint so long
// and thin that the picture has not the room to widen it.
function freeSmallerCut(width: number, height: number, painted: PixelRect): Cut | null {
  let w = painted.width
  let h = painted.height
  const longest = MAX_SHAPE - 0.05
  if (w > h * longest) h = Math.ceil(w / longest)
  if (h > w * longest) w = Math.ceil(h / longest)
  if (w > width || h > height) return null
  let best: Cut | null = null
  const consider = (sw: number, sh: number) => {
    if (sw > w || sh > h || !withinLimits(sw, sh)) return
    if (!best || sw * sh > best.sendWidth * best.sendHeight) {
      best = { width: w, height: h, sendWidth: sw, sendHeight: sh }
    }
  }
  for (let a = Math.ceil(w / PATCH); a * PATCH >= PAINT_MIN_SIDE; a--) {
    const sw = Math.min(w, a * PATCH)
    consider(sw, Math.floor((h * sw) / w))
  }
  for (let b = Math.ceil(h / PATCH); b * PATCH >= PAINT_MIN_SIDE; b--) {
    const sh = Math.min(h, b * PATCH)
    consider(Math.floor((w * sh) / h), sh)
  }
  return best
}

// `modelShapes`: only parts in a shape the model itself draws — the way to
// plan once it has answered a part of another shape in a shape of its own
// (see paintEditClient.ts). Then a picture within the limits is cut too,
// unless it has such a shape already.
export function planPaintEdit(
  width: number,
  height: number,
  painted: PixelRect,
  modelShapes = false,
): PaintPlan | { problem: string } {
  const problem = paintProblem(width, height)
  if (problem) return { problem }
  if (!modelShapes && withinLimits(width, height)) {
    return { x: 0, y: 0, width, height, sendWidth: width, sendHeight: height, whole: true }
  }
  const put = (cut: Cut) => place(width, height, painted, cut)
  const cuts = modelCuts(width, height, painted)
  const exact = cuts.exact.map(put)
  const smaller = cuts.smaller.map(put)
  let chosen: Placed | null
  if (modelShapes) {
    const within = cuts.within.map(put)
    const asItIs = (cut: Placed) => cut.sendWidth === cut.width
    chosen =
      // At its own size first; then enlarged (which loses nothing); only
      // then made smaller
      roomiest([...exact, ...within.filter(asItIs)]) ??
      roomiest(within.filter((cut) => !asItIs(cut))) ??
      sharpest(smaller)
    if (!chosen) {
      return {
        problem:
          'The painted area is too large for the shapes Nano Banana 3 answers in — paint a smaller area, ' +
          'or one spot at a time.',
      }
    }
  } else {
    // Full size before smaller. One of the model's own sizes: the one that
    // leaves the most room around the paint (any that holds it with a little
    // room beats scaling; so does one that holds it with none). Where the
    // picture has no room for those sizes, or the paint fits none of them,
    // a cut of any shape. Only a painted area that fits no cut at full size
    // goes smaller: in a model's shape if one can hold it, else in any.
    const free = (cut: Cut | null) => cut && put(cut)
    chosen = roomiest(exact) ?? free(freeCut(width, height, painted))
    if (!chosen) {
      // Smaller, then: in a model's shape — unless a part of the paint's own
      // shape would go clearly less small (a model's shape can take in a lot
      // of picture the paint does not need)
      const model = sharpest(smaller)
      const any = free(freeSmallerCut(width, height, painted))
      chosen = model && any ? (shareOf(any) > shareOf(model) + 0.05 ? any : model) : (model ?? any)
    }
    if (!chosen) {
      return { problem: 'The painted area is too long and thin for this picture — paint a shorter stretch at a time.' }
    }
  }
  const { x, y, width: w, height: h, sendWidth, sendHeight } = chosen
  return { x, y, width: w, height: h, sendWidth, sendHeight, whole: w === width && h === height && sendWidth === w }
}
