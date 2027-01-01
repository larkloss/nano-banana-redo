import type { AttemptOutcome, EngineEvent, LaneStatus, ParsedImagePart, RunSummary, Settings } from '../types'
import type { GenerateCaller, GenerateParams } from './gemini'
import { classifyError, classifyResponse } from './errors'

// Consecutive transient failures (429/5xx/network) before a lane gives up.
const MAX_CONSECUTIVE_TRANSIENT = 6
// Requests in a row that got no answer at all (answerLimit.ts) before a lane
// gives up. Fewer than for errors: each took minutes, and Google may have
// made — and billed — every one of them.
const MAX_CONSECUTIVE_NO_ANSWER = 3
const UNANSWERED_ADVICE =
  'Check the connection, or a VPN or proxy in between. The requests may still have been made, and billed.'
const BACKOFF_BASE_MS = 2000
const BACKOFF_MAX_MS = 60000

export interface RunParams {
  keys: string[]
  settings: Settings
  references: ParsedImagePart[]
  singleSourcePrompt?: string
  // What a lane's messages open with ("Key 2: " when left out). Lanes that
  // share one identity (Vertex AI) are not told apart: ''.
  lanePrefix?: (lane: number) => string
}

type LaneExit = 'done' | 'cap' | 'fatal' | 'stopped'

// One worker lane per API key, all racing against shared counters:
// `collected` (target) and `attemptsStarted` (cap). attempts count completed
// generation calls (success + moderation + empty); transient errors (429/5xx)
// back off per-lane without consuming the cap. Near the target both lanes may
// have a call in flight, so a run can overshoot by up to keys.length-1 images.
export async function runGeneration(
  call: GenerateCaller,
  params: RunParams,
  signal: AbortSignal,
  onEvent: (event: EngineEvent) => void,
): Promise<RunSummary> {
  const { targetCount, attemptsCap } = params.settings
  const shared = { collected: 0, attemptsStarted: 0, attemptsCompleted: 0 }
  const fatalMessages: string[] = []
  // A lane gave up because nothing answered: the run's last word says what to look at (once)
  let unanswered = false
  const prefix = params.lanePrefix ?? ((lane: number) => `Key ${lane + 1}: `)
  // Told to the callers when the last picture is in (GenerateParams.enough)
  const enough = new AbortController()

  const laneEvent = (lane: number, status: LaneStatus, reason?: string, backoffUntil?: number) =>
    onEvent({ type: 'lane', lane, status, reason, backoffUntil })

  async function worker(lane: number, apiKey: string): Promise<LaneExit> {
    let consecutiveTransient = 0
    let consecutiveNoAnswer = 0
    const callParams: GenerateParams = {
      apiKey,
      settings: params.settings,
      references: params.references,
      singleSourcePrompt: params.singleSourcePrompt,
      enough: enough.signal,
      // (a request went out, its answer began to arrive, or it is over: the
      // page shows what is waited for, since when and until when)
      onSent: (sent) =>
        onEvent({ type: 'lane', lane, status: 'running', sentLimitMs: sent?.limitMs, arriving: sent?.arriving }),
    }

    while (true) {
      if (signal.aborted) return 'stopped'
      if (shared.collected >= targetCount) {
        laneEvent(lane, 'done')
        return 'done'
      }
      if (shared.attemptsStarted >= attemptsCap) {
        laneEvent(lane, 'done')
        return 'cap'
      }

      shared.attemptsStarted += 1
      onEvent({ type: 'lane', lane, status: 'running', started: true })

      let outcome: AttemptOutcome
      try {
        const parsed = await call(callParams, signal)
        outcome = classifyResponse(parsed)
      } catch (err) {
        outcome = classifyError(err)
      }

      switch (outcome.kind) {
        case 'success': {
          shared.attemptsCompleted += 1
          consecutiveTransient = 0
          consecutiveNoAnswer = 0
          for (const image of outcome.images) {
            shared.collected += 1
            onEvent({ type: 'image', image, attempt: shared.attemptsCompleted, lane })
          }
          if (shared.collected >= targetCount) enough.abort()
          onEvent({
            type: 'progress',
            collected: shared.collected,
            attempts: shared.attemptsCompleted,
            cap: attemptsCap,
          })
          break
        }
        case 'moderation':
        case 'empty': {
          shared.attemptsCompleted += 1
          consecutiveTransient = 0
          consecutiveNoAnswer = 0
          onEvent({
            type: 'failure',
            reason: outcome.reason,
            attempts: shared.attemptsCompleted,
            cap: attemptsCap,
            lane,
          })
          break
        }
        case 'transient': {
          // Refund the reservation — transient errors don't consume the cap
          shared.attemptsStarted -= 1
          consecutiveTransient += 1
          consecutiveNoAnswer = outcome.noAnswer ? consecutiveNoAnswer + 1 : 0
          if (consecutiveNoAnswer >= MAX_CONSECUTIVE_NO_ANSWER || consecutiveTransient > MAX_CONSECUTIVE_TRANSIENT) {
            const silent = consecutiveNoAnswer >= MAX_CONSECUTIVE_NO_ANSWER
            if (silent) unanswered = true
            const gaveUp = silent
              ? `giving up: ${MAX_CONSECUTIVE_NO_ANSWER} requests in a row ended without an answer — the last: ${outcome.reason}`
              : `giving up after repeated errors (${outcome.reason})`
            const message = prefix(lane) ? prefix(lane) + gaveUp : gaveUp[0].toUpperCase() + gaveUp.slice(1)
            fatalMessages.push(message)
            laneEvent(lane, 'dead', message)
            return 'fatal'
          }
          const delayMs =
            outcome.retryDelayMs ??
            Math.min(BACKOFF_BASE_MS * 2 ** (consecutiveTransient - 1) + Math.random() * 500, BACKOFF_MAX_MS)
          laneEvent(lane, 'backoff', outcome.reason, Date.now() + delayMs)
          await sleep(delayMs, signal)
          break
        }
        case 'fatal': {
          const message = `${prefix(lane)}${outcome.message}`
          fatalMessages.push(message)
          laneEvent(lane, 'dead', message)
          return 'fatal'
        }
        case 'aborted':
          // (not Stop: a request that never went out, because the others
          // brought the last picture while it waited — no try, lane done)
          if (!signal.aborted && enough.signal.aborted) {
            shared.attemptsStarted -= 1
            laneEvent(lane, 'done')
            return 'done'
          }
          return 'stopped'
      }
    }
  }

  const exits = await Promise.all(params.keys.map((key, i) => worker(i, key)))

  let result: RunSummary['result']
  if (signal.aborted) result = 'stopped'
  else if (shared.collected >= targetCount) result = 'complete'
  else if (exits.length > 0 && exits.every((e) => e === 'fatal' || e === 'stopped')) result = 'error'
  else result = 'cap-reached'

  return {
    result,
    collected: shared.collected,
    attempts: shared.attemptsCompleted,
    // (lanes without a name of their own say the same thing once)
    errorMessage:
      result === 'error'
        ? ([...new Set(fatalMessages)].join(' · ') || 'No usable API key') + (unanswered ? `. ${UNANSWERED_ADVICE}` : '')
        : undefined,
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
  })
}
