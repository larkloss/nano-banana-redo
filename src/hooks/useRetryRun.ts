import { useCallback, useRef, useState } from 'react'
import type { EngineEvent, GeneratedImage, LaneState, ParsedImagePart, RunState, RunSummary, Settings } from '../types'
import { callGenerate } from '../lib/gemini'
import { callGenerateVertex } from '../lib/vertex'
import type { GenerateCaller } from '../lib/gemini'
import { callGenerateXai } from '../lib/xai'
import { callGenerateOpenai } from '../lib/openai'
import { callGenerateOmni } from '../lib/omni'
import { mockCallGenerate, isMockMode } from '../lib/mockGemini'
import { runGeneration } from '../lib/retryEngine'
import { processImagePart, processVideoPart } from '../lib/imageUtils'
import { getModel, getProvider } from '../lib/models'
import { holdGoogleAccess } from '../lib/googleAccess'

export const IDLE_RUN_STATE: RunState = {
  status: 'idle',
  collected: 0,
  target: 0,
  attempts: 0,
  cap: 0,
  lanes: [],
  lastFailure: null,
  errorMessage: null,
}

export type FinishedRun = RunSummary & { lastFailure: string | null }

// `vertex`: the run goes through Vertex AI (see routeFor in googleAccess.ts)
export function pickCaller(settings: Settings, vertex = false): GenerateCaller {
  if (isMockMode()) return mockCallGenerate
  const provider = getProvider(settings.modelId)
  if (provider === 'xai') return callGenerateXai
  if (provider === 'openai') return callGenerateOpenai
  if (getModel(settings.modelId).output === 'video') return callGenerateOmni
  return vertex ? callGenerateVertex : callGenerate
}

// One retry run at a time: the shared auto-retry engine plus the live state
// the UI shows (counters, per-key lanes, last refusal). The generator gallery
// and the edit studio each own an instance, so they can run side by side.
export function useRetryRun() {
  const [runState, setRunState] = useState<RunState>(IDLE_RUN_STATE)
  const abortRef = useRef<AbortController | null>(null)
  const runningRef = useRef(false)

  const start = useCallback(
    async (
      keys: string[],
      settings: Settings,
      references: ParsedImagePart[],
      // `part` is the image as the engine received it (before re-encoding)
      onImage: (image: GeneratedImage, part: ParsedImagePart) => void,
      options: {
        singleSourcePrompt?: string
        // Post-processes each provider answer (e.g. the local-edit compositor)
        wrapCaller?: (caller: GenerateCaller) => GenerateCaller
        // The run goes through Vertex AI: `keys` then holds one entry per
        // request at a time, not API keys
        vertex?: boolean
      } = {},
    ): Promise<FinishedRun | null> => {
      if (runningRef.current || keys.length === 0) return null
      runningRef.current = true
      const controller = new AbortController()
      abortRef.current = controller

      setRunState({
        status: 'running',
        collected: 0,
        target: settings.targetCount,
        attempts: 0,
        cap: settings.attemptsCap,
        lanes: keys.map<LaneState>(() => ({ status: 'idle', lastReason: null, backoffUntil: null })),
        ...(options.vertex ? { laneNoun: 'Request' } : {}),
        lastFailure: null,
        errorMessage: null,
      })

      const isVideoModel = getModel(settings.modelId).output === 'video'
      // Images are decoded/re-encoded asynchronously; the run only counts as
      // finished for the caller once every one of them has been delivered
      const pending: Promise<void>[] = []
      let lastFailure: string | null = null

      const onEvent = (event: EngineEvent) => {
        if (event.type === 'image') {
          const meta = { attempt: event.attempt, modelId: settings.modelId }
          const processed = isVideoModel
            ? processVideoPart(event.image, meta)
            : processImagePart(event.image, settings.format, meta)
          const part = event.image
          pending.push(
            processed.then(
              (img) => onImage(img, part),
              () => undefined,
            ),
          )
          setRunState((prev) => ({ ...prev, collected: prev.collected + 1 }))
        } else if (event.type === 'progress') {
          setRunState((prev) => ({ ...prev, attempts: event.attempts }))
        } else if (event.type === 'failure') {
          lastFailure = event.reason
          setRunState((prev) => ({
            ...prev,
            attempts: event.attempts,
            // (told apart by key; the requests of a Vertex AI run are all alike)
            lastFailure:
              prev.lanes.length > 1 && !options.vertex ? `Key ${event.lane + 1}: ${event.reason}` : event.reason,
          }))
        } else if (event.type === 'lane') {
          setRunState((prev) => ({
            ...prev,
            lanes: prev.lanes.map((laneState, i) =>
              i === event.lane
                ? {
                    status: event.status,
                    lastReason: event.reason ?? laneState.lastReason,
                    backoffUntil: event.status === 'backoff' ? (event.backoffUntil ?? null) : null,
                  }
                : laneState,
            ),
          }))
        }
      }

      let summary: RunSummary
      const caller = pickCaller(settings, options.vertex)
      // (a run keeps the Vertex AI settings it started with, whatever another tab changes meanwhile)
      const release = options.vertex ? holdGoogleAccess() : null
      try {
        summary = await runGeneration(
          options.wrapCaller ? options.wrapCaller(caller) : caller,
          {
            keys,
            settings,
            references,
            singleSourcePrompt: options.singleSourcePrompt,
            ...(options.vertex ? { lanePrefix: () => '' } : {}),
          },
          controller.signal,
          onEvent,
        )
      } catch (err) {
        summary = {
          result: 'error',
          collected: 0,
          attempts: 0,
          errorMessage: err instanceof Error ? err.message : String(err),
        }
      } finally {
        release?.()
      }
      await Promise.all(pending)
      setRunState((prev) => ({
        ...prev,
        status: summary.result,
        attempts: summary.attempts || prev.attempts,
        errorMessage: summary.errorMessage ?? null,
      }))
      runningRef.current = false
      abortRef.current = null
      return { ...summary, lastFailure }
    },
    [],
  )

  const stop = useCallback(() => {
    abortRef.current?.abort()
  }, [])

  const reset = useCallback(() => {
    if (!runningRef.current) setRunState(IDLE_RUN_STATE)
  }, [])

  return { runState, start, stop, reset, isRunning: runState.status === 'running' }
}
