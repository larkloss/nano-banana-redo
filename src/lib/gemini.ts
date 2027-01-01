import { GoogleGenAI, ThinkingLevel } from '@google/genai'
import { answerLimitMs, sentWithin, type Sent } from './answerLimit'
import type { ParsedImagePart, ParsedResponse, Settings, ThinkingChoice } from '../types'
import { getModel } from './models'
import { captionedReferences, referenceName } from './mentions'

export interface GenerateParams {
  apiKey: string
  settings: Settings
  references: ParsedImagePart[]
  // Prompt to use if a provider can only take the first source image (xAI's
  // single-image fallback). Needed when the prompt talks about the other
  // images, e.g. the arrow guide of a marked edit.
  singleSourcePrompt?: string
  // Aborted once the run has every picture it asked for. A request that is
  // still only waiting for something (the Google sign-in, see vertex.ts) has
  // no reason to go out then. Requests under way are not ended by it.
  enough?: AbortSignal
  // Told when a request goes out (with the limit on the wait for its
  // answer), and when it is over (answerLimit.ts) — so that the page can
  // show the wait
  onSent?: (sent: Sent) => void
}

export type GenerateCaller = (params: GenerateParams, signal: AbortSignal) => Promise<ParsedResponse>

let cachedClient: GoogleGenAI | null = null
let cachedKey = ''

function getClient(apiKey: string): GoogleGenAI {
  if (!cachedClient || cachedKey !== apiKey) {
    cachedClient = new GoogleGenAI({ apiKey })
    cachedKey = apiKey
  }
  return cachedClient
}

export type Part = { text: string } | { inlineData: { mimeType: string; data: string } }

const THINKING: Record<ThinkingChoice, ThinkingLevel> = {
  minimal: ThinkingLevel.MINIMAL,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
}

const capitalise = (text: string) => text[0].toUpperCase() + text.slice(1)

// What a request says, however it travels (the Gemini API here, Vertex AI
// in vertex.ts): the reference pictures, then the prompt — and the system
// instruction that goes beside them
export function promptParts(
  settings: Settings,
  references: ParsedImagePart[],
): { parts: Part[]; systemInstruction: string } {
  // "@2" in the prompt (or the system instruction) points at the second
  // reference: caption each picture so the model knows which is which
  const mentions = settings.imagesExplained
    ? { captions: false, prompt: settings.prompt, systemInstruction: settings.systemInstruction }
    : captionedReferences(settings.prompt, settings.systemInstruction, references.length)
  const parts: Part[] = [
    ...references.flatMap((r, i): Part[] => [
      ...(mentions.captions ? [{ text: `${capitalise(referenceName(i + 1))}:` }] : []),
      { inlineData: { mimeType: r.mimeType, data: r.base64 } },
    ]),
    { text: mentions.prompt },
  ]
  return { parts, systemInstruction: mentions.systemInstruction.trim() }
}

// The same instruction for a model that rejects the systemInstruction field:
// said first in the user's own turn, so it still applies
export const withInstructionInFront = (systemInstruction: string, parts: Part[]): Part[] => [
  { text: `Instructions:\n${systemInstruction}` },
  ...parts,
]

export const callGenerate: GenerateCaller = async ({ apiKey, settings, references, onSent }, signal) => {
  const ai = getClient(apiKey)
  const model = getModel(settings.modelId)
  const { parts, systemInstruction } = promptParts(settings, references)

  const imageConfig: Record<string, string> = {}
  if (settings.aspectRatio !== 'auto') imageConfig.aspectRatio = settings.aspectRatio
  if (model.supportsImageSize) imageConfig.imageSize = settings.imageSize

  // Nano Banana 3 and 2.1 accept a thinking level for image generation
  // (both would think at "medium" left alone). On Nano Banana 3 it is the
  // user's choice; on 2.1 it is hard-wired to HIGH for best prompt adherence.
  // Sending it to a model that doesn't support it (Pro) would error, so it's
  // gated.
  const thinkingConfig = !model.supportsThinking
    ? null
    : { thinkingLevel: model.thinkingLevels ? THINKING[settings.thinkingLevel] : ThinkingLevel.HIGH }

  // Grounding (Nano Banana 3 and 2.1): Web Search feeds the model text results about
  // the prompt; Image Search additionally returns image bytes it can draw from.
  // Both ride on the googleSearch tool — image search is a searchTypes flag on
  // it. Only sent for models that support it, since others reject tools.
  const tools =
    model.supportsGrounding && (settings.groundWebSearch || settings.groundImageSearch)
      ? [
          {
            googleSearch: settings.groundImageSearch ? { searchTypes: { imageSearch: {} } } : {},
          },
        ]
      : null

  // (a request that gets no answer is given up and sent again: answerLimit.ts)
  // (the reference pictures are all but the whole of the request)
  const bytes = references.reduce((sum, reference) => sum + reference.base64.length, 0)
  // (Google's library reads the answer by itself: the page cannot watch it
  // come in, so here the limit is on the whole exchange, download included)
  const limitMs = answerLimitMs(model.supportsImageSize && settings.imageSize === '4K' ? 'large' : 'picture', bytes, true)
  const doCall = (sys: string | null, callParts: Part[]) =>
    sentWithin(signal, limitMs, onSent, (limited) =>
      ai.models.generateContent({
        model: settings.modelId,
        contents: [{ role: 'user', parts: callParts }],
        config: {
          responseModalities: ['TEXT', 'IMAGE'],
          ...(sys ? { systemInstruction: sys } : {}),
          ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
          ...(thinkingConfig ? { thinkingConfig } : {}),
          ...(tools ? { tools } : {}),
          abortSignal: limited,
        },
      }),
    )

  let response
  try {
    response = await doCall(systemInstruction || null, parts)
  } catch (err) {
    // Some image models reject the systemInstruction field; fall back to
    // prepending the instruction to the user content so it still applies.
    if (systemInstruction && isSystemInstructionUnsupported(err)) {
      response = await doCall(null, withInstructionInFront(systemInstruction, parts))
    } else {
      throw err
    }
  }

  const candidate = response.candidates?.[0]
  const images = (candidate?.content?.parts ?? [])
    .filter((p) => p.inlineData?.mimeType?.startsWith('image/') && p.inlineData.data)
    .map((p) => ({ base64: p.inlineData!.data!, mimeType: p.inlineData!.mimeType! }))
  const text = (candidate?.content?.parts ?? [])
    .filter((p) => typeof p.text === 'string')
    .map((p) => p.text)
    .join(' ')

  return {
    images,
    blockReason: response.promptFeedback?.blockReason as string | undefined,
    finishReason: candidate?.finishReason as string | undefined,
    text: text || undefined,
  }
}

export function isSystemInstructionUnsupported(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const status = 'status' in err ? (err as { status?: unknown }).status : undefined
  return status === 400 && /(system|developer)[ _]instruction/i.test(err.message)
}
