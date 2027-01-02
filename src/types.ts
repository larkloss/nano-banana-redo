export type AspectRatio = 'auto' | string

export type ImageSize = '1K' | '2K' | '4K'

export type OutputFormat = 'png' | 'jpg'

export type Provider = 'gemini' | 'xai' | 'openai'

// OpenAI GPT Image quality tiers; auto lets the model pick. xhigh and max
// exist only on the GPT Image 2.5 models.
export type OpenaiQuality = 'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

// Pixel budget the ratio chips are fitted into. Standard uses OpenAI's
// recommended ~1.5MP sizes; 2K and 4K are the documented larger tiers.
export type OpenaiSizeTier = 'standard' | '2k' | '4k'

// xAI's image resolution switch (distinct from Gemini's 1K/2K/4K imageSize)
export type XaiResolution = '1k' | '2k'

// Only grok-imagine-image-2.0 accepts this; medium is the server default
export type XaiQuality = 'low' | 'medium'

// Gemini Omni video output resolution; 360p is the cheap/fast draft tier
export type OmniResolution = '360p' | '720p' | '1080p' | '4k'

// How hard an image model thinks before it draws, on the models that let it
// be chosen (Nano Banana 3). Google's own default is 'medium'.
export type ThinkingChoice = 'minimal' | 'medium' | 'high'

// Vertex AI's imageConfig.personGeneration: adults and children (ALLOW_ALL),
// adults only (ALLOW_ADULT), or the field left out so the model decides
export type VertexPeople = 'all' | 'adult' | 'model'
// … and imageConfig.prominentPeople
export type VertexProminent = 'allow' | 'block'
// Vertex AI's content filters (safetySettings): every category a request
// can set turned off, or nothing said so that Google's default applies
export type VertexFilters = 'off' | 'default'

export interface Settings {
  modelId: string
  systemInstruction: string
  aspectRatio: AspectRatio
  imageSize: ImageSize
  thinkingLevel: ThinkingChoice
  xaiResolution: XaiResolution
  xaiQuality: XaiQuality
  omniResolution: OmniResolution
  openaiQuality: OpenaiQuality
  openaiSizeTier: OpenaiSizeTier
  // 'low' relaxes OpenAI's content filter for borderline-but-allowed prompts
  openaiModeration: 'auto' | 'low'
  // Nano Banana 3 / 2.1 grounding tools — opt-in, both off by default
  groundWebSearch: boolean
  groundImageSearch: boolean
  // Whether people may be drawn, and prominent people — only sent when
  // Google's models are reached through Vertex AI (the Gemini API has no
  // such fields)
  vertexPeople: VertexPeople
  vertexProminent: VertexProminent
  // … and the content filters (hate, harassment, sexually explicit,
  // dangerous content — for text and for pictures)
  vertexFilters: VertexFilters
  // Overrides the selected non-Gemini preset's ID — lets a brand-new model be used
  // by typing its ID, without waiting for a code change. Empty = use preset.
  xaiModelId: string
  format: OutputFormat
  targetCount: number
  attemptsCap: number
  prompt: string
  // Edits that only keep part of the answer need it in the source's exact
  // shape and close to its size; providers that take an explicit size use it
  matchSize?: { width: number; height: number }
  // The prompt already says which attached image is which (the edit studio
  // writes its own): providers must not number the images again
  imagesExplained?: boolean
}

export interface PromptVariant {
  id: string
  name: string
  text: string
}

export interface PromptModule {
  id: string
  // UI label only — never included in the assembled prompt
  name: string
  enabled: boolean
  text: string
  variants: PromptVariant[]
  // Variant last loaded into `text`; editing afterwards marks it dirty in the UI
  activeVariantId: string | null
  collapsed: boolean
}

export type PromptMode = 'simple' | 'modular'

export interface PromptWorkspace {
  mode: PromptMode
  modules: PromptModule[]
}

export interface ReferenceImage {
  id: string
  name: string
  mimeType: string
  base64: string
  objectUrl: string
}

export interface GeneratedImage {
  id: string
  // Whose picture it is: the subject the page was on when it was made (an
  // edit: that of the picture it was made from). In the file's name.
  subject?: string
  // 'video' items come from Gemini Omni and play instead of rendering as a still
  kind: 'image' | 'video'
  blob: Blob
  objectUrl: string
  // Reduced copies for the places that show a picture small (pictures only,
  // and only when the picture is bigger than the copy would be): a tiny one
  // for tiles and lists, a mid-size one for the gallery card. Never what is
  // shown large, downloaded, saved from the page, sent to a model or edited:
  // that is always `blob` / `objectUrl`.
  thumbUrl?: string
  cardUrl?: string
  width: number
  height: number
  // Seconds, video only
  duration?: number
  mimeType: string
  format: OutputFormat
  attempt: number
  modelId: string
  createdAt: number
  // Set on results of the edit studio: which edit chain and version they are
  edit?: { sessionId: string; version: number; prompt: string }
  // A picture the user brought in themselves (to edit), not a model's
  uploaded?: { name: string }
  // The format to download it in, when that isn't the one it is held in: an
  // "only around the arrows" result is kept as a lossless PNG while it is
  // being worked on, and saved in the format the user chose
  saveAs?: OutputFormat
}

export type RunStatus =
  | 'idle'
  | 'running'
  | 'complete'
  | 'cap-reached'
  | 'stopped'
  | 'error'

export type LaneStatus = 'idle' | 'running' | 'backoff' | 'done' | 'dead'

export interface LaneState {
  status: LaneStatus
  lastReason: string | null
  backoffUntil: number | null
  // Since when the lane has been at its current try
  since?: number | null
  // A request is on its way: since when, and when it is given up and sent
  // again if no answer has come (see answerLimit.ts) — or its answer has
  // begun to arrive (`arriving`). Null when nothing is on its way.
  sentAt?: number | null
  answerBy?: number | null
  arriving?: boolean
}

export interface RunState {
  status: RunStatus
  collected: number
  target: number
  attempts: number
  cap: number
  lanes: LaneState[]
  // What a lane is called where lanes are listed: "Key" (one per API key)
  // when left out, "Request" for the parallel requests of a Vertex AI run
  laneNoun?: string
  lastFailure: string | null
  errorMessage: string | null
}

export interface ParsedImagePart {
  base64: string
  mimeType: string
  // The picture as the bytes themselves, when it was made here (a composite,
  // a cut-out) rather than received as text: used as it is, and `base64` may
  // then be empty
  blob?: Blob
}

// ---------------------------------------------------------------------------
// Video app (Veo)
// ---------------------------------------------------------------------------

// 'references' → up to 3 asset images for character consistency;
// 'frames' → first-frame image-to-video with optional last frame.
// The Veo API forbids mixing the two, hence a mode switch.
export type VideoInputMode = 'references' | 'frames'

export interface VideoSettings {
  modelId: string
  aspectRatio: '16:9' | '9:16'
  resolution: '720p' | '1080p'
  durationSeconds: 4 | 6 | 8
  generateAudio: boolean
  negativePrompt: string
  seed: number | null
  personGeneration: 'allow_adult' | 'dont_allow'
  // Server default is ON; we only send the flag when the user opts out
  enhancePrompt: boolean
  inputMode: VideoInputMode
  targetCount: number
  attemptsCap: number
  prompt: string
}

export interface GeneratedVideo {
  id: string
  blob: Blob
  objectUrl: string
  mimeType: string
  modelId: string
  durationSeconds: number
  resolution: string
  aspectRatio: string
  attempt: number
  createdAt: number
}

// A video attempt is a long-running operation, so lanes surface which phase
// they are in (submit → poll for minutes → download the finished file).
export type VideoLaneStatus =
  | 'idle'
  | 'submitting'
  | 'polling'
  | 'downloading'
  | 'backoff'
  | 'done'
  | 'dead'

export interface VideoLaneState {
  status: VideoLaneStatus
  lastReason: string | null
  backoffUntil: number | null
  // When the current phase started — lets the UI show elapsed polling time
  phaseStartedAt: number | null
}

export interface VideoRunState {
  status: RunStatus
  collected: number
  target: number
  attempts: number
  cap: number
  lanes: VideoLaneState[]
  lastFailure: string | null
  errorMessage: string | null
}

export type VideoResult =
  | { kind: 'video'; blob: Blob; mimeType: string }
  // Safety-filtered or empty response — counts as a completed attempt, retried
  | { kind: 'filtered'; reason: string }

export type VideoEngineEvent =
  | { type: 'video'; blob: Blob; mimeType: string; attempt: number; lane: number }
  | { type: 'progress'; collected: number; attempts: number; cap: number }
  | { type: 'failure'; reason: string; attempts: number; cap: number; lane: number }
  | { type: 'lane'; lane: number; status: VideoLaneStatus; reason?: string; backoffUntil?: number }

export interface ParsedResponse {
  images: ParsedImagePart[]
  blockReason?: string
  finishReason?: string
  // The provider's own words about a refusal, where it gives any
  detail?: string
  text?: string
}

export type AttemptOutcome =
  | { kind: 'success'; images: ParsedImagePart[] }
  | { kind: 'moderation'; reason: string }
  | { kind: 'empty'; reason: string }
  | { kind: 'transient'; reason: string; retryDelayMs?: number; noAnswer?: boolean }
  | { kind: 'fatal'; message: string }
  | { kind: 'aborted' }

export type EngineEvent =
  | { type: 'image'; image: ParsedImagePart; attempt: number; lane: number }
  | { type: 'progress'; collected: number; attempts: number; cap: number }
  | { type: 'failure'; reason: string; attempts: number; cap: number; lane: number }
  | {
      type: 'lane'
      lane: number
      status: LaneStatus
      reason?: string
      backoffUntil?: number
      // With 'running': a try starts (`started`); a request went out just
      // now, with this limit on the wait for its answer (`sentLimitMs`) —
      // and its answer has begun to arrive (`arriving`). Neither: the
      // request is over, nothing is on its way.
      started?: boolean
      sentLimitMs?: number
      arriving?: boolean
    }

export interface RunSummary {
  result: 'complete' | 'cap-reached' | 'stopped' | 'error'
  collected: number
  attempts: number
  errorMessage?: string
}
