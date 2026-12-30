import { useSyncExternalStore } from 'react'
import type { ParsedImagePart, ParsedResponse, Settings, ThinkingChoice } from '../types'
import {
  isSystemInstructionUnsupported,
  promptParts,
  withInstructionInFront,
  type GenerateCaller,
  type Part,
} from './gemini'
import { jsonText } from './errors'
import { getModel } from './models'
import { answerLimitMs, readText, sentWithin, type Sent } from './answerLimit'
import { getGoogleAccess, onGoogleAccessChange } from './googleAccess'
import { dropToken, getAccessToken } from './vertexAuth'

// Google's image models through Vertex AI, in the user's own Google Cloud
// project. The same models as with a Gemini API key, asked the same things —
// but the request may also say whether people, and prominent people, may be
// drawn (the Gemini API has no such fields), and a lossless PNG can be asked
// for by name.
//
// Written out by hand with fetch: the request is signed with the access
// token of the Google sign-in (vertexAuth.ts), which the SDK's browser build
// has no way to send. Only the global endpoint serves these models, and API
// keys are not accepted for them.

const API = 'https://aiplatform.googleapis.com/v1'

const THINKING: Record<ThinkingChoice, string> = { minimal: 'MINIMAL', medium: 'MEDIUM', high: 'HIGH' }

// The people settings as imageConfig fields. "Let the model decide" is said
// by leaving personGeneration out.
export function peopleConfig(settings: Pick<Settings, 'vertexPeople' | 'vertexProminent'>): Record<string, string> {
  return {
    ...(settings.vertexPeople === 'model'
      ? {}
      : { personGeneration: settings.vertexPeople === 'adult' ? 'ALLOW_ADULT' : 'ALLOW_ALL' }),
    prominentPeople: settings.vertexProminent === 'block' ? 'BLOCK_PROMINENT_PEOPLE' : 'ALLOW_PROMINENT_PEOPLE',
  }
}

// Google's content filters, as far as a request has a say in them: four
// kinds of harm, judged in text and — categories of their own — in pictures.
// (Its filters for child safety, personal data and prohibited content, and
// the model's own refusals, can't be set by anyone.)
export const TEXT_HARMS = [
  'HARM_CATEGORY_HATE_SPEECH',
  'HARM_CATEGORY_HARASSMENT',
  'HARM_CATEGORY_SEXUALLY_EXPLICIT',
  'HARM_CATEGORY_DANGEROUS_CONTENT',
] as const
export const IMAGE_HARMS = [
  'HARM_CATEGORY_IMAGE_HATE',
  'HARM_CATEGORY_IMAGE_HARASSMENT',
  'HARM_CATEGORY_IMAGE_SEXUALLY_EXPLICIT',
  'HARM_CATEGORY_IMAGE_DANGEROUS_CONTENT',
] as const
export interface SafetySetting {
  category: string
  threshold: string
}

// The content-filter setting as the request's safetySettings: every
// category "OFF" (the filter not run at all — less than "BLOCK_NONE", which
// runs it and blocks nothing), or nothing, so that Google's default applies
export function filtersConfig(settings: Pick<Settings, 'vertexFilters'>): { safetySettings?: SafetySetting[] } {
  return settings.vertexFilters === 'off' ? { safetySettings: safetyAs(FORMS[0]) } : {}
}

// The ways the content filters can be said, from the least filtering down:
// a model that refuses one is asked in the next (see vertexGenerate). 'none':
// not said at all.
type SafetyForm = { threshold: 'OFF' | 'BLOCK_NONE'; pictures: boolean } | 'none'
const FORMS: SafetyForm[] = [
  { threshold: 'OFF', pictures: true },
  { threshold: 'BLOCK_NONE', pictures: true },
  { threshold: 'OFF', pictures: false },
  { threshold: 'BLOCK_NONE', pictures: false },
  'none',
]
function safetyAs(form: SafetyForm): SafetySetting[] {
  if (form === 'none') return []
  return [...TEXT_HARMS, ...(form.pictures ? IMAGE_HARMS : [])].map((category) => ({
    category,
    threshold: form.threshold,
  }))
}

// Opaque answers are JPEGs unless a PNG is asked for: always asked for —
// until a model refuses the request over it (see `leftOut`)
export const PNG_ANSWER = { imageOutputOptions: { mimeType: 'image/png' } }

interface ApiPart {
  text?: string
  thought?: boolean
  inlineData?: { mimeType?: string; data?: string }
}
interface SafetyRating {
  category?: string
  blocked?: boolean
  // The threshold Google applied in place of a lower one the request set
  overwrittenThreshold?: string
}
interface ApiResponse {
  candidates?: {
    content?: { parts?: ApiPart[] }
    finishReason?: string
    finishMessage?: string
    safetyRatings?: SafetyRating[]
  }[]
  promptFeedback?: { blockReason?: string; blockReasonMessage?: string; safetyRatings?: SafetyRating[] }
  // (a stream can end in an error of its own)
  error?: { code?: number; message?: string; status?: string }
}

// What a model turned out not to take, for as long as this page is open:
// 'png' — the request for a lossless answer; 'prominent' — being told that
// prominent people are allowed (which is what leaving it out means, too)
type Optional = 'png' | 'prominent'
const leftOut = new Map<string, Set<Optional>>()

// The form of the content filters a model has taken (a request went
// through with it), for as long as this page is open
const safetyTaken = new Map<string, number>()

// The request with its content filters said in that form
function withSafety(body: string, form: SafetyForm): string {
  if (form !== 'none' && form.threshold === 'OFF' && form.pictures) return body
  const request = JSON.parse(body) as { safetySettings?: SafetySetting[] }
  if (!request.safetySettings) return body
  if (form === 'none') delete request.safetySettings
  else request.safetySettings = safetyAs(form)
  return JSON.stringify(request)
}

// The form to ask in next when a request with content filters was refused
// (400) — over them by name, or, for a model that has not taken them in any
// form yet, without a reason given: Google often says no more than "invalid
// argument". -1: the refusal is not about them.
const namesFilters = (text: string) =>
  /safety.?setting|harm.?categor|harm.?block|HARM_CATEGORY|BLOCK_NONE|threshold/i.test(text)
function nextSafetyForm(text: string, sent: string, at: number, taken: boolean): number {
  if (at >= FORMS.length - 1 || !sent.includes('"safetySettings":[')) return -1
  const named = namesFilters(text)
  const unexplained = !taken && /^(request contains an invalid argument\.?)?$/i.test(apiMessage(text).trim())
  // (one step at a time: no form that filters less is passed over)
  return named || unexplained ? at + 1 : -1
}

// --- what was sent, for the settings panel to show --------------------------

// The filters part of the last request to a model that Google took (it
// answered, and not with a refusal of the request), as it was sent — so that
// what the panel promises can be checked against what Google took
export interface FiltersSent {
  at: number
  // imageConfig.personGeneration / prominentPeople as sent (null: left out)
  personGeneration: string | null
  prominentPeople: string | null
  // safetySettings as sent (empty: none)
  safety: SafetySetting[]
  // The request was to have the content filters off, and they went …
  asked: boolean
  // … in this form (0: every category OFF; see FORMS)
  form: number
  // Thresholds Google says it applied in place of the ones asked for
  // ("CATEGORY: THRESHOLD")
  raised: string[]
}
const sentByModel = new Map<string, FiltersSent>()
// A request Google turned away as broken (400) since: when
const refusedByModel = new Map<string, number>()
const sentListeners = new Set<() => void>()
let memoryVersion = 0
const changed = () => {
  memoryVersion += 1
  sentListeners.forEach((listener) => listener())
}

function noteSent(modelId: string, payload: string, asked: boolean, form: number, raised: string[]): void {
  // (the pictures in a request are base64: no quotation marks in them, so
  // these fields are found without reading megabytes as JSON)
  const field = (name: string) => new RegExp(`"${name}":"([A-Z_]+)"`).exec(payload)?.[1] ?? null
  sentByModel.set(modelId, {
    at: Date.now(),
    personGeneration: field('personGeneration'),
    prominentPeople: field('prominentPeople'),
    safety: asked ? safetyAs(FORMS[form]) : [],
    asked,
    form,
    raised,
  })
  refusedByModel.delete(modelId)
  changed()
}

// What this tab remembers about the filters, for the page to show: call the
// hook (it follows every change), then ask
export function useFiltersMemory(): number {
  return useSyncExternalStore(
    (listener) => {
      sentListeners.add(listener)
      return () => sentListeners.delete(listener)
    },
    () => memoryVersion,
  )
}
const nameOf = (modelId: string) => getModel(modelId).vertexId ?? modelId
export const filtersSent = (modelId: string): FiltersSent | null => sentByModel.get(modelId) ?? null
// When a request to the model was turned away as broken, after the last one that went through
export const filtersRefusedAt = (modelId: string): number | null => refusedByModel.get(modelId) ?? null
// The models something went through to, in this tab
export const filtersModels = (): string[] => [...sentByModel.keys()]
// How the next request to a model says the content filters when they are
// asked for: as { count, threshold } — or null when the model takes none
export function filtersForm(modelId: string): { count: number; threshold: string } | null {
  const settings = safetyAs(FORMS[safetyTaken.get(nameOf(modelId)) ?? 0])
  return settings.length > 0 ? { count: settings.length, threshold: settings[0].threshold } : null
}
// Whether "prominent people: allowed" is left out for a model (it means the same)
export const prominentLeftOut = (modelId: string): boolean => leftOut.get(nameOf(modelId))?.has('prominent') ?? false
// Lets a model be asked with every filter OFF again, after it was remembered to take less
export function askFiltersAfresh(modelId: string): void {
  safetyTaken.delete(nameOf(modelId))
  changed()
}

// All of this belongs to one Google Cloud project: forgotten when another is used
let memoryProject: string | null = null
function rememberFor(projectId: string): void {
  if (memoryProject === projectId) return
  const first = memoryProject === null
  memoryProject = projectId
  if (first) return
  leftOut.clear()
  safetyTaken.clear()
  sentByModel.clear()
  refusedByModel.clear()
  changed()
}
// (also when the project ID is changed in the panel, so that the panel does
// not go on showing the other project's)
onGoogleAccessChange(() => rememberFor(getGoogleAccess().projectId))

// The request without those fields. "Prominent people: blocked" is never
// taken out: that would quietly allow what the user turned off.
function without(body: string, fields: Set<Optional> | undefined): string {
  if (!fields?.size) return body
  const request = JSON.parse(body) as { generationConfig?: { imageConfig?: Record<string, unknown> } }
  const config = request.generationConfig?.imageConfig
  if (!config) return body
  let changed = false
  if (fields.has('png') && 'imageOutputOptions' in config) {
    delete config.imageOutputOptions
    changed = true
  }
  if (fields.has('prominent') && config.prominentPeople === 'ALLOW_PROMINENT_PEOPLE') {
    delete config.prominentPeople
    changed = true
  }
  return changed ? JSON.stringify(request) : body
}

// Which of those fields a refusal (400) names, if the request has it to
// leave out
function refusedField(text: string, body: string): Optional | null {
  if (/image.?output.?options/i.test(text) && body.includes('"imageOutputOptions"')) return 'png'
  if (/prominent.?people/i.test(text) && body.includes('"prominentPeople":"ALLOW_PROMINENT_PEOPLE"')) return 'prominent'
  return null
}

// Google's own words about a refused picture or prompt, with — where its
// support code is one of the people filters' — what that filter is. (The
// codes: Google Cloud's "Responsible AI for Gemini image generation".)
const PEOPLE_FILTERS: [RegExp, string][] = [
  [/\b(58061214|17301594)\b/, 'children are not allowed for this request or project'],
  [/\b(29310472|15236754)\b/, 'a prominent person was recognised'],
  [/\b64151117\b/, 'a prominent person or a child was recognised'],
  [/\b39322892\b/, 'people or faces are not allowed by the request’s settings'],
]
export function refusalDetail(said: string | undefined): string | undefined {
  const text = said?.replace(/\s+/g, ' ').trim()
  if (!text) return undefined
  const filters = PEOPLE_FILTERS.filter(([code]) => code.test(text)).map(([, what]) => what)
  // (support codes are eight digits; any that are not a people filter's)
  const others = (text.match(/\b\d{8}\b/g) ?? []).some((code) => !PEOPLE_FILTERS.some(([known]) => known.test(code)))
  const short = text.length > 200 ? `${text.slice(0, 200)}…` : text
  return filters.length > 0
    ? `Google’s people filter: ${filters.join('; ')}${others ? ' — among other filters' : ''}. Google said: ${short}`
    : `Google said: ${short}`
}

const HARM_WORDS: Record<string, string> = {
  HARM_CATEGORY_HATE_SPEECH: 'hate speech',
  HARM_CATEGORY_HARASSMENT: 'harassment',
  HARM_CATEGORY_SEXUALLY_EXPLICIT: 'sexually explicit',
  HARM_CATEGORY_DANGEROUS_CONTENT: 'dangerous content',
  HARM_CATEGORY_IMAGE_HATE: 'hate (picture)',
  HARM_CATEGORY_IMAGE_HARASSMENT: 'harassment (picture)',
  HARM_CATEGORY_IMAGE_SEXUALLY_EXPLICIT: 'sexually explicit (picture)',
  HARM_CATEGORY_IMAGE_DANGEROUS_CONTENT: 'dangerous content (picture)',
}

// A body with nothing of Google's in it: empty, or a page from something in between
class NothingRead extends Error {}

// An answer as it arrives: one JSON object — or, from a streamed request, a
// row of them ("data:" events, or a JSON array), whose parts belong together
function readAnswer(text: string): ApiResponse {
  const trimmed = text.trim()
  let chunks: ApiResponse[]
  // An event that can't be read (the stream broke off inside it): what came
  // whole before it still counts, if a picture is among it
  let unreadable: unknown = null
  if (trimmed.startsWith('{')) chunks = [JSON.parse(trimmed) as ApiResponse]
  else if (trimmed.startsWith('[')) chunks = JSON.parse(trimmed) as ApiResponse[]
  else {
    chunks = []
    const events = trimmed
      .split(/\r?\n\r?\n/)
      .map((event) =>
        event
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5))
          .join('\n')
          .trim(),
      )
      .filter((data) => data && data !== '[DONE]')
    for (const data of events) {
      try {
        chunks.push(JSON.parse(data) as ApiResponse)
      } catch (err) {
        unreadable = err
        break
      }
    }
  }
  if (chunks.length === 0 && unreadable === null) throw new NothingRead()
  const parts: ApiPart[] = []
  const whole: ApiResponse = { candidates: [{ content: { parts } }] }
  for (const chunk of chunks) {
    if (chunk.error) whole.error = chunk.error
    if (chunk.promptFeedback) whole.promptFeedback = { ...whole.promptFeedback, ...chunk.promptFeedback }
    const candidate = chunk.candidates?.[0]
    if (!candidate) continue
    if (candidate.finishReason) whole.candidates![0].finishReason = candidate.finishReason
    if (candidate.finishMessage) whole.candidates![0].finishMessage = candidate.finishMessage
    if (candidate.safetyRatings) {
      whole.candidates![0].safetyRatings = [...(whole.candidates![0].safetyRatings ?? []), ...candidate.safetyRatings]
    }
    for (const part of candidate.content?.parts ?? []) {
      // (text arrives a few words at a time: put back together)
      const last = parts[parts.length - 1]
      const textOnly = (p: ApiPart) => typeof p.text === 'string' && !p.inlineData
      if (last && textOnly(last) && textOnly(part) && Boolean(last.thought) === Boolean(part.thought)) {
        parts[parts.length - 1] = { ...last, text: `${last.text}${part.text}` }
      } else parts.push(part)
    }
  }
  if (unreadable && !parts.some((part) => part.inlineData?.data && !part.thought)) throw unreadable
  return whole
}

// Sends one request (`body`: the JSON, ready made) to a model, by the name
// this app knows it by. Failures come out the way the SDK's do, so the retry
// engine treats them alike: the HTTP status on the error, the API's own JSON
// as its text — plus, where the cause is known, what it is and what to do
// about it in plain words (`explained`, see errors.ts). No time limit of its
// own: a picture can take minutes; Stop ends it.
//
// A request the API turns away as not signed in (401) is no failed attempt:
// the token is dropped, a new one is got the usual way (which may wait for a
// click), and the request goes out once more.
//
// Nor is one it turns away as broken (400) over a field the request can do
// without (`leftOut`): it goes out again without it — a refused request
// costs nothing — and the model is not sent that field again.
//
// `stream`: for the largest pictures. Google's advice for 4K and up is the
// streaming request, since the plain one can time out on its side (503)
// while the picture is still being made; the picture itself is the same.
export async function vertexGenerate(
  modelId: string,
  body: string,
  signal: AbortSignal,
  options: { stream?: boolean; enough?: AbortSignal; onSent?: (sent: Sent) => void } = {},
): Promise<ParsedResponse> {
  const model = getModel(modelId)
  const { projectId } = getGoogleAccess()
  const name = model.vertexId ?? model.id
  const project = `${API}/projects/${encodeURIComponent(projectId)}/locations/global`
  const url = `${project}/publishers/google/models/${name}:${
    options.stream ? 'streamGenerateContent?alt=sse' : 'generateContent'
  }`
  // One request, from the moment it goes out to the last byte of its answer
  // — under a limit: one that gets no answer, or whose answer stops
  // arriving, is given up and sent again (answerLimit.ts). The wait for a
  // sign-in is not part of it.
  interface Raw {
    ok: boolean
    status: number
    text: string
    // (the answer broke off in a way that is neither Stop nor a lost connection)
    unread?: boolean
  }
  const post = (token: string, payload: string): Promise<Raw> =>
    sentWithin(signal, answerLimitMs(options.stream ? 'large' : 'picture', payload.length), options.onSent, async (limited, alive) => {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: payload,
        signal: limited,
      })
      // (turned away as not signed in: the sign-in is renewed at once, whatever the answer goes on to say)
      if (response.status === 401) {
        void response.body?.cancel().catch(() => undefined)
        return { ok: false, status: 401, text: '' }
      }
      if (!response.ok) {
        const text = await readText(response, alive).catch((err: unknown) => {
          if (limited.aborted) throw err
          return ''
        })
        return { ok: false, status: response.status, text }
      }
      try {
        return { ok: true, status: response.status, text: await readText(response, alive) }
      } catch (err) {
        // (given up, stopped, or the connection lost half-way: for the retry engine)
        if (limited.aborted || err instanceof TypeError) throw err
        return { ok: true, status: response.status, text: '', unread: true }
      }
    })
  // The wait for a sign-in ends on Stop — and when the run has all its
  // pictures (`enough`): this request is not needed then. Once it is on its
  // way, only Stop ends it.
  const whileWaiting = either(signal, options.enough)
  // (the token the last request went out with)
  let token = ''
  const send = async (payload: string) => {
    token = await getAccessToken(whileWaiting)
    let response = await post(token, payload)
    if (response.status === 401) {
      dropToken(token)
      token = await getAccessToken(whileWaiting)
      response = await post(token, payload)
      // (turned away again: this token is no good either, and is not kept as a sign-in)
      if (response.status === 401) dropToken(token)
    }
    return response
  }
  const fail = (status: number, text: string, sent = ''): never => {
    const blocked = sent.includes('"prominentPeople":"BLOCK_PROMINENT_PEOPLE"')
    const explained = explain(status, text, projectId, name, blocked)
    // (a 4K picture that Google did not get ready in time: said with the give-up)
    const hint =
      status >= 500 && options.stream ? 'Google may not have had the 4K picture ready in time (2K is quicker)' : ''
    throw Object.assign(new Error(text || `HTTP ${status}`), { status, explained, ...(hint ? { hint } : {}) })
  }

  rememberFor(projectId)
  // One request and its answer. `status`: the HTTP status — or, where a
  // stream that began well ends in an error of its own (and no picture had
  // arrived whole before it), the status that error stands for.
  interface Reply {
    status: number
    text: string
    inStream?: boolean
    // (a 200 with nothing of Google's in it)
    nothing?: boolean
    answer?: ApiResponse
    images?: ParsedImagePart[]
  }
  const exchange = async (payload: string): Promise<Reply> => {
    const response = await send(payload)
    if (!response.ok) return { status: response.status, text: response.text.trim() }
    if (response.unread) return { status: 200, text: '' }
    let answer: ApiResponse
    try {
      answer = readAnswer(response.text)
    } catch (err) {
      if (signal.aborted) throw err
      // (a connection lost half-way is for the retry engine: tried again)
      if (err instanceof TypeError) throw err
      return { status: 200, text: '', nothing: err instanceof NothingRead }
    }
    // The model's thinking arrives as parts of its own (Gemini 3 Pro Image
    // even sends the pictures it tried on the way): not results
    const images = (answer.candidates?.[0]?.content?.parts ?? [])
      .filter((part) => !part.thought)
      .flatMap((part): ParsedImagePart[] =>
        part.inlineData?.data && part.inlineData.mimeType?.startsWith('image/')
          ? [{ base64: part.inlineData.data, mimeType: part.inlineData.mimeType }]
          : [],
      )
    if (answer.error && images.length === 0) {
      return { status: streamStatus(answer.error), text: JSON.stringify({ error: answer.error }), inStream: true }
    }
    return { status: 200, text: '', answer, images }
  }

  // The content filters, where the request sets them: in the form this
  // model has taken, or else the least filtering
  const asked = body.includes('"safetySettings":[')
  let form = safetyTaken.get(name) ?? 0
  // (Google said by name that it was the filters it refused)
  let saidSo = false
  const fields = new Set(leftOut.get(name))
  const shaped = () => withSafety(without(body, fields), FORMS[form])
  let payload = shaped()
  let reply = await exchange(payload)
  // (at most once per field there is to leave out, and per form of the filters)
  for (let round = 0; round < 2 + FORMS.length && reply.status === 400; round++) {
    const field = refusedField(reply.text, payload)
    if (field) fields.add(field)
    else {
      // (whether the model has taken the filters is asked now, not at the
      // start: another request of the run may have shown it meanwhile — and
      // it counts only if what it took is the form just refused, or one
      // that filters less: a later form taken says nothing for this one)
      const next = nextSafetyForm(reply.text, payload, form, (safetyTaken.get(name) ?? Infinity) <= form)
      if (next < 0) break
      saidSo ||= namesFilters(reply.text)
      form = next
    }
    payload = shaped()
    reply = await exchange(payload)
    // (went through without them: those fields were why)
    if (reply.status === 200 && fields.size > 0) leftOut.set(name, new Set(fields))
  }
  if (reply.status !== 200) {
    if (reply.inStream && reply.status === 401) {
      // The sign-in stopped being good half-way: dropped, and the next try
      // gets a new one the usual way (a failed try, not the end of the run)
      dropToken(token)
      throw Object.assign(new Error(reply.text), {
        status: 503,
        hint: 'Google stopped accepting the sign-in half-way through the answer',
      })
    }
    if (reply.status === 400) {
      refusedByModel.set(modelId, Date.now())
      changed()
    }
    fail(reply.status, reply.text, payload)
  }
  const answer = reply.answer
  // Not read: nothing is written down as taken. (A stream that ends with
  // nothing in it was cut off.)
  if (!answer) {
    const cut = reply.nothing && options.stream
    return { images: [], finishReason: 'STOP', text: cut ? 'the answer was cut off' : 'the answer could not be read' }
  }
  const images = reply.images ?? []
  const candidate = answer.candidates?.[0]
  const ratings = [...(answer.promptFeedback?.safetyRatings ?? []), ...(candidate?.safetyRatings ?? [])]
  // Google took the request as it was: remembered — a form that filters
  // more not in place of one that filters less, unless Google named the
  // filters as what it refused — and written down for the
  // panel, with any threshold Google says it put in place of the one asked
  if (asked) safetyTaken.set(name, saidSo ? form : Math.min(form, safetyTaken.get(name) ?? form))
  noteSent(modelId, payload, asked, asked ? form : FORMS.length - 1, [
    ...new Set(
      ratings
        .filter((rating) => rating.category && rating.overwrittenThreshold)
        .map((rating) => `${rating.category!.replace('HARM_CATEGORY_', '')}: ${rating.overwrittenThreshold}`),
    ),
  ])
  const text = (candidate?.content?.parts ?? [])
    .filter((part) => !part.thought && typeof part.text === 'string')
    .map((part) => part.text)
    .join(' ')
  // Which of the content filters blocked it, where Google says so (it does
  // not when they are off), and Google's own words
  const blockedBy = [
    ...new Set(
      ratings
        .filter((rating) => rating.blocked && rating.category)
        .map((rating) => HARM_WORDS[rating.category!] ?? rating.category!),
    ),
  ]
  const detail =
    [
      blockedBy.length > 0 ? `Google’s content filter: ${blockedBy.join(', ')}.` : '',
      refusalDetail(candidate?.finishMessage ?? answer.promptFeedback?.blockReasonMessage) ?? '',
    ]
      .filter(Boolean)
      .join(' ') || undefined
  // … or simply stop, with neither a picture nor a word on why
  if (
    options.stream &&
    images.length === 0 &&
    !candidate?.finishReason &&
    !answer.promptFeedback?.blockReason &&
    !detail
  ) {
    return { images: [], finishReason: 'STOP', text: 'the answer was cut off' }
  }
  return {
    images,
    blockReason: answer.promptFeedback?.blockReason,
    finishReason: candidate?.finishReason,
    detail,
    text: text || undefined,
  }
}

// The HTTP status an error inside a stream stands for: its code where that
// is one the rest of the app has a meaning for (errors.ts), otherwise what
// its name says ("try again" for the ones that pass)
function streamStatus(error: { code?: unknown; status?: unknown }): number {
  const code = Number(error.code)
  if ([400, 401, 403, 404, 429].includes(code) || (Number.isInteger(code) && code >= 500 && code <= 599)) return code
  const name = typeof error.status === 'string' ? error.status : ''
  if (name === 'RESOURCE_EXHAUSTED') return 429
  if (name === 'INVALID_ARGUMENT' || name === 'FAILED_PRECONDITION') return 400
  if (name === 'UNAUTHENTICATED') return 401
  if (name === 'PERMISSION_DENIED') return 403
  if (name === 'NOT_FOUND') return 404
  return name === 'UNAVAILABLE' || name === 'DEADLINE_EXCEEDED' ? 503 : 500
}

// A signal that is aborted when either of two is
function either(a: AbortSignal, b: AbortSignal | undefined): AbortSignal {
  if (!b) return a
  const both = new AbortController()
  const abort = () => both.abort()
  if (a.aborted || b.aborted) abort()
  else {
    a.addEventListener('abort', abort, { once: true })
    b.addEventListener('abort', abort, { once: true })
  }
  return both.signal
}

// What the API itself said, out of its JSON
function apiMessage(text: string): string {
  const found = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text)
  const message = found ? jsonText(found[1]) : text
  return message.length > 240 ? `${message.slice(0, 240)}…` : message
}

// The refusals with a known cause, as what they are and what to do. Anything
// else is left to the general wording (errors.ts).
//
// Google has renamed things in its console more than once; the names that
// stay are the service's (aiplatform.googleapis.com) and the role's
// (roles/aiplatform.user), so those are said too.
function explain(
  status: number,
  text: string,
  projectId: string,
  model: string,
  // The refused request said "Prominent people: Blocked"
  blocked: boolean,
): string | undefined {
  const said = apiMessage(text)
  const google = said ? ` Google said: ${said}` : ''
  if (status === 400 && /person.?generation/i.test(text)) {
    return (
      'Google did not accept the “People” setting for this request — choose another one in the settings panel ' +
      `(Picture → People).${google}`
    )
  }
  if (status === 400 && blocked && /prominent.?people/i.test(text)) {
    return (
      'Google did not accept “Prominent people: Blocked” for this model — only “Allowed” can be used with it ' +
      `(settings panel, Picture → Prominent people).${google}`
    )
  }
  if (status === 401) {
    return (
      'Google did not accept the sign-in, also after signing in again. Sign out and in again — and check that ' +
      `the OAuth client ID belongs to this site.${google}`
    )
  }
  if (status === 403) {
    if (/SERVICE_DISABLED|has not been used in project|it is disabled|API is not enabled/i.test(text)) {
      return (
        `The Vertex AI API (aiplatform.googleapis.com) is not enabled — in the project “${projectId}”, or in the ` +
        'project the OAuth client ID was created in, if that is another one: Google’s words below name it. ' +
        'Enable it there in the Google Cloud console (APIs & Services → Library), wait a minute or two, then try ' +
        `again.${google}`
      )
    }
    if (/BILLING_DISABLED|billing/i.test(text)) {
      return `The project “${projectId}” has no billing account linked — Vertex AI needs billing switched on.${google}`
    }
    if (/ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient authentication scopes/i.test(text)) {
      return (
        'The sign-in did not include access to Google Cloud — sign out, sign in again, and allow the access it ' +
        'asks for.'
      )
    }
    return (
      `This Google account may not use Vertex AI in the project “${projectId}”. Give it the role ` +
      'roles/aiplatform.user (shown as “Agent Platform User”, formerly “Vertex AI User”; IAM & Admin → IAM in ' +
      'the Google Cloud console) and, unless it owns the project, “Service Usage Consumer” — or check that the ' +
      `Project ID is right.${google}`
    )
  }
  if (status === 404) {
    return (
      `Google did not find the model “${model}” in the project “${projectId}” — check the Project ID, and that ` +
      `the project has access to this model.${google}`
    )
  }
  return undefined
}

// The Vertex AI counterpart of callGenerate (gemini.ts): the same inputs,
// the same result shape
export const callGenerateVertex: GenerateCaller = async ({ settings, references, enough, onSent }, signal) => {
  const model = getModel(settings.modelId)
  const { parts, systemInstruction } = promptParts(settings, references)

  const imageConfig: Record<string, unknown> = { ...peopleConfig(settings), ...PNG_ANSWER }
  if (settings.aspectRatio !== 'auto') imageConfig.aspectRatio = settings.aspectRatio
  if (model.supportsImageSize) imageConfig.imageSize = settings.imageSize

  // As with a key: the user's level where the model offers the choice,
  // "high" where it only thinks, nothing where it takes no level
  const thinkingConfig = !model.supportsThinking
    ? null
    : { thinkingLevel: model.thinkingLevels ? THINKING[settings.thinkingLevel] : 'HIGH' }

  // Grounding: the googleSearch tool; image search is a search type of it,
  // and then web search is named beside it when both are wanted (Google
  // Cloud's "Grounding with Google Search" page)
  const web = settings.groundWebSearch
  const image = settings.groundImageSearch
  const tools =
    model.supportsGrounding && (web || image)
      ? [{ googleSearch: image ? { searchTypes: { imageSearch: {}, ...(web ? { webSearch: {} } : {}) } } : {} }]
      : null

  const body = (sys: string | null, callParts: Part[]) =>
    JSON.stringify({
      contents: [{ role: 'user', parts: callParts }],
      ...(sys ? { systemInstruction: { parts: [{ text: sys }] } } : {}),
      ...(tools ? { tools } : {}),
      generationConfig: {
        responseModalities: ['TEXT', 'IMAGE'],
        ...(thinkingConfig ? { thinkingConfig } : {}),
        imageConfig,
      },
      ...filtersConfig(settings),
    })

  // (4K: asked for as a stream, see vertexGenerate)
  const stream = model.supportsImageSize && settings.imageSize === '4K'

  const sending = { stream, enough, onSent }
  try {
    return await vertexGenerate(settings.modelId, body(systemInstruction || null, parts), signal, sending)
  } catch (err) {
    // A model that rejects the systemInstruction field gets the instruction
    // in front of the user content instead, so it still applies
    if (systemInstruction && isSystemInstructionUnsupported(err)) {
      const parts2 = withInstructionInFront(systemInstruction, parts)
      return vertexGenerate(settings.modelId, body(null, parts2), signal, sending)
    }
    throw err
  }
}
