import type { AttemptOutcome, ParsedResponse } from '../types'
import { NoAnswer } from './answerLimit'

const MODERATION_FINISH_REASONS = new Set([
  'SAFETY',
  'IMAGE_SAFETY',
  'PROHIBITED_CONTENT',
  'RECITATION',
  'BLOCKLIST',
  'SPII',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
  'IMAGE_OTHER',
])

export function classifyResponse(parsed: ParsedResponse): AttemptOutcome {
  if (parsed.images.length > 0) {
    return { kind: 'success', images: parsed.images }
  }
  if (parsed.blockReason && parsed.blockReason !== 'BLOCKED_REASON_UNSPECIFIED') {
    return { kind: 'moderation', reason: `Prompt blocked: ${parsed.blockReason}${said(parsed)}` }
  }
  if (parsed.finishReason && MODERATION_FINISH_REASONS.has(parsed.finishReason)) {
    return { kind: 'moderation', reason: `Generation blocked: ${parsed.finishReason}${said(parsed)}` }
  }
  // No picture, and the provider's own words about it: a refusal by another
  // name (Google also ends such answers with OTHER or NO_IMAGE) — unless the
  // answer ended for a reason that is none (it ran out of room, say) and the
  // words name no filter: then they are passed on as what they are
  const refusal =
    Boolean(parsed.detail) &&
    (!parsed.finishReason || !NOT_A_REFUSAL.has(parsed.finishReason) || /(people|content) filter/.test(parsed.detail!))
  if (refusal) {
    return { kind: 'moderation', reason: `Generation blocked: ${parsed.finishReason ?? 'no picture'}${said(parsed)}` }
  }
  const detail = parsed.text ? ` ("${truncate(parsed.text, 80)}")` : ''
  return { kind: 'empty', reason: `No image in response${detail}${said(parsed)}` }
}

const NOT_A_REFUSAL = new Set(['STOP', 'MAX_TOKENS', 'MALFORMED_FUNCTION_CALL'])

const said = (parsed: ParsedResponse) => (parsed.detail ? ` — ${truncate(parsed.detail, 320)}` : '')

// Some providers report a blocked generation as an HTTP error rather than a
// finish reason (xAI answers 400 with {"code":"imagine:content-moderated"}).
// That is a per-attempt outcome, not a broken request, so it must be retried
// like any other moderation block instead of killing the lane.
// Matches xAI's imagine:content-moderated, OpenAI's moderation_blocked /
// "rejected as a result of our safety system" / content_policy_violation.
const MODERATION_MESSAGE =
  /content[-_\s]?moderat|moderated|moderation[-_\s]?blocked|rejected by (?:content )?moderation|safety[-_\s]?(?:filter|system)|content[-_\s]?policy[-_\s]?violation/i

export function isModerationMessage(message: string): boolean {
  return MODERATION_MESSAGE.test(message)
}

export function classifyError(err: unknown): AttemptOutcome {
  if (isAbortError(err)) return { kind: 'aborted' }
  // No answer within the limit (answerLimit.ts): sent again, and no try
  if (err instanceof NoAnswer) return { kind: 'transient', reason: err.message, noAnswer: true }

  const message = err instanceof Error ? err.message : String(err)
  const status = extractStatus(err, message)

  // A refusal whose cause the caller knew (vertex.ts): said as that, with
  // what to do about it — nothing a second try would change
  const explained = (err as { explained?: unknown } | null)?.explained
  if (typeof explained === 'string' && explained) return { kind: 'fatal', message: explained }

  if (isModerationMessage(message)) {
    // Providers that embed JSON get their own text pulled out; a caller that
    // already wrote a readable sentence (openai.ts) is shown as-is
    return { kind: 'moderation', reason: truncate(extractApiMessage(message) ?? message, 200) }
  }
  if (status === 429) {
    return { kind: 'transient', reason: 'Rate limited (429)', retryDelayMs: extractRetryDelayMs(message) }
  }
  // (Google's "aborted", "cancelled" and "timed out": try again, it says)
  if (status === 408 || status === 409 || status === 499) {
    return { kind: 'transient', reason: `Server error (${status})` }
  }
  if (status !== null && status >= 500) {
    // (what the caller knows about it, said if the run gives up over it)
    const hint = (err as { hint?: unknown } | null)?.hint
    return { kind: 'transient', reason: `Server error (${status})${typeof hint === 'string' && hint ? ` — ${hint}` : ''}` }
  }
  if (status === 400 || status === 401 || status === 403 || status === 404) {
    return { kind: 'fatal', message: fatalHint(status, message) }
  }
  // No HTTP status — almost certainly a network failure
  if (err instanceof TypeError || /fetch|network|ECONN/i.test(message)) {
    return { kind: 'transient', reason: 'Network error' }
  }
  return { kind: 'fatal', message: truncate(extractApiMessage(message) ?? message, 300) }
}

function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return true
  if (!(err instanceof Error)) return false
  if (err.name === 'AbortError') return true
  // An answer from the API (it has an HTTP status) is no Stop, whatever its
  // text says — "the operation was aborted" is one of Google's own errors
  if (typeof (err as { status?: unknown }).status === 'number') return false
  return /abort/i.test(err.message)
}

function extractStatus(err: unknown, message: string): number | null {
  if (err && typeof err === 'object' && 'status' in err && typeof (err as { status: unknown }).status === 'number') {
    return (err as { status: number }).status
  }
  const m = message.match(/\b(400|401|403|404|429|500|502|503|504)\b/)
  return m ? Number(m[1]) : null
}

function extractRetryDelayMs(message: string): number | undefined {
  const m = message.match(/"retryDelay"\s*:\s*"([\d.]+)s"/)
  return m ? Math.ceil(Number(m[1]) * 1000) : undefined
}

function fatalHint(status: number, message: string): string {
  const short = truncate(extractApiMessage(message) ?? message, 300)
  if (status === 401 || status === 403) return `Access denied (${status}) — check your API key. ${short}`
  if (status === 404) return `Model not found (404) — your key may not have access to this model. ${short}`
  return `Request rejected (${status}). ${short}`
}

function extractApiMessage(message: string): string | null {
  // Gemini nests the text under "message"; xAI puts it in "error". The text
  // is a JSON string: a quotation mark inside it is written \" and is not
  // its end
  const m =
    message.match(/"message"\s*:\s*"((?:[^"\\]|\\.)+)"/) ?? message.match(/"error"\s*:\s*"((?:[^"\\]|\\.)+)"/)
  return m ? jsonText(m[1]) : null
}

// The inside of a JSON string as the text it stands for (\" \u003d \n …),
// on one line
export function jsonText(inside: string): string {
  try {
    return (JSON.parse(`"${inside}"`) as string).replace(/\s+/g, ' ')
  } catch {
    return inside.replace(/\\n/g, ' ').replace(/\\(.)/g, '$1')
  }
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s
}
