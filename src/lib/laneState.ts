import type { EngineEvent, LaneState } from '../types'

export const IDLE_LANE: LaneState = { status: 'idle', lastReason: null, backoffUntil: null, sentAt: null, answerBy: null }

// A lane after one of the engine's lane events
export function laneAfter(lane: LaneState, event: Extract<EngineEvent, { type: 'lane' }>): LaneState {
  // (a request that went out: since now, waited for until its limit)
  const sent = event.status === 'running' && event.sentLimitMs !== undefined
  const now = Date.now()
  return {
    status: event.status,
    lastReason: event.reason ?? lane.lastReason,
    backoffUntil: event.status === 'backoff' ? (event.backoffUntil ?? null) : null,
    sentAt: sent ? now : null,
    answerBy: sent ? now + event.sentLimitMs! : null,
  }
}
