import { useCallback, useEffect, useRef, useState } from 'react'
import type { PromptWorkspace, Settings } from '../types'
import type { FileSubjects } from '../lib/subjects'
import {
  checkPermission,
  isFileSyncSupported,
  pickExistingSyncFile,
  pickNewSyncFile,
  readPayload,
  recallHandle,
  rememberHandle,
  writePayload,
  type PromptFilePayload,
  type SyncFileHandle,
} from '../lib/promptFile'

const SLOT = 'generator'
const LOCAL_STAMP_KEY = 'nbr.promptSync.updatedAt'
const WRITE_DEBOUNCE_MS = 1200

export type SyncStatus =
  | { kind: 'unsupported' }
  | { kind: 'off' }
  | { kind: 'needs-permission'; fileName: string }
  | { kind: 'ready'; fileName: string; savedAt: number | null }
  | { kind: 'saving'; fileName: string }
  | { kind: 'error'; fileName: string | null; message: string }

interface Params {
  workspace: PromptWorkspace
  settings: Settings
  // The other subjects (nothing while there is only the first one)
  subjects?: FileSubjects
  // Goes up whenever the subjects changed because another tab of this browser
  // stored something (and not through an edit made in this one)
  takenIn?: number
  // Applied when the file turns out to be newer than what's in this browser
  onAdopt: (payload: PromptFilePayload) => void
}

// Mirrors the prompt library and run settings into a user-picked file. The
// file is the durable copy — localStorage stays as the fast local cache.
export function usePromptFileSync({ workspace, settings, subjects, takenIn = 0, onAdopt }: Params) {
  const supported = isFileSyncSupported()
  const [status, setStatus] = useState<SyncStatus>(supported ? { kind: 'off' } : { kind: 'unsupported' })
  const handleRef = useRef<SyncFileHandle | null>(null)
  // Serialized copy of what the file is known to hold, so echoing an adopted
  // payload back to disk (and pointless rewrites) can be skipped
  const syncedRef = useRef<string | null>(null)
  const localStampRef = useRef<number>(readLocalStamp())
  // Last content seen by the change watcher, to tell real edits from re-renders
  const baselineRef = useRef<string | null>(null)
  const takenInRef = useRef(takenIn)
  const writeTimer = useRef<number | undefined>(undefined)
  // Latest values for the debounced writer, which fires long after render
  const liveRef = useRef({ workspace, settings, subjects })
  useEffect(() => {
    liveRef.current = { workspace, settings, subjects }
  }, [workspace, settings, subjects])

  // (without subjects this is what it always was)
  const bodyOf = (w: PromptWorkspace, s: Settings, more?: FileSubjects) =>
    JSON.stringify({ workspace: w, settings: s, subjects: more })

  const push = useCallback(async (reason: 'auto' | 'manual') => {
    const handle = handleRef.current
    if (!handle) return
    const { workspace: w, settings: s, subjects: more } = liveRef.current
    // (a write that was waiting while the same content was written already)
    if (reason === 'auto' && bodyOf(w, s, more) === syncedRef.current) return
    const payload: PromptFilePayload = {
      version: 1,
      updatedAt: Date.now(),
      workspace: w,
      settings: s,
      ...(more ? { subjects: more } : {}),
    }
    setStatus({ kind: 'saving', fileName: handle.name })
    try {
      await writePayload(handle, payload)
      syncedRef.current = bodyOf(w, s, more)
      localStampRef.current = payload.updatedAt
      writeLocalStamp(payload.updatedAt)
      setStatus({ kind: 'ready', fileName: handle.name, savedAt: payload.updatedAt })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setStatus(
        reason === 'auto' && /not allowed|permission/i.test(message)
          ? { kind: 'needs-permission', fileName: handle.name }
          : { kind: 'error', fileName: handle.name, message },
      )
    }
  }, [])

  // Whichever side changed last wins; ties keep the local copy.
  const connect = useCallback(
    async (handle: SyncFileHandle, opts: { force?: 'pull' | 'push' } = {}) => {
      handleRef.current = handle
      try {
        const filePayload = await readPayload(handle).catch((err) => {
          // An empty new file is fine — anything else is a real problem
          if (err instanceof SyntaxError) return null
          throw err
        })
        const pull =
          opts.force === 'pull' ||
          (opts.force !== 'push' && filePayload !== null && filePayload.updatedAt > localStampRef.current)

        if (pull && filePayload) {
          syncedRef.current = bodyOf(filePayload.workspace, filePayload.settings, filePayload.subjects)
          localStampRef.current = filePayload.updatedAt
          writeLocalStamp(filePayload.updatedAt)
          onAdopt(filePayload)
          await rememberHandle(SLOT, handle)
          setStatus({ kind: 'ready', fileName: handle.name, savedAt: filePayload.updatedAt })
          return
        }
        await rememberHandle(SLOT, handle)
        await push('manual')
      } catch (err) {
        setStatus({ kind: 'error', fileName: handle.name, message: err instanceof Error ? err.message : String(err) })
      }
    },
    [onAdopt, push],
  )

  // Reattach to the previously chosen file. Chrome usually needs one click to
  // re-grant access, so this only reconnects silently when already permitted.
  useEffect(() => {
    if (!supported) return
    let cancelled = false
    void (async () => {
      const handle = await recallHandle(SLOT)
      if (!handle || cancelled) return
      const permission = await checkPermission(handle, false)
      if (cancelled) return
      if (permission === 'granted') {
        void connect(handle)
      } else {
        handleRef.current = handle
        setStatus({ kind: 'needs-permission', fileName: handle.name })
      }
    })()
    return () => {
      cancelled = true
    }
    // Runs once: reconnecting is a startup concern, not a per-render one
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supported])

  // Local edits → stamp the change, then write it out (debounced).
  // Merely opening the app is not a change: stamping on mount would make an
  // untouched browser look newer than the file and overwrite it with nothing.
  useEffect(() => {
    const body = bodyOf(workspace, settings, subjects)
    if (baselineRef.current === null) {
      baselineRef.current = body
      return
    }
    if (takenIn !== takenInRef.current) {
      // What another tab stored is not an edit made here: that tab writes the
      // file. This one's copy of the rest (the first subject's modules, the
      // settings) may be older than what that tab has written
      takenInRef.current = takenIn
      baselineRef.current = body
      return
    }
    const connected = syncedRef.current !== null && handleRef.current !== null
    if (body === baselineRef.current) {
      // Nothing changed here — but a file that was just taken in may hold
      // less than the page does (it lacks a subject that only this browser
      // has, which is kept): then the page is written to it, once the file
      // is connected
      if (!connected || status.kind !== 'ready' || body === syncedRef.current) return
    } else {
      baselineRef.current = body
      // Content that just arrived from the file isn't a local edit
      if (body === syncedRef.current) return
      localStampRef.current = Date.now()
      writeLocalStamp(localStampRef.current)
      if (!connected || status.kind === 'needs-permission') return
    }
    clearTimeout(writeTimer.current)
    writeTimer.current = window.setTimeout(() => void push('auto'), WRITE_DEBOUNCE_MS)
  }, [workspace, settings, subjects, takenIn, push, status.kind])
  useEffect(() => () => clearTimeout(writeTimer.current), [])

  // A picker that refuses to open must say why — silently doing nothing looks
  // like a dead button. Cancelling still resolves to null and stays quiet.
  const runPicker = useCallback(
    async (pick: () => Promise<SyncFileHandle | null>, force: 'push' | 'pull') => {
      try {
        const handle = await pick()
        if (handle) await connect(handle, { force })
      } catch (err) {
        setStatus({ kind: 'error', fileName: null, message: describePickerError(err) })
      }
    },
    [connect],
  )

  const connectNew = useCallback(() => runPicker(pickNewSyncFile, 'push'), [runPicker])

  // Picking an existing file means "use what's in it" — never the reverse
  const connectExisting = useCallback(() => runPicker(pickExistingSyncFile, 'pull'), [runPicker])

  const grantPermission = useCallback(async () => {
    const handle = handleRef.current
    if (!handle) return
    try {
      const permission = await checkPermission(handle, true)
      if (permission === 'granted') await connect(handle)
      else setStatus({ kind: 'error', fileName: handle.name, message: 'Access to the file was denied' })
    } catch (err) {
      setStatus({ kind: 'error', fileName: handle.name, message: describePickerError(err) })
    }
  }, [connect])

  const disconnect = useCallback(async () => {
    clearTimeout(writeTimer.current)
    handleRef.current = null
    syncedRef.current = null
    await rememberHandle(SLOT, null)
    setStatus({ kind: 'off' })
  }, [])

  const pullNow = useCallback(async () => {
    const handle = handleRef.current
    if (handle) await connect(handle, { force: 'pull' })
  }, [connect])

  return { status, connectNew, connectExisting, grantPermission, disconnect, pullNow, pushNow: () => void push('manual') }
}

function describePickerError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  if (err instanceof DOMException && err.name === 'SecurityError') {
    return `This browser blocked the file picker here (${message}). Opening the page over http:// instead of a local file usually fixes it.`
  }
  if (/gesture|activation/i.test(message)) {
    return 'The browser wanted a fresh click to open the file picker — press the button again.'
  }
  return message
}

function readLocalStamp(): number {
  try {
    return Number(localStorage.getItem(LOCAL_STAMP_KEY)) || 0
  } catch {
    return 0
  }
}

function writeLocalStamp(value: number): void {
  try {
    localStorage.setItem(LOCAL_STAMP_KEY, String(value))
  } catch {
    // ignore
  }
}
