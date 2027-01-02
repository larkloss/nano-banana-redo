import { useCallback, useState } from 'react'
import type { GeneratedImage, ReferenceImage, Settings } from '../types'
import { useRetryRun } from './useRetryRun'

// The generator's main run: retries until the target count is collected and
// keeps every result in the session gallery (newest first).
export function useGenerationEngine() {
  const { runState, start: startRun, stop, reset, isRunning } = useRetryRun()
  const [images, setImages] = useState<GeneratedImage[]>([])

  const addImage = useCallback((image: GeneratedImage) => {
    setImages((prev) => [image, ...prev])
  }, [])

  const start = useCallback(
    // `vertex`: through Vertex AI, with one entry in `keys` per request at a time
    // `subject`: whose pictures these are (it goes into their file names)
    async (keys: string[], settings: Settings, references: ReferenceImage[], vertex = false, subject?: string) => {
      await startRun(keys, settings, references, (image) => addImage(subject ? { ...image, subject } : image), {
        vertex,
      })
    },
    [startRun, addImage],
  )

  const removeImage = useCallback((id: string) => {
    setImages((prev) => prev.filter((img) => img.id !== id))
  }, [])

  // (the pictures themselves are freed by the caller, which knows what the
  // edit studio still shows: see App's clearGallery)
  const clearImages = useCallback(() => {
    setImages([])
    reset()
  }, [reset])

  return { runState, images, start, stop, addImage, removeImage, clearImages, isRunning }
}
