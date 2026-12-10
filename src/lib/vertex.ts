import type { ParsedImagePart, ParsedResponse, Settings, ThinkingChoice } from '../types'
import {
  isSystemInstructionUnsupported,
  promptParts,
  withInstructionInFront,
  type GenerateCaller,
  type Part,
} from './gemini'
import { getModel } from './models'
import { getGoogleAccess } from './googleAccess'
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

// Opaque answers are JPEGs unless a PNG is asked for: always asked for
export const PNG_ANSWER = { imageOutputOptions: { mimeType: 'image/png' } }

interface ApiPart {
  text?: string
  thought?: boolean
  inlineData?: { mimeType?: string; data?: string }
}
interface ApiResponse {
  candidates?: { content?: { parts?: ApiPart[] }; finishReason?: string }[]
  promptFeedback?: { blockReason?: string }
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
export async function vertexGenerate(modelId: string, body: string, signal: AbortSignal): Promise<ParsedResponse> {
  const model = getModel(modelId)
  const { projectId } = getGoogleAccess()
  const name = model.vertexId ?? model.id
  const project = `${API}/projects/${encodeURIComponent(projectId)}/locations/global`
  const url = `${project}/publishers/google/models/${name}:generateContent`
  const post = (token: string) =>
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body,
      signal,
    })
  let token = await getAccessToken(signal)
  let response = await post(token)
  if (response.status === 401) {
    void response.body?.cancel().catch(() => undefined)
    dropToken(token)
    token = await getAccessToken(signal)
    response = await post(token)
    // (turned away again: this token is no good either, and is not kept as a sign-in)
    if (response.status === 401) dropToken(token)
  }
  if (!response.ok) {
    const text = (await response.text().catch(() => '')).trim()
    const explained = explain(response.status, text, projectId, name)
    throw Object.assign(new Error(text || `HTTP ${response.status}`), { status: response.status, explained })
  }
  let answer: ApiResponse
  try {
    answer = (await response.json()) as ApiResponse
  } catch (err) {
    if (signal.aborted) throw err
    return { images: [], finishReason: 'STOP', text: 'the answer could not be read' }
  }
  const candidate = answer.candidates?.[0]
  // The model's thinking arrives as parts of its own (Gemini 3 Pro Image
  // even sends the pictures it tried on the way): not results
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

// What the API itself said, out of its JSON
function apiMessage(text: string): string {
  const found = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text)
  const message = found ? found[1].replace(/\\n/g, ' ').replace(/\\(.)/g, '$1') : text
  return message.length > 240 ? `${message.slice(0, 240)}…` : message
}

// The refusals with a known cause, as what they are and what to do. Anything
// else is left to the general wording (errors.ts).
function explain(status: number, text: string, projectId: string, model: string): string | undefined {
  const said = apiMessage(text)
  const google = said ? ` Google said: ${said}` : ''
  if (status === 400 && /person.?generation/i.test(text)) {
    return (
      'Google did not accept the “People” setting for this request — choose another one in the settings panel ' +
      `(Picture → People).${google}`
    )
  }
  if (status === 400 && /prominent.?people/i.test(text)) {
    return (
      'Google did not accept the “Prominent people” setting for this request — choose the other one in the ' +
      `settings panel (Picture → Prominent people).${google}`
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
        `The Vertex AI API is not enabled in the project “${projectId}”. Enable “Vertex AI API” for it in the ` +
        'Google Cloud console (APIs & Services → Library), wait a minute or two, then try again.'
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
      `This Google account may not use Vertex AI in the project “${projectId}”. Give it the “Vertex AI User” role ` +
      `(IAM & Admin → IAM in the Google Cloud console) — or check that the Project ID is right.${google}`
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
export const callGenerateVertex: GenerateCaller = async ({ settings, references }, signal) => {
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
    })

  try {
    return await vertexGenerate(settings.modelId, body(systemInstruction || null, parts), signal)
  } catch (err) {
    // A model that rejects the systemInstruction field gets the instruction
    // in front of the user content instead, so it still applies
    if (systemInstruction && isSystemInstructionUnsupported(err)) {
      return vertexGenerate(settings.modelId, body(null, withInstructionInFront(systemInstruction, parts)), signal)
    }
    throw err
  }
}
