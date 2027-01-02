import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReferenceImage } from '../types'
import { loadStoredReferences, saveStoredReferences } from '../lib/refStore'
import { base64ToBlob } from '../lib/imageUtils'

interface Held {
  slot: string
  // One per visit to a slot: what a visit started (a photo still being
  // read, say) is not applied to a later one
  visit: object
  refs: ReferenceImage[]
  // No writes until the slot's stored photos have been read — otherwise the
  // empty list it starts with would wipe what is stored
  loaded: boolean
  // The list that is what the slot holds, as it was read: not written again
  // (merely opening the page, or a subject, writes nothing — and so tells the
  // cloud nothing either)
  asStored: ReferenceImage[] | null
}

// Drop-in replacement for useState<ReferenceImage[]> that restores references
// from IndexedDB and persists every change, so a page reload doesn't lose the
// reference photos. The slot may change (each subject has its own): the
// photos of the slot that is left are written before those of the new one
// are read, and nothing of the one is ever written under the other.
export function usePersistedReferences(slot: string): [ReferenceImage[], (refs: ReferenceImage[]) => void] {
  const [held, setHeld] = useState<Held>(() => ({ slot, visit: {}, refs: [], loaded: false, asStored: null }))
  // (another slot: start over, in the same render)
  if (held.slot !== slot) setHeld({ slot, visit: {}, refs: [], loaded: false, asStored: null })
  const references = held.slot === slot ? held.refs : NONE

  // A change that is waiting to be written, with the slot it belongs to
  const pending = useRef<{ slot: string; refs: ReferenceImage[] } | null>(null)
  const saveTimer = useRef<number | undefined>(undefined)
  const flush = () => {
    clearTimeout(saveTimer.current)
    const waiting = pending.current
    pending.current = null
    if (!waiting) return
    void saveStoredReferences(
      waiting.slot,
      waiting.refs.map(({ id, name, mimeType, base64 }) => ({
        id,
        name,
        mimeType,
        base64,
      })),
    )
  }

  useEffect(() => {
    let cancelled = false
    void loadStoredReferences(slot).then((stored) => {
      if (cancelled) return
      setHeld((prev) => {
        if (prev.slot !== slot) return prev
        // (nothing stored: what is held stays — and if that is nothing too, there is nothing to write)
        if (stored.length === 0) return { ...prev, loaded: true, asStored: prev.refs.length === 0 ? prev.refs : null }
        const restored = stored.map((s) => ({
          id: typeof s.id === 'string' ? s.id : crypto.randomUUID(),
          name: typeof s.name === 'string' ? s.name : 'reference',
          mimeType: s.mimeType,
          base64: s.base64,
          objectUrl: URL.createObjectURL(base64ToBlob(s.base64, s.mimeType)),
        }))
        // Photos added before the read answered come after the stored ones (and that is written)
        if (prev.refs.length > 0) return { ...prev, loaded: true, refs: [...restored, ...prev.refs], asStored: null }
        return { ...prev, loaded: true, refs: restored, asStored: restored }
      })
    })
    return () => {
      cancelled = true
      // (leaving the slot: what was waiting is written now, under its own slot)
      flush()
    }
  }, [slot])

  // Written a moment after the last change (not what was only just read)
  const lastWritten = useRef<ReferenceImage[] | null>(null)
  useEffect(() => {
    if (!held.loaded || held.slot !== slot || held.refs === held.asStored || lastWritten.current === held.refs) return
    lastWritten.current = held.refs
    pending.current = { slot: held.slot, refs: held.refs }
    clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(flush, 400)
  }, [held, slot])

  // The addresses the photos of a slot were shown from are let go when the
  // page moves on to another slot
  const shown = useRef<{ slot: string; urls: string[] }>({ slot, urls: [] })
  useEffect(() => {
    if (shown.current.slot !== held.slot) {
      const old = shown.current.urls
      // (after the new slot's first paint: nothing shows them any more)
      window.setTimeout(() => old.forEach((url) => URL.revokeObjectURL(url)), 0)
    }
    shown.current = {
      slot: held.slot,
      urls: held.refs.map((r) => r.objectUrl),
    }
  }, [held])

  const { visit } = held
  const setReferences = useCallback(
    (refs: ReferenceImage[]) => setHeld((prev) => (prev.visit === visit ? { ...prev, refs } : prev)),
    [visit],
  )
  return [references, setReferences]
}

const NONE: ReferenceImage[] = []
