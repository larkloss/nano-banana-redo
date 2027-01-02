import type { GeneratedImage, OutputFormat, ParsedImagePart } from '../types'
import { getModel } from './models'
import { fileTag } from './subjects'
import { toFullColourJpeg } from './jpegExport'
import { keepOnDisk } from './blobStore'
import { zipStore } from './zipStore'

// The browser's own decoder where it has one: the same bytes, without a loop
// over tens of millions of characters holding the page up
const fromBase64 = (Uint8Array as unknown as { fromBase64?: (text: string) => Uint8Array<ArrayBuffer> }).fromBase64

export function base64ToBlob(base64: string, mimeType: string): Blob {
  if (fromBase64) {
    try {
      return new Blob([fromBase64(base64)], { type: mimeType })
    } catch {
      // (stricter than atob about odd input: fall through to it)
    }
  }
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type: mimeType })
}

// The format a blob REALLY is, read from its magic bytes. Providers' declared
// mime types are not trustworthy here — Gemini has been seen labelling JPEG
// bytes as image/png — and a wrong label used to skip the re-encode, leaving
// a .png file that was actually a JPEG.
export async function sniffImageMimeType(blob: Blob, fallback: string): Promise<string> {
  const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer())
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'image/png'
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg'
  if (head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 && head[8] === 0x57 && head[9] === 0x45) {
    return 'image/webp'
  }
  if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) return 'image/gif'
  return fallback
}

export async function processImagePart(
  part: ParsedImagePart,
  format: OutputFormat,
  meta: { attempt: number; modelId: string },
): Promise<GeneratedImage> {
  const raw = part.blob ?? base64ToBlob(part.base64, part.mimeType)
  // Decide on the real bytes, not the label the API attached to them
  const actual = await sniffImageMimeType(raw, part.mimeType)
  const bitmap = await createImageBitmap(raw)
  let blob = raw
  let mimeType = actual
  if (format === 'jpg' && actual !== 'image/jpeg') {
    blob = await toJpeg(bitmap)
    mimeType = 'image/jpeg'
  } else if (format === 'png' && actual !== 'image/png') {
    blob = await toPng(bitmap)
    mimeType = 'image/png'
  } else if (blob.type !== actual) {
    // Right format already, just mislabelled — fix the blob's type so the
    // browser's download and preview treat it correctly
    blob = new Blob([raw], { type: actual })
  }
  const [small, kept] = await Promise.all([smallCopies(bitmap), keepOnDisk(blob)])
  const image: GeneratedImage = {
    id: crypto.randomUUID(),
    kind: 'image',
    blob: kept,
    objectUrl: URL.createObjectURL(kept),
    ...small,
    width: bitmap.width,
    height: bitmap.height,
    mimeType,
    format,
    attempt: meta.attempt,
    modelId: meta.modelId,
    createdAt: Date.now(),
  }
  bitmap.close()
  return image
}

// The short side of the small copy that tiles and lists show: enough for an
// 80 px tile on a 3x screen
const THUMB_SHORT_SIDE = 256
// (a very long, thin picture is not made huge to reach that)
const THUMB_LONG_SIDE = 1024
// The short side of the copy a gallery card shows: a card is a square of at
// most some 400 px, so this fills it pixel for pixel on a 2x screen
const CARD_SHORT_SIDE = 1024

// The reduced copies a picture is shown from where it is shown small
async function smallCopies(bitmap: ImageBitmap): Promise<Pick<GeneratedImage, 'thumbUrl' | 'cardUrl'>> {
  const [thumbUrl, cardUrl] = await Promise.all([
    thumbnailUrl(bitmap),
    thumbnailUrl(bitmap, CARD_SHORT_SIDE, Infinity, 0.9),
  ])
  return { ...(thumbUrl ? { thumbUrl } : {}), ...(cardUrl ? { cardUrl } : {}) }
}

// A small copy of a picture for the places that show it tiny, so that a strip
// of twenty versions does not have twenty full-size pictures decoded behind
// it. A separate file of its own: the picture itself is not touched.
// Resolves to nothing when the picture is small already or a copy can't be
// made — the picture itself is shown then.
export async function thumbnailUrl(
  source: ImageBitmap | Blob,
  shortSide = THUMB_SHORT_SIDE,
  longSide = THUMB_LONG_SIDE,
  quality = 0.85,
): Promise<string | undefined> {
  let opened: ImageBitmap | null = null
  let small: ImageBitmap | null = null
  try {
    const bitmap = source instanceof Blob ? (opened = await createImageBitmap(source)) : source
    const scale = Math.min(
      shortSide / Math.min(bitmap.width, bitmap.height),
      longSide / Math.max(bitmap.width, bitmap.height),
    )
    if (!(scale < 0.75)) return undefined
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    // Shrunk by the browser itself, off to the side: drawing a 4K picture
    // onto a small canvas with good smoothing holds the page up for half a
    // second
    small = await createImageBitmap(bitmap, { resizeWidth: width, resizeHeight: height, resizeQuality: 'high' })
    const canvas = new OffscreenCanvas(width, height)
    canvas.getContext('2d')!.drawImage(small, 0, 0)
    // (WebP keeps transparency; a browser that can't write it gives a PNG)
    const blob = await canvas.convertToBlob({ type: 'image/webp', quality })
    canvas.width = canvas.height = 0
    return URL.createObjectURL(blob)
  } catch {
    return undefined
  } finally {
    opened?.close()
    small?.close()
  }
}

async function toPng(bitmap: ImageBitmap): Promise<Blob> {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0)
  return canvas.convertToBlob({ type: 'image/png' })
}

async function toJpeg(bitmap: ImageBitmap, quality = 0.92): Promise<Blob> {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
  const ctx = canvas.getContext('2d')!
  // JPEG has no alpha channel; composite over white
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, bitmap.width, bitmap.height)
  ctx.drawImage(bitmap, 0, 0)
  return canvas.convertToBlob({ type: 'image/jpeg', quality })
}

// Video results skip all the canvas work — the bytes are already an mp4; only
// the dimensions and duration are probed so the card can label them.
export async function processVideoPart(
  part: ParsedImagePart,
  meta: { attempt: number; modelId: string },
): Promise<GeneratedImage> {
  const blob = base64ToBlob(part.base64, part.mimeType)
  const objectUrl = URL.createObjectURL(blob)
  const probe = await probeVideo(objectUrl)
  return {
    id: crypto.randomUUID(),
    kind: 'video',
    blob,
    objectUrl,
    width: probe.width,
    height: probe.height,
    duration: probe.duration,
    mimeType: part.mimeType,
    format: 'png',
    attempt: meta.attempt,
    modelId: meta.modelId,
    createdAt: Date.now(),
  }
}

function probeVideo(url: string): Promise<{ width: number; height: number; duration: number }> {
  return new Promise((resolve) => {
    const video = document.createElement('video')
    video.preload = 'metadata'
    const done = () =>
      resolve({
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        duration: Number.isFinite(video.duration) ? video.duration : 0,
      })
    video.onloadedmetadata = done
    video.onerror = () => resolve({ width: 0, height: 0, duration: 0 })
    video.src = url
  })
}

// The largest side an uploaded picture keeps. The models answer at 4K at
// most, and a patch pasted into something bigger would look soft.
const MAX_UPLOAD_SIDE = 4096

// Brings one of the user's own pictures into the gallery so it can be
// edited. A PNG or JPEG that is stored upright is kept byte for byte.
// Anything else — a phone photo stored sideways, WebP, GIF, AVIF, an
// oversized picture, a file whose name lies about what it is — is redrawn
// the way the browser shows it, so the gallery, the providers and the "only
// around the arrows" compositor all see the same pixels: as a high-quality
// JPEG if it was one (a phone photo as PNG is ten times the size), as a
// lossless PNG otherwise. Throws when the browser can't read the file as a
// picture.
export async function uploadToImage(file: File): Promise<{ image: GeneratedImage; note: string | null }> {
  const bitmap = await createImageBitmap(file)
  try {
    // Only the bytes say what a file is; its name and declared type don't
    const actual = await sniffImageMimeType(file, '')
    const long = Math.max(bitmap.width, bitmap.height)
    const scale = Math.min(1, MAX_UPLOAD_SIDE / long)
    const asIs = scale === 1 && (actual === 'image/png' || actual === 'image/jpeg') && (await storedUpright(file, actual))
    let blob: Blob
    let width = bitmap.width
    let height = bitmap.height
    if (asIs) {
      // A copy: the File itself stays tied to the file on disk, and stops
      // being readable the moment that is moved, re-saved or deleted
      blob = new Blob([await file.arrayBuffer()], { type: actual })
    } else {
      width = Math.max(1, Math.round(bitmap.width * scale))
      height = Math.max(1, Math.round(bitmap.height * scale))
      if (actual === 'image/jpeg') {
        blob = await toFullColourJpeg(file, SAVE_QUALITY, MAX_UPLOAD_SIDE)
      } else {
        const canvas = new OffscreenCanvas(width, height)
        const ctx = canvas.getContext('2d')!
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(bitmap, 0, 0, width, height)
        blob = await canvas.convertToBlob({ type: 'image/png' })
      }
    }
    const [small, kept] = await Promise.all([smallCopies(bitmap), keepOnDisk(blob)])
    const image: GeneratedImage = {
      id: crypto.randomUUID(),
      kind: 'image',
      blob: kept,
      objectUrl: URL.createObjectURL(kept),
      ...small,
      width,
      height,
      mimeType: blob.type,
      format: blob.type === 'image/jpeg' ? 'jpg' : 'png',
      attempt: 0,
      modelId: '',
      createdAt: Date.now(),
      uploaded: { name: file.name || 'Pasted picture' },
    }
    const note =
      scale < 1
        ? `${image.uploaded!.name} was ${bitmap.width}×${bitmap.height} — scaled down to ${width}×${height}, the largest the models work with.`
        : null
    return { image, note }
  } finally {
    bitmap.close()
  }
}

// Whether a PNG or JPEG is stored the way it is shown: no EXIF orientation
// other than "upright". When the file can't be followed, the answer is no —
// redrawing an upright picture costs little, sending a sideways one a lot.
async function storedUpright(blob: Blob, type: string): Promise<boolean> {
  const read = async (offset: number, length: number) =>
    new DataView(await blob.slice(offset, offset + length).arrayBuffer())
  try {
    let exif: DataView | null = null
    if (type === 'image/jpeg') {
      // Segments up to the picture data; EXIF is an APP1 segment starting "Exif\0\0"
      let offset = 2
      for (let guard = 0; guard < 200 && exif === null; guard++) {
        let head = await read(offset, 10)
        // any number of 0xFF fill bytes may precede a marker
        while (head.byteLength >= 2 && head.getUint8(0) === 0xff && head.getUint8(1) === 0xff) {
          offset += 1
          head = await read(offset, 10)
        }
        if (head.byteLength < 4 || head.getUint8(0) !== 0xff) return false
        const marker = head.getUint8(1)
        if (marker === 0xda || marker === 0xd9) return true
        const size = head.getUint16(2)
        if (size < 2) return false
        if (marker === 0xe1 && head.byteLength >= 10 && head.getUint32(4) === 0x45786966) {
          exif = await read(offset + 10, size - 8)
        }
        offset += 2 + size
      }
      if (exif === null) return false
    } else {
      // Chunks up to the picture data; EXIF is an "eXIf" chunk
      let offset = 8
      for (let guard = 0; guard < 200 && exif === null; guard++) {
        const head = await read(offset, 8)
        if (head.byteLength < 8) return false
        const length = head.getUint32(0)
        const name = head.getUint32(4)
        if (name === 0x49444154 || name === 0x49454e44) return true // IDAT, IEND
        if (name === 0x65584966) exif = await read(offset + 8, length)
        offset += 12 + length
      }
      if (exif === null) return false
    }
    // TIFF header, then the first directory's entries: tag 0x0112 is orientation
    if (exif.byteLength < 8) return true
    const little = exif.getUint16(0) === 0x4949
    const ifd = exif.getUint32(4, little)
    if (ifd + 2 > exif.byteLength) return true
    const count = exif.getUint16(ifd, little)
    for (let i = 0; i < count; i++) {
      const entry = ifd + 2 + i * 12
      if (entry + 12 > exif.byteLength) break
      if (exif.getUint16(entry, little) === 0x0112) return exif.getUint16(entry + 8, little) === 1
    }
    return true
  } catch {
    return false
  }
}

// Who made a picture, for labels: the model's name, or "Uploaded"
export function sourceLabel(image: GeneratedImage): string {
  return image.uploaded ? 'Uploaded' : getModel(image.modelId).label
}

export function makeFilename(image: GeneratedImage, index: number): string {
  if (image.kind === 'video') {
    const stamp = new Date(image.createdAt).toISOString().slice(0, 19).replace(/[:T]/g, '-')
    const slug = getModel(image.modelId).filenameSlug
    const ext = image.mimeType.includes('webm') ? 'webm' : 'mp4'
    return `${fileTag(image.subject)}-${slug}_${stamp}_${String(index + 1).padStart(2, '0')}.${ext}`
  }
  const ext = (image.saveAs ?? image.format) === 'jpg' ? 'jpg' : 'png'
  const stamp = new Date(image.createdAt).toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const slug = image.uploaded ? 'upload' : getModel(image.modelId).filenameSlug
  const edit = image.edit ? `-edit-v${image.edit.version}` : ''
  return `${fileTag(image.subject)}-${slug}${edit}_${stamp}_${String(index + 1).padStart(2, '0')}.${ext}`
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10000)
}

// The bytes a picture is saved as. Usually the ones it is held in; a
// lossless working copy (see `saveAs`) is encoded once, on the way out — as
// a high-quality JPEG it is a few MB instead of the 10–20 MB of a PNG that
// holds nothing more. With colour at full resolution: the browser's own
// encoder halves it, which shows as soft, bleeding colour along sharp edges.
const SAVE_QUALITY = 95
const encoded = new WeakMap<Blob, Promise<Blob>>()
export function exportBlob(image: GeneratedImage): Promise<Blob> {
  if (image.kind !== 'image' || image.saveAs !== 'jpg' || image.mimeType === 'image/jpeg') {
    return Promise.resolve(image.blob)
  }
  let pending = encoded.get(image.blob)
  if (!pending) {
    // (kept on disk like the picture itself: after "Download all" there is
    // one of these for every edit result)
    pending = toFullColourJpeg(image.blob, SAVE_QUALITY).then(keepOnDisk)
    encoded.set(image.blob, pending)
    // a failed encode is not remembered
    pending.catch(() => encoded.delete(image.blob))
  }
  return pending
}

// The encoded copy made for saving a picture, if there is one (to free it
// together with the picture)
export function exportedCopy(blob: Blob): Promise<Blob> | undefined {
  return encoded.get(blob)
}

// What the download will be, for labels
export function saveFormat(image: GeneratedImage): string {
  return image.kind === 'video' ? 'MP4' : (image.saveAs ?? image.format).toUpperCase()
}

export async function downloadImage(image: GeneratedImage, index: number): Promise<void> {
  downloadBlob(await exportBlob(image), makeFilename(image, index))
}

// The archive only points at the pictures' own bytes (see zipStore.ts): a
// long session's worth of 4K pictures is never pulled into memory at once
export async function downloadAllAsZip(images: GeneratedImage[]): Promise<void> {
  const blobs = await Promise.all(images.map(exportBlob))
  const blob = await zipStore(images.map((img, i) => ({ name: makeFilename(img, i), blob: blobs[i] })))
  // (named after the subject when the pictures are all of one)
  const subjects = new Set(images.map((img) => img.subject))
  const only = subjects.size === 1 ? [...subjects][0] : undefined
  const name = subjects.size > 1 ? 'nano-banana' : !only || only === 'Abigail' ? 'abigail-chase' : fileTag(only)
  downloadBlob(blob, `${name}_${Date.now()}.zip`)
}

// Inline image data has a ~20MB request ceiling on Gemini, and a 4K PNG can
// eat most of it on its own, so oversized edit sources travel as a
// high-quality JPEG instead. Everything else is sent byte-for-byte.
const MAX_SOURCE_BYTES = 7 * 1024 * 1024

export async function imageToReference(image: GeneratedImage): Promise<ParsedImagePart> {
  let blob = image.blob
  if (blob.size > MAX_SOURCE_BYTES) {
    const bitmap = await createImageBitmap(blob)
    blob = await toJpeg(bitmap, 0.95)
    bitmap.close()
  }
  return { base64: await blobToBase64(blob), mimeType: blob.type || image.mimeType }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve((reader.result as string).split(',')[1])
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

export function fileToReference(file: File): Promise<{ base64: string; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result as string
      resolve({ base64: result.split(',')[1], mimeType: file.type || 'image/png' })
    }
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}
