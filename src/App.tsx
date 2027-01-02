import { useCallback, useEffect, useRef, useState } from 'react'
import { useSettings } from './hooks/useSettings'
import { usePromptFileSync } from './hooks/usePromptFileSync'
import type { PromptFilePayload } from './lib/promptFile'
import { useSubjects } from './hooks/useSubjects'
import { useGenerationEngine } from './hooks/useGenerationEngine'
import { usePersistedReferences } from './hooks/usePersistedReferences'
import { RunSettingsPanel } from './components/settings/RunSettingsPanel'
import { PromptPanel } from './components/prompt/PromptPanel'
import { SubjectTabs } from './components/prompt/SubjectTabs'
import { RunBar } from './components/run/RunBar'
import { Gallery } from './components/gallery/Gallery'
import { EditStudio } from './components/studio/EditStudio'
import { useEditStudio } from './hooks/useEditStudio'
import { heldByImage, letGo } from './lib/release'
import { onPicturesLost, tidyPictureStore } from './lib/blobStore'
import { applyTheme, loadTheme, type Theme } from './lib/theme'
import { isMockMode } from './lib/mockGemini'
import { getModel } from './lib/models'
import { MAX_XAI_SOURCES } from './lib/xai'
import { MAX_OPENAI_SOURCES } from './lib/openai'
import { uploadToImage } from './lib/imageUtils'
import { goesThroughVertex, routeFor, useGoogleAccess } from './lib/googleAccess'
import { VertexSignInBanner } from './components/settings/VertexSignInBanner'

// More than this in one go is almost certainly a wrong folder
const MAX_UPLOADS = 12

function App() {
  const { settings, update, replaceSettings, provider, apiKeys, setApiKey } = useSettings()
  // Who the pictures are of: the prompt (modules and plain prompt) and the
  // reference photos are those of the subject chosen at the top
  const subjects = useSubjects()
  const { workspaceApi, adopt: adoptSubjects } = subjects
  const adoptFromFile = useCallback(
    (payload: PromptFilePayload) => {
      adoptSubjects(payload.workspace, payload.subjects)
      replaceSettings(payload.settings)
    },
    // replaceSettings is stable for the component's lifetime
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [adoptSubjects],
  )
  // (the file holds the first subject's modules where it always held the
  // modules, and the other subjects beside them)
  const sync = usePromptFileSync({
    workspace: subjects.mainWorkspace,
    settings,
    subjects: subjects.fileSubjects,
    takenIn: subjects.takenIn,
    onAdopt: adoptFromFile,
  })
  const { runState, images, start, stop, addImage, clearImages, isRunning } = useGenerationEngine()
  const [references, setReferences] = usePersistedReferences(subjects.refSlot)
  const studio = useEditStudio({ settings, references, onResult: addImage })
  // The user's own pictures: into the gallery like any other, and the first
  // one straight into the edit studio
  const { open: openStudio } = studio
  // Whether the studio is showing something right now (a batch of big photos
  // takes a few seconds to open — time enough to have started editing)
  const studioOpen = useRef(false)
  useEffect(() => {
    studioOpen.current = studio.openSession !== null
  }, [studio.openSession])
  // (a picture of the user's own counts as one of the subject the page is on)
  const subjectName = useRef(subjects.active.name)
  useEffect(() => {
    subjectName.current = subjects.active.name
  }, [subjects.active.name])
  const uploadPictures = useCallback(
    async (files: File[]) => {
      const notes: string[] = []
      if (files.length > MAX_UPLOADS) notes.push(`Only the first ${MAX_UPLOADS} pictures were added.`)
      let opened = false
      for (const file of files.slice(0, MAX_UPLOADS)) {
        try {
          const { image: uploaded, note } = await uploadToImage(file)
          const image = { ...uploaded, subject: subjectName.current }
          addImage(image)
          // straight into the studio — unless the user is already in it
          if (!opened && !studioOpen.current) openStudio(image)
          opened = true
          if (note) notes.push(note)
        } catch {
          notes.push(
            `${file.name || 'That file'} couldn’t be opened — this browser can’t read it as a picture. ` +
              'Try saving it as a JPG or PNG first.',
          )
        }
      }
      return notes
    },
    [addImage, openStudio],
  )
  const [theme, setTheme] = useState<Theme>(loadTheme)
  const toggleTheme = () => {
    const next = theme === 'light' ? 'dark' : 'light'
    applyTheme(next)
    setTheme(next)
  }

  // Video models are driven by one whole description, so the modular builder
  // is bypassed entirely for them
  const isVideoModel = getModel(settings.modelId).output === 'video'
  // The plain prompt: the first subject's is the one in the settings (where
  // it always was), every other subject has its own
  const plainPrompt = subjects.isMain ? settings.prompt : subjects.prompt
  const setPlainPrompt = (prompt: string) => (subjects.isMain ? update({ prompt }) : subjects.setPrompt(prompt))
  const effectivePrompt =
    !isVideoModel && workspaceApi.workspace.mode === 'modular' ? workspaceApi.assembled : plainPrompt

  // With references, Grok goes through the image-edit endpoint instead of
  // text-to-image, which changes what the other controls do
  const referenceNote = isVideoModel
    ? references.length === 0
      ? null
      : 'Omni decides how to use these from your wording. Tag them to be explicit: "<FIRST_FRAME> …" for a starting ' +
        'frame, "<FIRST_FRAME> <LAST_FRAME> …" to interpolate between two, or "<IMAGE_REF_0>" / "<IMAGE_REF_1>" to ' +
        'reference a subject or style (numbering follows the order shown).'
    : provider === 'openai'
      ? references.length === 0
        ? null
        : `GPT Image edits from these ${references.length} image(s) at full fidelity (the model fixes this itself). ` +
          'Say in the prompt what to keep from them — face, outfit, pose.'
      : provider !== 'xai' || references.length === 0
        ? null
        : references.length > MAX_XAI_SOURCES
          ? `xAI accepts at most ${MAX_XAI_SOURCES} source images — only the first ${MAX_XAI_SOURCES} are sent.`
          : references.length > 1
            ? `Grok edits from these ${references.length} images, in the order shown. The first one sets the output ` +
              'aspect ratio unless you pick a specific ratio above.'
            : 'Grok will edit from this image. On "Auto" the output keeps the source ratio — pick a specific ratio to override it.'

  const maxReferences =
    provider === 'xai'
      ? MAX_XAI_SOURCES
      : provider === 'openai'
        ? MAX_OPENAI_SOURCES
        : getModel(settings.modelId).maxReferences
  const mock = isMockMode()
  // How this model's requests travel: one lane per API key, or (Google's
  // image models, when chosen in the settings panel) through Vertex AI
  const googleAccess = useGoogleAccess()
  const route = routeFor(settings.modelId, googleAccess, apiKeys.filter(Boolean), mock)
  const activeKeys = route.via === 'none' ? [] : route.keys
  const viaVertex = route.via === 'vertex'
  const runDisabledHint =
    route.via === 'none'
      ? (route.problem ??
        (provider === 'xai'
          ? 'Set your xAI API key in the settings panel first.'
          : provider === 'openai'
            ? 'Set your OpenAI API key in the settings panel first.'
            : 'Set your Google AI Studio API key in the settings panel first.'))
      : !effectivePrompt.trim()
        ? !isVideoModel && workspaceApi.workspace.mode === 'modular'
          ? 'The assembled prompt is empty — fill in or import prompt modules first.'
          : 'Enter a prompt first.'
        : null
  const canRun = runDisabledHint === null

  // A file dropped beside a drop target must not make the browser open it
  // in place of the app (and everything in this session)
  useEffect(() => {
    const swallow = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault()
    }
    window.addEventListener('dragover', swallow)
    window.addEventListener('drop', swallow)
    return () => {
      window.removeEventListener('dragover', swallow)
      window.removeEventListener('drop', swallow)
    }
  }, [])

  // Warn before closing the tab mid-run (a generation or an edit)
  useEffect(tidyPictureStore, [])
  // The browser took the stored pictures away under the open page (its site
  // data was cleared): say so, rather than leave broken pictures unexplained
  const [picturesLost, setPicturesLost] = useState(false)
  useEffect(() => {
    onPicturesLost(() => setPicturesLost(true))
    return () => onPicturesLost(null)
  }, [])

  // Clearing the gallery also frees the pictures: the bytes, the addresses
  // they were shown from, and the edit chains nothing leads back to any more
  const clearGallery = () => {
    const { dropped, kept } = studio.forgetIdle()
    letGo([...dropped, ...images.map(heldByImage)], kept)
    clearImages()
  }

  const anyRunning = isRunning || studio.isRunning
  useEffect(() => {
    if (!anyRunning) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [anyRunning])

  const model = getModel(settings.modelId)
  const noun = isVideoModel ? 'video' : 'image'
  const runLabel = `Generate ${settings.targetCount} ${settings.targetCount === 1 ? noun : `${noun}s`}`

  return (
    <div className="flex h-full">
      <main className="flex min-w-0 flex-1 flex-col gap-5 overflow-y-auto px-6 py-5">
        <header className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-2xl bg-amber-500/20 text-xl" aria-hidden>
            🍌
          </span>
          <div className="min-w-0">
            <h1 className="text-base font-semibold text-zinc-100">Nano Banana Studio</h1>
            <p className="truncate text-xs text-zinc-500">
              {subjects.active.name} fan-art · retries refusals for you · now drawing with{' '}
              <span className="text-zinc-300">{model.label}</span>
            </p>
          </div>
          {mock && (
            <span className="rounded-full bg-amber-500/15 px-2.5 py-0.5 text-[10px] font-medium text-amber-400">
              MOCK MODE
            </span>
          )}
          <button
            type="button"
            onClick={toggleTheme}
            className="ml-auto rounded-full border border-zinc-700 px-3 py-1.5 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
            title="Switch between the light and dark look"
          >
            {theme === 'light' ? '🌙 Dark' : '☀️ Light'}
          </button>
        </header>
        <SubjectTabs
          subjects={subjects.subjects}
          activeId={subjects.active.id}
          onSelect={subjects.select}
          onCreate={(name, copy) => subjects.create(name, copy, settings.prompt)}
          onRename={subjects.rename}
          onRemove={subjects.remove}
          // (not in the middle of a run, nor under the edit studio — which
          // sends the reference photos of the subject the page is on)
          disabled={isRunning || studio.isRunning || studio.openSession !== null}
        />
        <PromptPanel
          // (a subject's boxes are its own: nothing typed for one is shown for another)
          key={subjects.active.id}
          subjectName={subjects.active.name}
          prompt={plainPrompt}
          onPromptChange={setPlainPrompt}
          workspaceApi={workspaceApi}
          references={references}
          onReferencesChange={setReferences}
          referenceNote={referenceNote}
          maxReferences={maxReferences}
          singleBox={isVideoModel}
          disabled={isRunning}
        />
        <RunBar
          runState={runState}
          isRunning={isRunning}
          canRun={canRun}
          runDisabledHint={runDisabledHint}
          noun={noun}
          runLabel={runLabel}
          // (only as many reference photos as the model takes — the ones numbered in the strip)
          onRun={() =>
            void start(
              activeKeys,
              { ...settings, prompt: effectivePrompt },
              references.slice(0, maxReferences),
              viaVertex,
              subjects.active.name,
            )
          }
          onStop={stop}
        />
        <Gallery
          images={images}
          onClear={clearGallery}
          onEdit={studio.open}
          onUpload={uploadPictures}
          pasteEnabled={!studio.openSession}
          isRunning={isRunning}
        />
      </main>
      {studio.openSession && (
        <EditStudio
          // A fresh composer per chain
          key={studio.openSession.id}
          session={studio.openSession}
          settings={settings}
          referenceCount={references.length}
          referenceOwner={subjects.active.name}
          runState={studio.runState}
          isRunning={studio.isRunning}
          runningTurn={studio.runningTurn}
          onSelectVersion={(versionId) => studio.selectVersion(studio.openSession!.id, versionId)}
          onSubmit={(request) => studio.submit(studio.openSession!.id, request)}
          onRetry={(turnId) => studio.retry(studio.openSession!.id, turnId)}
          onUseWhole={(versionId) => void studio.takeWholePicture(studio.openSession!.id, versionId)}
          onRecut={(versionId, touches) => studio.recut(studio.openSession!.id, versionId, touches)}
          isRecutting={studio.isRecutting}
          onStop={studio.stop}
          onClose={studio.close}
        />
      )}
      {/* A Vertex AI run that is held up until someone signs in with Google (above the studio too) */}
      <VertexSignInBanner />
      {picturesLost && (
        <div
          role="alert"
          className="soft-shadow fixed left-1/2 top-4 z-[60] flex max-w-[min(92vw,640px)] -translate-x-1/2 items-start gap-3 rounded-2xl border border-red-500/50 bg-zinc-900 px-4 py-3 text-xs text-zinc-200"
        >
          <span>
            <strong className="text-red-400">This site’s stored data was cleared in the browser.</strong> Pictures made
            before that can no longer be opened or downloaded from this page — clear the gallery and make them again.
            Pictures made from now on are safe until the tab is closed.
          </span>
          <button
            type="button"
            onClick={() => setPicturesLost(false)}
            className="shrink-0 rounded-full border border-zinc-700 px-2.5 py-1 text-zinc-400 hover:bg-zinc-800"
          >
            OK
          </button>
        </div>
      )}
      {!studio.openSession && studio.isRunning && studio.runningTurn && (
        <button
          type="button"
          onClick={studio.reopenRunning}
          className="soft-shadow fixed bottom-5 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs text-zinc-200 hover:border-blue-500"
        >
          <span className="h-2 w-2 animate-pulse rounded-full bg-blue-400" />
          Edit in progress{studio.runState ? ` · try ${studio.runState.attempts + 1}` : ''} — open studio
        </button>
      )}
      <RunSettingsPanel
        settings={settings}
        onUpdate={update}
        apiKeys={apiKeys}
        onApiKeyChange={setApiKey}
        googleAccess={googleAccess}
        viaVertex={goesThroughVertex(settings.modelId, googleAccess)}
        sync={sync}
        disabled={isRunning}
        accessLocked={anyRunning}
      />
    </div>
  )
}

export default App
