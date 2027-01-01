import type { EngineEvent, LaneState } from '../types'

export const IDLE_LANE: LaneState = {
  status: 'idle',
  lastReason: null,
  backoffUntil: null,
  since: null,
  sentAt: null,
  answerBy: null,
  arriving: false,
}

// A lane after one of the engine's lane events
export function laneAfter(lane: LaneState, event: Extract<EngineEvent, { type: 'lane' }>): LaneState {
  const now = Date.now()
  const running = event.status === 'running'
  // (a request that is over: what follows — preparing the picture, the next request — counts from now)
  const over = running && event.sentLimitMs === undefined && Boolean(lane.sentAt)
  const since = !running ? null : event.started || over || lane.status !== 'running' ? now : (lane.since ?? now)
  // (the answer of the request that is on its way has begun to arrive: no longer under a limit as a whole)
  if (running && event.arriving && lane.sentAt) return { ...lane, status: 'running', since, answerBy: null, arriving: true }
  // (a request that went out: since now, waited for until its limit)
  const sent = running && event.sentLimitMs !== undefined
  return {
    status: event.status,
    lastReason: event.reason ?? lane.lastReason,
    backoffUntil: event.status === 'backoff' ? (event.backoffUntil ?? null) : null,
    since,
    sentAt: sent ? now : null,
    answerBy: sent ? now + event.sentLimitMs! : null,
    arriving: false,
  }
}
