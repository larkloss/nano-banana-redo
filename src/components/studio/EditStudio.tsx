import { useEffect, useMemo, useRef, useState } from 'react'
import { AnswerWait } from '../run/RunBar'
import type { RunState, Settings } from '../../types'
import { studioReferenceSlots } from '../../hooks/useEditStudio'
import type { EditRequest, EditSession, EditTurn, EditVersion } from '../../hooks/useEditStudio'
import { MODELS, PROVIDER_LABELS, PROVIDER_ORDER, THINKING_LABELS, getModel } from '../../lib/models'
import { downloadImage, saveFormat, sourceLabel } from '../../lib/imageUtils'
import { friendlyReason, isPeopleFilter } from '../../lib/friendly'
import { MAX_MARKS, markColor, summarizeEdit, type EditMark } from '../../lib/annotate'
import { mentionedNumbers } from '../../lib/mentions'
import type { Touch } from '../../lib/localEdit'
import { DEFAULT_LOCATOR_MODEL } from '../../lib/locate'
import { loadApiKeys, loadStudioPrefs, saveStudioPrefs } from '../../lib/storage'
import { isMockMode } from '../../lib/mockGemini'
import {
  BRUSH_SIZES,
  DEFAULT_BRUSH,
  paintProblem,
  paintedBounds,
  planPaintEdit,
  sentShare,
  type PaintStroke,
} from '../../lib/paint'
import { paintsInModelShapes } from '../../lib/paintEditClient'
import { goesThroughVertex, routeFor, useGoogleAccess, type GoogleAccess } from '../../lib/googleAccess'
import { useFiltersMemory } from '../../lib/vertex'
import { contentFiltersNow } from '../../lib/vertexFilterWords'
import { MarkedImage, type FoundBox } from './MarkedImage'
import { PreviewImage } from '../common/PreviewImage'
import { LocatorModelPicker } from './LocatorModelPicker'
import { MarkList } from './MarkList'

interface Props {
  session: EditSession
  settings: Settings
  // Changes one of the main settings from in here (the thinking level, which
  // edits share with the generator)
  referenceCount: number
  // Whose reference photos those are: the subject the main page is on
  referenceOwner: string
  // null while the edit is still being prepared (nothing sent yet)
  runState: RunState | null
  isRunning: boolean
  runningTurn: { sessionId: string; turnId: string } | null
  onSelectVersion: (versionId: string) => void
  onSubmit: (request: EditRequest) => void
  onRetry: (turnId: string) => void
  // Replace an "only around the arrows" result with the model's whole picture
  onUseWhole: (versionId: string) => void
  // Cut the same answer out again with spots the user picked (no request);
  // resolves to what went wrong, if anything
  onRecut: (versionId: string, touches: Touch[]) => Promise<string | null>
  isRecutting: boolean
  onStop: () => void
  onClose: () => void
}

const IMAGE_MODELS = MODELS.filter((m) => m.output === 'image')
// The model an edit starts on: Nano Banana 3 — the one that can keep an edit
// to a painted area, asked at the thinking level of the settings (High unless
// another was chosen) — whatever the main page draws with. Only where it
// cannot be asked from this browser (no Google key, and Vertex AI not set
// up) does the studio start on the main page's model instead.
const STUDIO_MODEL = 'gemini-nano-banana-3'
function startingModel(session: EditSession, mainModelId: string, access: GoogleAccess): string {
  // (a chain that was edited before goes on with the model of its last edit)
  const last = session.turns[session.turns.length - 1]?.modelId
  if (last && IMAGE_MODELS.some((m) => m.id === last)) return last
  const keys = loadApiKeys('gemini').filter(Boolean)
  if (routeFor(STUDIO_MODEL, access, keys, isMockMode()).via !== 'none') return STUDIO_MODEL
  return getModel(mainModelId).output === 'image' ? mainModelId : IMAGE_MODELS[0].id
}
// Touch-up spot sizes, as a share of the picture's shorter side
const TOUCH_SIZES = [
  { label: 'S', r: 0.035 },
  { label: 'M', r: 0.07 },
  { label: 'L', r: 0.12 },
]
const NO_MARKS: EditMark[] = []
// The "People" setting, as said in a line
const PEOPLE_WORDS: Record<Settings['vertexPeople'], string> = {
  all: 'adults and children',
  adult: 'adults only',
  model: 'the model decides',
}
const SUGGESTIONS = [
  'Change the background to a sunny park',
  'Make the lighting warmer and softer',
  'Change her outfit color to navy blue',
  'Fix the hands so they look natural',
  'Make it a close-up portrait',
]

export function EditStudio({
  session,
  settings,
  referenceCount,
  referenceOwner,
  runState,
  isRunning,
  runningTurn,
  onSelectVersion,
  onSubmit,
  onRetry,
  onUseWhole,
  onRecut,
  isRecutting,
  onStop,
  onClose,
}: Props) {
  const [prompt, setPrompt] = useState('')
  const [candidates, setCandidates] = useState(1)
  const [withReferences, setWithReferences] = useState(false)
  const googleAccess = useGoogleAccess()
  const [modelId, setModelId] = useState(() => startingModel(session, settings.modelId, googleAccess))
  const studioModel = getModel(modelId)
  // Edits with this model go through Vertex AI (chosen in the settings
  // panel): the people settings made there apply here as well
  const viaVertex = goesThroughVertex(modelId, googleAccess)
  // How the content filters go out for this model (it follows what the tab
  // remembers of what Google took)
  useFiltersMemory()
  const filtersNow = contentFiltersNow(settings.vertexFilters, modelId)
  // Held-down views of the stage: the version it came from, the model's own
  // whole picture, or the area that was replaced
  const [peek, setPeek] = useState<null | 'before' | 'whole' | 'area'>(null)
  // Edits with arrows keep everything away from them pixel-identical
  const [localOnly, setLocalOnly] = useState(true)
  // Arrows pointed at the picture, each with its own instruction. Positions
  // are relative, so they survive switching between versions of the picture.
  const [marks, setMarks] = useState<EditMark[]>([])
  const [activeMark, setActiveMark] = useState<string | null>(null)
  // The other way of saying where: painting the area that may change. Only
  // Nano Banana 3 can keep an edit to a painted area, so with another model
  // the stage is back on arrows (what was painted is kept for when the model
  // is switched back). Strokes are in picture fractions, like the arrows.
  const [tool, setTool] = useState<'arrows' | 'paint'>('arrows')
  const [strokes, setStrokes] = useState<PaintStroke[]>([])
  const [brushSize, setBrushSize] = useState(DEFAULT_BRUSH)
  const [erasing, setErasing] = useState(false)
  const canPaint = Boolean(studioModel.supportsMaskEdit)
  const painting = tool === 'paint' && canPaint
  const discardPaint = () => {
    setStrokes([])
    setErasing(false)
    setTool('arrows')
  }
  // "Find the object": ask a Gemini model where the things the arrows point
  // at are, so that all of each is taken (a standing choice, off to begin with)
  const [prefs, setPrefs] = useState(loadStudioPrefs)
  const updatePrefs = (patch: Partial<typeof prefs>) => {
    const next = { ...prefs, ...patch }
    setPrefs(next)
    saveStudioPrefs(next)
  }
  const hasGoogleKey = loadApiKeys('gemini').some(Boolean) || isMockMode()
  // Touching up the version on screen: spots picked since "Touch up" was pressed
  // (it belongs to that version: showing another one ends it)
  const [touchUp, setTouching] = useState<{
    versionId: string
    take: boolean
    size: number
    picked: Touch[]
  } | null>(null)
  const [touchNote, setTouchNote] = useState<string | null>(null)
  const threadEnd = useRef<HTMLDivElement>(null)
  const pressedBackdrop = useRef(false)

  const selected = session.versions.find((v) => v.id === session.selectedVersionId) ?? session.versions[0]
  const selectedTurn = session.turns.find((t) => t.id === selected.turnId)
  const previous = selectedTurn ? session.versions.find((v) => v.id === selectedTurn.sourceVersionId) : null
  const shown = peek === 'before' && previous ? previous : selected
  const shownUrl = peek === 'whole' && selected.local ? selected.local.whole.objectUrl : shown.image.objectUrl
  // What is on the stage right now. A different picture (another version, a
  // held "before") is decoded off to the side first and put on the stage when
  // it is ready — put there undecoded, a 4K picture holds the whole page still
  // for up to a second. Until then the picture before it stays, and so does
  // everything that names or annotates it: the label, the tint, the boxes.
  const stage = useOnStage(shownUrl, peek, selected.id)
  const staged = session.versions.find((v) => v.id === stage.versionId) ?? selected
  const stagedTurn = session.turns.find((t) => t.id === staged.turnId)
  const stagedBefore = stagedTurn ? session.versions.find((v) => v.id === stagedTurn.sourceVersionId) : null
  // (the picture on the stage is the selected version's own or one held from
  // it: what belongs to the selected version can be drawn on it)
  const caughtUp = staged.id === selected.id
  const plain = stage.peek === null
  const hold = (view: 'before' | 'whole' | 'area') => ({
    onPointerDown: () => setPeek(view),
    onPointerUp: () => setPeek(null),
    onPointerLeave: () => setPeek(null),
  })
  // "@2" in an instruction points at reference photo 2 — which only travels
  // with the edit when "+ reference photos" is ticked
  // (while painting, the arrows are put aside: neither shown nor sent)
  const arrows = painting ? NO_MARKS : marks
  const mentioned = mentionedNumbers([prompt, ...arrows.map((m) => m.text)].join('\n'))
  // (reference photos don't travel with painted edits)
  const sendingReferences = withReferences && referenceCount > 0 && !painting
  // (not all of them fit beside the picture and the arrow guide on every model)
  const referencesSent = Math.min(referenceCount, studioReferenceSlots(modelId, arrows.length > 0))
  const unsentMentions = mentioned.filter((n) => !sendingReferences || n > referencesSent)
  // One answer's whole picture is added once, whichever cut of it is on screen
  const wholeAlreadyTaken = session.versions.some((v) => {
    if (!v.derived || v.recut || !v.derivedFrom) return false
    if (v.derivedFrom === selected.id) return true
    const from = session.versions.find((o) => o.id === v.derivedFrom)
    return Boolean(from?.local && selected.local && from.local.whole.blob === selected.local.whole.blob)
  })
  // Touching up belongs to the version it was started on: showing another
  // one ends it (it doesn't come back, spots and all, later)
  const [shownId, setShownId] = useState(selected.id)
  if (shownId !== selected.id) {
    setShownId(selected.id)
    setTouching(null)
    setTouchNote(null)
  }
  const touching = touchUp && touchUp.versionId === selected.id && selected.local ? touchUp : null
  // What "find the object" saw for the edit that made this version
  const found = selectedTurn?.found
  // (only the areas this version's cut actually went by)
  const used = selected.local?.info.extentsUsed
  const foundBoxes: FoundBox[] = found
    ? [
        ...found.boxes.flatMap((area, i): FoundBox[] =>
          area && used?.[i] ? [{ area, kind: 'object', label: found.labels[i] ?? `arrow ${i + 1}` }] : [],
        ),
        ...found.faces.map((area): FoundBox => ({ area, kind: 'face' })),
      ]
    : []
  const touchable = Boolean(selected.local) && !isRunning
  const applyTouches = async () => {
    if (!touching || touching.picked.length === 0) return
    const problem = await onRecut(selected.id, touching.picked)
    setTouchNote(problem)
    if (!problem) setTouching(null)
  }
  const busyHere = isRunning && runningTurn?.sessionId === session.id
  const busyElsewhere = isRunning && !busyHere && !isRecutting
  const marksReady = arrows.every((m) => m.text.trim().length > 0)
  // What is painted (the box around it), and how it would be sent: from the
  // two functions the edit itself goes by, so what is said before Apply is
  // what will happen. Worked out when a stroke is finished — a stroke still
  // being drawn is not among `strokes` yet.
  const pictureWidth = selected.image.width
  const pictureHeight = selected.image.height
  const paintBox = useMemo(
    () => paintedBounds(strokes, pictureWidth, pictureHeight),
    [strokes, pictureWidth, pictureHeight],
  )
  const painted = paintBox !== null
  const shapesOnly = paintsInModelShapes()
  const paintPlan = useMemo(
    () => (paintBox ? planPaintEdit(pictureWidth, pictureHeight, paintBox, shapesOnly) : null),
    [paintBox, pictureWidth, pictureHeight, shapesOnly],
  )
  const paintBlocked = painting
    ? (paintProblem(pictureWidth, pictureHeight) ?? (paintPlan && 'problem' in paintPlan ? paintPlan.problem : null))
    : null
  // The share of its own size the painted part would be sent at (under 1:
  // it comes back softer — said by Apply before anything is spent)
  const paintShare = painting && paintPlan && !('problem' in paintPlan) ? sentShare(paintPlan) : 1
  // Something is painted, and the paint tool is not what is in use — the
  // model was switched to one that can't keep to a painted area, or the tool
  // to arrows. Nothing is sent until the user says which they want: sent
  // now, the instruction would go out as an edit of the whole picture.
  const paintAside = painted && !painting
  // A painted edit needs something painted and its one instruction (and its
  // paint on screen: not while touching up, which hides it)
  const canSend = painting
    ? !isRunning && !touching && painted && !paintBlocked && prompt.trim().length > 0
    : !isRunning && !paintAside && marksReady && (prompt.trim().length > 0 || marks.length > 0)

  useEffect(() => {
    threadEnd.current?.scrollIntoView({ block: 'end', behavior: 'smooth' })
  }, [session.turns.length, session.versions.length])

  const send = () => {
    if (!canSend) return
    if (painting) {
      onSubmit({
        prompt,
        marks: [],
        paint: strokes,
        candidates,
        withReferences: false,
        modelId,
        thinkingLevel: prefs.thinking,
        localOnly: false,
        findObject: false,
        locatorModel: prefs.locatorModel || DEFAULT_LOCATOR_MODEL,
      })
      // (the paint would only hide the result; the turn can hand it back)
      setTouching(null)
      setPrompt('')
      setStrokes([])
      setErasing(false)
      return
    }
    onSubmit({
      prompt,
      marks,
      candidates,
      withReferences: withReferences && referenceCount > 0,
      modelId,
      thinkingLevel: prefs.thinking,
      localOnly: localOnly && marks.length > 0,
      findObject: prefs.findObject && hasGoogleKey,
      locatorModel: prefs.locatorModel || DEFAULT_LOCATOR_MODEL,
    })
    setTouching(null)
    setPrompt('')
    setMarks([])
    setActiveMark(null)
  }

  // Keys on the page itself. (Set up again after every render, so it always
  // goes by what is on screen now.)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return
      const t = e.target
      if (e.key === 'Enter') {
        // The brush takes the keyboard out of the text box (so that Space
        // moves the picture): with the paint tool on, Enter still sends from
        // the page itself — not from a field or a button, which have their own
        if (!painting || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return
        if (t instanceof Element && t.closest('input, textarea, select, button, a, [contenteditable="true"]')) return
        if (!canSend) return
        e.preventDefault()
        send()
        return
      }
      if (e.key !== 'Escape') return
      // Esc while typing (an arrow's instruction, the prompt) must not close
      // the studio and throw away what's been marked and written
      if (t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement) return
      // … and in touch-up mode it leaves that mode, not the studio
      if (touchUp) {
        if (!isRecutting) setTouching(null)
        return
      }
      // … nor while something is painted and not sent: every brush stroke
      // leaves the keyboard on the page, where Esc would otherwise throw the
      // painted area and the typed instruction away (✕ still closes). A
      // stroke in progress takes its Esc itself, and is cancelled by it.
      if (painted) return
      onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const addMark = (x: number, y: number) => {
    if (marks.length >= MAX_MARKS) return
    const mark: EditMark = { id: crypto.randomUUID(), x, y, text: '' }
    setMarks((prev) => [...prev, mark])
    setActiveMark(mark.id)
  }
  const updateMark = (id: string, patch: Partial<EditMark>) =>
    setMarks((prev) => prev.map((m) => (m.id === id ? { ...m, ...patch } : m)))
  const removeMark = (id: string) => {
    setMarks((prev) => prev.filter((m) => m.id !== id))
    setActiveMark((current) => (current === id ? null : current))
  }

  return (
    <div
      // (no blur of the page behind: it made every frame of typing and
      // scrolling in here pay for redrawing the whole window)
      className="fixed inset-0 z-40 flex items-stretch justify-center bg-black/75 p-3 md:p-6"
      // Closes only for a click that started on the backdrop — not a press on
      // the picture that happened to be released outside the dialog
      onPointerDownCapture={(e) => {
        pressedBackdrop.current = e.target === e.currentTarget
      }}
      onClick={(e) => {
        // Not while spots are picked: a stray click must not throw them away
        // (nor a painted area)
        const unsent = Boolean(touching?.picked.length) || painted
        if (pressedBackdrop.current && e.target === e.currentTarget && !unsent) onClose()
      }}
    >
      <div
        role="dialog"
        aria-label="Edit studio"
        className="soft-shadow flex w-full max-w-7xl flex-col overflow-hidden rounded-3xl border border-zinc-800 bg-zinc-950"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex flex-wrap items-center gap-3 border-b border-zinc-800 px-5 py-3">
          <div className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-blue-500/15 text-base">✏️</span>
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">Edit studio</h2>
              <p className="text-[11px] text-zinc-500">
                Describe a change — refusals are retried automatically until a picture comes out.
              </p>
            </div>
          </div>
          <div className="ml-auto flex items-center gap-2">
            {viaVertex && (
              <span
                data-vertex-note
                title={
                  'Edits with this model go through Vertex AI in your Google Cloud project. The people and filter settings of ' +
                  'the main page apply to every edit here, painted edits included: ' +
                  `People — ${PEOPLE_WORDS[settings.vertexPeople]}; Prominent people — ` +
                  `${settings.vertexProminent === 'block' ? 'blocked' : 'allowed'}; Content filters — ` +
                  (settings.vertexFilters !== 'off'
                    ? 'Google’s default.'
                    : filtersNow.least
                      ? 'off (each of the eight set to OFF).'
                      : `asked for as off, but ${filtersNow.why}. The settings panel of the main page has the details.`)
                }
                className="cursor-help rounded-full border border-zinc-700 px-2.5 py-1 text-[10px] text-zinc-400"
              >
                Vertex AI · people: {PEOPLE_WORDS[settings.vertexPeople]}
                {settings.vertexProminent === 'block' ? ', no prominent people' : ', prominent people allowed'},{' '}
                <span
                  data-vertex-filters={filtersNow.least ? 'least' : 'less'}
                  className={settings.vertexFilters === 'off' && !filtersNow.least ? 'text-amber-400' : undefined}
                >
                  {filtersNow.chip}
                </span>
              </span>
            )}
            <label className="text-[11px] text-zinc-500" htmlFor="studio-model">
              Model
            </label>
            <select
              id="studio-model"
              value={modelId}
              onChange={(e) => {
                setModelId(e.target.value)
                // A model that can't paint, and nothing painted: that was the
                // paint tool (it does not come back by itself with the model)
                if (!getModel(e.target.value).supportsMaskEdit && !painted) discardPaint()
              }}
              disabled={isRunning}
              className="rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 outline-none focus:border-blue-500 disabled:opacity-50"
            >
              {PROVIDER_ORDER.map((provider) => (
                <optgroup key={provider} label={PROVIDER_LABELS[provider]}>
                  {IMAGE_MODELS.filter((m) => m.provider === provider).map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            {studioModel.thinkingLevels && (
              <>
                <label className="text-[11px] text-zinc-500" htmlFor="studio-thinking">
                  Thinking
                </label>
                <select
                  id="studio-thinking"
                  value={prefs.thinking}
                  onChange={(e) => updatePrefs({ thinking: e.target.value as Settings['thinkingLevel'] })}
                  disabled={isRunning}
                  title="How hard the model thinks before it draws. High follows the instruction most closely; Medium is Google’s own default; Minimal is the fastest. Thinking is billed, and at High a 4K picture can take minutes. The studio’s own choice, remembered: it starts on High, whatever the main page generates at."
                  className="rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 outline-none focus:border-blue-500 disabled:opacity-50"
                >
                  {studioModel.thinkingLevels.map((level) => (
                    <option key={level} value={level}>
                      {THINKING_LABELS[level]}
                    </option>
                  ))}
                </select>
              </>
            )}
            <button
              type="button"
              onClick={onClose}
              title="Close (Esc) — the chain is kept, reopen it from any of its pictures"
              className="rounded-xl px-3 py-1.5 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
            >
              ✕
            </button>
          </div>
        </header>

        <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_400px]">
          {/* Stage: the version on screen, plus the strip of every version */}
          <section className="flex min-h-0 flex-col gap-3 p-4">
            <div className="relative flex min-h-[240px] flex-1 items-center justify-center overflow-hidden rounded-2xl bg-zinc-900">
              <MarkedImage
                src={stage.src}
                alt={versionLabel(stage.peek === 'before' && stagedBefore ? stagedBefore : staged)}
                marks={touching ? NO_MARKS : arrows}
                activeId={activeMark}
                interactive={plain}
                overlayUrl={
                  stage.peek === 'area'
                    ? (staged.local ?? staged.paint)?.areaUrl
                    : touching && caughtUp && plain
                      ? selected.local?.areaUrl
                      : null
                }
                paint={
                  painting && !touching
                    ? {
                        strokes,
                        size: brushSize,
                        erase: erasing,
                        onStroke: (stroke) => setStrokes((prev) => [...prev, stroke]),
                      }
                    : null
                }
                boxes={caughtUp && (stage.peek === 'area' || (touching && plain)) ? foundBoxes : undefined}
                touchUp={
                  // (also in the moment before the stage has caught up with a
                  // new result: a spot is a place in the picture, and the
                  // version it belongs to is known)
                  touching && selected.local && plain
                    ? {
                        applied: selected.local.options.touches ?? [],
                        pending: touching.picked,
                        size: touching.size,
                        take: touching.take,
                        onAdd: (x, y) => {
                          // (not while the last ones are being applied)
                          if (isRecutting) return
                          setTouching((t) =>
                            t ? { ...t, picked: [...t.picked, { x, y, r: t.size, take: t.take }] } : t,
                          )
                        },
                      }
                    : null
                }
                onAdd={addMark}
                onMove={(id, x, y) => updateMark(id, { x, y })}
                onActivate={setActiveMark}
              />
              {plain && (
                <span className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-black/60 px-3 py-1 text-[11px] text-white">
                  {touching
                    ? touching.take
                      ? 'Pink = taken from the model · click where part of the edit was left behind'
                      : 'Pink = taken from the model · click what should go back to your original'
                    : painting
                      ? !painted
                        ? '🖌 Drag over the picture to paint the area that may change'
                        : 'Only the pink area can change · everything else stays exactly as it is'
                      : marks.length === 0
                    ? '👆 Click the picture to point at what to change'
                    : marks.length >= MAX_MARKS
                      ? `That's ${MAX_MARKS} arrows — the most one edit takes`
                      : 'Click again for another spot · drag an arrow to adjust it'}
                </span>
              )}
              <span className="absolute left-3 top-3 rounded-full bg-black/60 px-2.5 py-1 text-[11px] font-medium text-white">
                {stage.peek === 'before' && stagedBefore
                  ? `Before · ${versionLabel(stagedBefore)}`
                  : stage.peek === 'whole'
                    ? 'The model’s whole picture'
                    : stage.peek === 'area'
                      ? staged.paint
                        ? 'Painted area'
                        : 'Replaced area'
                      : touching && caughtUp
                        ? `Touching up ${versionLabel(selected)}`
                        : versionLabel(staged)}
              </span>
              {busyHere && (
                // (under the zoom buttons, which have the corner)
                <span className="absolute right-3 top-14 flex items-center gap-1.5 rounded-full bg-black/60 px-2.5 py-1 text-[11px] text-white">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-blue-400" /> editing…
                </span>
              )}
            </div>
            {touching && selected.local && (
              <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-[11px] text-zinc-300">
                <div className="flex items-center gap-1 rounded-full bg-zinc-950 p-0.5">
                  <button
                    type="button"
                    onClick={() => setTouching({ ...touching, take: true })}
                    title="Click a spot where part of the edit was left behind: everything the model drew there is taken"
                    className={`rounded-full px-2.5 py-1 ${touching.take ? 'bg-emerald-600 font-semibold text-white' : 'text-zinc-400 hover:text-zinc-200'}`}
                  >
                    + Take from the model
                  </button>
                  <button
                    type="button"
                    onClick={() => setTouching({ ...touching, take: false })}
                    title="Click a spot the edit should not have touched: your original is put back there"
                    className={`rounded-full px-2.5 py-1 ${!touching.take ? 'bg-amber-600 font-semibold text-white' : 'text-zinc-400 hover:text-zinc-200'}`}
                  >
                    − Put the original back
                  </button>
                </div>
                <div className="flex items-center gap-1 rounded-full bg-zinc-950 p-0.5" title="Size of each spot">
                  {TOUCH_SIZES.map((size) => (
                    <button
                      key={size.label}
                      type="button"
                      onClick={() => setTouching({ ...touching, size: size.r })}
                      className={`h-6 min-w-6 rounded-full px-1.5 ${
                        touching.size === size.r ? 'bg-blue-600 font-semibold text-white' : 'text-zinc-500 hover:text-zinc-300'
                      }`}
                    >
                      {size.label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => setTouching({ ...touching, picked: touching.picked.slice(0, -1) })}
                  disabled={touching.picked.length === 0 || isRecutting}
                  className="rounded-full border border-zinc-700 px-2.5 py-1 hover:bg-zinc-800 disabled:opacity-40"
                >
                  Undo
                </button>
                <span className="ml-auto flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setTouching(null)
                      setTouchNote(null)
                    }}
                    disabled={isRecutting}
                    className="rounded-full px-2.5 py-1 text-zinc-400 hover:text-zinc-200 disabled:opacity-40"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => void applyTouches()}
                    disabled={touching.picked.length === 0 || isRunning}
                    title={
                      isRunning && !isRecutting
                        ? 'Wait for the edit that is running to finish'
                        : 'Cuts the same answer out again — no new request, nothing is spent'
                    }
                    className="rounded-full bg-blue-600 px-3 py-1 font-semibold text-white hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {isRecutting ? 'Working…' : `Apply ${touching.picked.length || ''} — no new request`}
                  </button>
                </span>
                {touchNote && <p className="w-full text-amber-400">{touchNote}</p>}
              </div>
            )}
            {painting && !touching && (
              <div
                data-paint-tools
                // (how the painted part would be sent, for the end-to-end checks to read)
                data-paint-plan={paintPlan ? JSON.stringify(paintPlan) : undefined}
                className="flex flex-wrap items-center gap-2 rounded-2xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-[11px] text-zinc-300"
                // (a press here does not take the keyboard: Space right after
                // picking a brush moves the picture, it does not press the button again)
                onMouseDown={(e) => e.preventDefault()}
              >
                <span className="text-zinc-500">Brush</span>
                <div className="flex items-center gap-1 rounded-full bg-zinc-950 p-0.5">
                  {BRUSH_SIZES.map((size) => (
                    <button
                      key={size.label}
                      type="button"
                      aria-pressed={brushSize === size.r}
                      onClick={() => setBrushSize(size.r)}
                      title={`A brush ${Number((size.r * 200).toFixed(1))}% of the picture’s shorter side across`}
                      className={`h-6 min-w-6 rounded-full px-1.5 ${
                        brushSize === size.r ? 'bg-blue-600 font-semibold text-white' : 'text-zinc-500 hover:text-zinc-300'
                      }`}
                    >
                      {size.label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  aria-pressed={erasing}
                  onClick={() => setErasing(!erasing)}
                  title="Take paint away again where the brush goes"
                  className={`rounded-full border px-2.5 py-1 ${
                    erasing ? 'border-amber-500 bg-amber-500/15 text-amber-400' : 'border-zinc-700 hover:bg-zinc-800'
                  }`}
                >
                  Eraser
                </button>
                <button
                  type="button"
                  onClick={() => setStrokes(strokes.slice(0, -1))}
                  disabled={strokes.length === 0}
                  title="Take back the last stroke"
                  className="rounded-full border border-zinc-700 px-2.5 py-1 hover:bg-zinc-800 disabled:opacity-40"
                >
                  Undo
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setStrokes([])
                    setErasing(false)
                  }}
                  disabled={strokes.length === 0}
                  title="Remove everything painted"
                  className="rounded-full border border-zinc-700 px-2.5 py-1 hover:bg-zinc-800 disabled:opacity-40"
                >
                  Clear
                </button>
                <span className="ml-auto text-zinc-500">
                  Zoomed in? Hold Space and drag, or scroll, to move the picture.
                </span>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              {previous && (
                <button
                  type="button"
                  {...hold('before')}
                  className="select-none rounded-xl border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
                  title="Hold to see the picture this version was edited from"
                >
                  Hold to compare
                </button>
              )}
              {selected.paint && (
                <button
                  type="button"
                  {...hold('area')}
                  className="select-none rounded-xl border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
                  title="Hold to highlight the painted area — the only part taken from the model; everything else is your original, pixel for pixel"
                >
                  Hold: what changed
                </button>
              )}
              {selected.local && (
                <>
                  <button
                    type="button"
                    {...hold('area')}
                    className="select-none rounded-xl border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
                    title="Hold to highlight the area taken from the model — everything else is your original, pixel for pixel"
                  >
                    Hold: what changed
                  </button>
                  <button
                    type="button"
                    {...hold('whole')}
                    className="select-none rounded-xl border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
                    title="Hold to see the model’s own answer, before everything away from the arrows was put back"
                  >
                    Hold: whole picture
                  </button>
                  <button
                    type="button"
                    onClick={() => onUseWhole(selected.id)}
                    disabled={wholeAlreadyTaken}
                    className="rounded-xl border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
                    title={
                      wholeAlreadyTaken
                        ? 'Already added as its own version'
                        : 'Add the model’s whole picture as a new version instead'
                    }
                  >
                    Use whole picture
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setTouchNote(null)
                      setTouching(touching ? null : { versionId: selected.id, take: true, size: TOUCH_SIZES[1].r, picked: [] })
                    }}
                    // (not with the paint tool on: touching up hides the
                    // paint, and a painted edit must not go out unseen)
                    disabled={!touchable || (painting && !touching)}
                    className={`rounded-xl border px-3 py-1.5 text-xs disabled:cursor-default disabled:opacity-40 ${
                      touching
                        ? 'border-blue-500 bg-blue-500/15 text-blue-500'
                        : 'border-zinc-700 text-zinc-300 hover:bg-zinc-800'
                    }`}
                    title={
                      painting && !touching
                        ? 'Switch to Arrows to touch up — with the paint tool on, the picture is for painting'
                        : 'Part of the edit left behind, or something changed that shouldn’t have? Click those spots — the same answer is cut out again, without a new request'
                    }
                  >
                    ✚ Touch up
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => void downloadImage(selected.image, 0)}
                title={`Download ${saveFormat(selected.image)}`}
                className="rounded-xl border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
              >
                ↓ Download {versionLabel(selected)}
              </button>
              <span className="ml-auto text-[11px] text-zinc-500">
                {selected.image.width}×{selected.image.height} · {sourceLabel(selected.image)}
              </span>
            </div>
            <div className="flex gap-2 overflow-x-auto pb-1">
              {session.versions.map((v) => (
                <button
                  key={v.id}
                  type="button"
                  onClick={() => onSelectVersion(v.id)}
                  title={v.number === 0 ? 'The original picture' : `Edit: ${editPrompt(session, v)}`}
                  className={`group relative shrink-0 overflow-hidden rounded-xl border-2 transition ${
                    v.id === selected.id ? 'border-blue-500' : 'border-transparent opacity-80 hover:opacity-100'
                  }`}
                >
                  <PreviewImage
                    full={v.image.objectUrl}
                    small={v.image.thumbUrl}
                    alt={versionLabel(v)}
                    className="h-16 w-16 object-cover"
                  />
                  <span className="absolute inset-x-0 bottom-0 bg-black/55 py-0.5 text-center text-[10px] font-medium text-white">
                    {v.number === 0 ? 'Original' : `v${v.number}`}
                  </span>
                </button>
              ))}
            </div>
          </section>

          {/* Thread: one turn per instruction, newest at the bottom */}
          <section className="flex min-h-0 flex-col border-t border-zinc-800 lg:border-l lg:border-t-0">
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
              {session.turns.length === 0 ? (
                <div className="rounded-2xl bg-zinc-900 p-4 text-xs leading-relaxed text-zinc-400">
                  <p className="mb-2 font-medium text-zinc-200">How it works</p>
                  <ol className="list-decimal space-y-1 pl-4">
                    <li>
                      Say what to change, or click the picture to point arrows at exact spots and give each its own
                      instruction (“1: remove this”, “2: change the pose”).
                    </li>
                    <li>
                      With Nano Banana 3 you can also paint the area that may change (🖌 Paint area, above the instruction box):
                      everything outside it stays exactly as it is.
                    </li>
                    <li>If the model refuses, it quietly tries again until a picture comes out.</li>
                    <li>The result becomes the next version; keep refining from there.</li>
                    <li>Click any version below the picture to branch from it instead.</li>
                  </ol>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {SUGGESTIONS.map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => setPrompt(s)}
                        className="rounded-full border border-zinc-700 px-2.5 py-1 text-[11px] text-zinc-300 hover:border-blue-500 hover:text-blue-300"
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                session.turns.map((turn) => (
                  <TurnView
                    key={turn.id}
                    turn={turn}
                    session={session}
                    live={runningTurn?.turnId === turn.id ? runState : null}
                    canRetry={!isRunning}
                    onSelectVersion={onSelectVersion}
                    onRetry={() => onRetry(turn.id)}
                    onStop={onStop}
                    onPaintAgain={
                      turn.paint && canPaint
                        ? () => {
                            // Added to what is painted now (Undo takes the
                            // strokes off again, one by one)
                            // (not twice: strokes of this turn already on the
                            // picture stay as they are)
                            setStrokes((now) => [...now, ...(turn.paint ?? []).filter((s) => !now.includes(s))])
                            setErasing(false)
                            setTouching(null)
                            setTool('paint')
                          }
                        : undefined
                    }
                  />
                ))
              )}
              <div ref={threadEnd} />
            </div>

            <div className="border-t border-zinc-800 p-3">
              <div className="mb-2 flex flex-wrap items-center gap-2 text-[11px] text-zinc-500">
                <span>
                  Editing <b className="text-zinc-300">{versionLabel(selected)}</b>
                </span>
                {busyElsewhere && (
                  <span className="text-amber-400">· another picture is being edited — wait for it</span>
                )}
                {!touching && (
                  // The two ways of saying where: arrows, or a painted area.
                  // Here, by the instruction it changes — not on the picture
                  // (it would cover a corner that can be clicked without it)
                  // and not in the row under it (one more thing there wraps
                  // the row, and the fitted picture gets smaller).
                  <div
                    role="group"
                    aria-label="Tool"
                    className="ml-auto flex select-none items-center gap-0.5 rounded-xl border border-zinc-700 p-0.5 text-[11px] font-medium text-zinc-300"
                    // (a press here leaves the cursor in the text field it was in)
                    onMouseDown={(e) => e.preventDefault()}
                  >
                    <button
                      type="button"
                      aria-pressed={!painting}
                      onClick={() => setTool('arrows')}
                      title="Point at spots with numbered arrows, each with its own instruction"
                      className={`rounded-lg px-2.5 py-[3px] ${!painting ? 'bg-blue-600 text-white' : 'hover:bg-zinc-800'}`}
                    >
                      ↗ Arrows
                    </button>
                    <button
                      type="button"
                      aria-pressed={painting}
                      disabled={!canPaint}
                      onClick={() => setTool('paint')}
                      title={
                        canPaint
                          ? 'Paint the area that may change — everything outside it stays exactly as it is, pixel for pixel'
                          : 'Painting an area needs Nano Banana 3 — pick it in the Model menu'
                      }
                      className={`rounded-lg px-2.5 py-[3px] disabled:cursor-not-allowed disabled:opacity-40 ${
                        painting ? 'bg-blue-600 text-white' : 'hover:bg-zinc-800 disabled:hover:bg-transparent'
                      }`}
                    >
                      🖌 Paint area
                    </button>
                  </div>
                )}
              </div>
              <div className="rounded-2xl border border-zinc-700 bg-zinc-900 focus-within:border-blue-500">
                {arrows.length > 0 && (
                  <MarkList
                    marks={arrows}
                    activeId={activeMark}
                    onActivate={setActiveMark}
                    onChange={(id, text) => updateMark(id, { text })}
                    onRemove={removeMark}
                    onSubmit={send}
                  />
                )}
                <textarea
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      send()
                    }
                  }}
                  rows={arrows.length > 0 ? 2 : 3}
                  placeholder={
                    painting
                      ? 'What should change inside the painted area?'
                      : marks.length === 0
                      ? 'What should change? Or click the picture to point at a spot. e.g. “Make her hair a little longer”'
                      : localOnly
                        ? 'Anything else about these spots? (optional)'
                        : 'Anything else, for the whole picture? (optional)'
                  }
                  className="block w-full resize-none rounded-2xl bg-transparent px-3.5 pt-3 text-sm leading-relaxed text-zinc-200 placeholder-zinc-600 outline-none"
                />
                <div className="flex flex-wrap items-center gap-2 px-2.5 pb-2.5">
                  <div
                    className="flex items-center gap-1 rounded-full bg-zinc-950 p-0.5"
                    title="How many different results to collect for this edit"
                  >
                    {[1, 2, 3, 4].map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setCandidates(n)}
                        className={`h-6 min-w-6 rounded-full px-1.5 text-[11px] ${
                          candidates === n
                            ? 'bg-blue-600 font-semibold text-white'
                            : 'text-zinc-500 hover:text-zinc-300'
                        }`}
                      >
                        {n}
                      </button>
                    ))}
                  </div>
                  {arrows.length > 0 && (
                    <label
                      className="flex items-center gap-1.5 text-[11px] text-zinc-400"
                      title={
                        'On: only what changed around the arrows is kept — faces, skin and everything else stay ' +
                        'your original, pixel for pixel. Off: the model’s whole picture is used.'
                      }
                    >
                      <input
                        type="checkbox"
                        checked={localOnly}
                        onChange={(e) => setLocalOnly(e.target.checked)}
                        className="accent-blue-500"
                      />
                      only around arrows
                    </label>
                  )}
                  {arrows.length > 0 && localOnly && (
                    <label
                      className={`flex items-center gap-1.5 text-[11px] ${hasGoogleKey ? 'text-zinc-400' : 'text-zinc-600'}`}
                      title={
                        hasGoogleKey
                          ? 'First asks a Gemini model where the thing each arrow points at is — all of it — and where the ' +
                            'faces are. Then the whole thing is taken even where it barely differs from what is behind ' +
                            'it, and faces are left alone. One extra request per edit, with your Google key.'
                          : 'Needs a Google AI Studio key (settings panel on the main page)'
                      }
                    >
                      <input
                        type="checkbox"
                        checked={prefs.findObject && hasGoogleKey}
                        disabled={!hasGoogleKey}
                        onChange={(e) => updatePrefs({ findObject: e.target.checked })}
                        className="accent-blue-500"
                      />
                      find the object
                    </label>
                  )}
                  {arrows.length > 0 && localOnly && prefs.findObject && hasGoogleKey && (
                    <LocatorModelPicker
                      value={prefs.locatorModel}
                      onChange={(locatorModel) => updatePrefs({ locatorModel })}
                    />
                  )}
                  <label
                    className={`flex items-center gap-1.5 text-[11px] ${
                      referenceCount > 0 && !painting ? 'text-zinc-400' : 'text-zinc-600'
                    }`}
                    title={
                      painting
                        ? 'Reference photos are not sent with painted edits in this version — only the picture and the painted area'
                        : referenceCount > 0
                          ? `Also send ${referenceOwner}’s reference photos (the subject the main page is on) so the face stays consistent — point at one with @1, @2, … in an instruction`
                          : 'No reference photos added on the main page'
                    }
                  >
                    <input
                      type="checkbox"
                      checked={sendingReferences}
                      disabled={referenceCount === 0 || painting}
                      onChange={(e) => setWithReferences(e.target.checked)}
                      className="accent-blue-500"
                    />
                    + {referenceOwner}’s reference photos
                    {referenceCount === 0 || painting
                      ? ''
                      : referencesSent < referenceCount
                        ? ` (${referencesSent} of ${referenceCount})`
                        : ` (${referenceCount})`}
                  </label>
                  {busyHere ? (
                    <button
                      type="button"
                      onClick={onStop}
                      className="ml-auto rounded-full bg-red-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-red-500"
                    >
                      Stop
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={send}
                      disabled={!canSend}
                      className="ml-auto rounded-full bg-blue-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Apply edit ↵
                    </button>
                  )}
                </div>
              </div>
              {paintAside && (
                <p data-paint-aside className="mt-1.5 text-[11px] text-amber-400">
                  {tool === 'paint' ? (
                    <>
                      Only Nano Banana 3 can edit inside a painted area — pick it in the Model menu to go on (your
                      painted area is kept), or{' '}
                      <button type="button" onClick={discardPaint} className="underline hover:text-amber-300">
                        discard the painted area and use arrows with {studioModel.label}
                      </button>
                      .
                    </>
                  ) : canPaint ? (
                    <>
                      A painted area is set aside — sent with arrows, this edit would not be kept to it.{' '}
                      <button type="button" onClick={() => setTool('paint')} className="underline hover:text-amber-300">
                        Go back to Paint area
                      </button>{' '}
                      or{' '}
                      <button type="button" onClick={discardPaint} className="underline hover:text-amber-300">
                        discard the painted area
                      </button>
                      .
                    </>
                  ) : (
                    <>
                      A painted area is set aside, and {studioModel.label} can’t edit inside one — pick Nano Banana 3
                      in the Model menu and go back to Paint area, or{' '}
                      <button type="button" onClick={discardPaint} className="underline hover:text-amber-300">
                        discard the painted area
                      </button>
                      .
                    </>
                  )}
                </p>
              )}
              {paintBlocked && <p className="mt-1.5 text-[11px] text-amber-400">{paintBlocked}</p>}
              {paintShare < 1 && !paintBlocked && (
                <p data-paint-ahead className="mt-1.5 text-[11px] text-amber-400">
                  This painted area is large: it will be sent at {percent(paintShare)} of its size and come back softer
                  than the rest of the picture. Painting less — or spots that are far apart one at a time — keeps it
                  sharp.
                </p>
              )}
              {painting && touching && (
                <p className="mt-1.5 text-[11px] text-amber-400">
                  The painted area is hidden while touching up — finish or cancel the touch-up to send a painted edit.
                </p>
              )}
              {arrows.length > 0 && localOnly && prompt.trim().length > 0 && (
                <p className="mt-1.5 text-[11px] text-amber-400">
                  Only changes around the arrows are kept — turn off “only around arrows” to apply this to the whole
                  picture.
                </p>
              )}
              {unsentMentions.length > 0 && (
                <p className="mt-1.5 text-[11px] text-amber-400">
                  {unsentMentions.map((n) => `@${n}`).join(', ')}{' '}
                  {painting
                    ? 'points at a reference photo — those are not sent with painted edits.'
                    : referenceCount === 0
                    ? 'points at a reference photo, but none are added on the main page.'
                    : !sendingReferences
                      ? 'points at a reference photo — tick “+ reference photos” to send them along.'
                      : referencesSent < referenceCount
                        ? `won’t be sent — ${getModel(modelId).label} takes only ${
                            referencesSent === 0 ? 'no reference photos' : `the first ${referencesSent}`
                          } alongside the picture${marks.length > 0 ? ' and its arrows' : ''}.`
                        : `points at no photo — there ${referenceCount === 1 ? 'is only 1' : `are only ${referenceCount}`}.`}
                </p>
              )}
              <p className="mt-1.5 text-[10px] text-zinc-600">
                {painting && !painted
                  ? 'Paint the area that may change, say what should change inside it, then send'
                  : arrows.length > 0 && !marksReady
                  ? 'Say what to do at each numbered arrow, then send'
                  : `Enter to send · Shift+Enter for a new line · up to ${settings.attemptsCap} tries per edit (Max attempts)`}
              </p>
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}

function TurnView({
  turn,
  session,
  live,
  canRetry,
  onSelectVersion,
  onRetry,
  onStop,
  onPaintAgain,
}: {
  turn: EditTurn
  session: EditSession
  live: RunState | null
  canRetry: boolean
  onSelectVersion: (versionId: string) => void
  onRetry: () => void
  onStop: () => void
  // Puts a painted edit's area back on the picture, to edit inside it again
  onPaintAgain?: () => void
}) {
  const source = session.versions.find((v) => v.id === turn.sourceVersionId)
  const results = turn.resultVersionIds
    .map((id) => session.versions.find((v) => v.id === id))
    .filter((v): v is EditVersion => Boolean(v))
  const running = turn.status === 'running'
  const attempts = live ? live.attempts : turn.attempts
  // Versions derived afterwards ("use whole picture") aren't answers
  const answers = results.filter((v) => !v.derived).length
  const refusals = Math.max(0, attempts - answers)
  const lastFailure = live ? live.lastFailure : turn.lastFailure
  const waiting = live?.lanes.find((l) => l.status === 'backoff')
  // (a request on its way: shown with how long it has been waited for)
  const onItsWay = live?.lanes.find((l) => l.status === 'running' && l.sentAt)

  return (
    <div className="space-y-2">
      {/* The instruction, as a chat bubble */}
      <div className="flex justify-end">
        <div className="max-w-[90%] rounded-2xl rounded-br-md bg-blue-600 px-3.5 py-2 text-sm text-white">
          {turn.guideUrl && (
            <PreviewImage
              full={turn.guideUrl}
              small={turn.guideSmallUrl}
              alt={turn.paint ? 'The painted area' : 'Where each change goes'}
              className="mb-2 max-h-40 rounded-xl border border-white/20"
            />
          )}
          {turn.marks.length > 0 && (
            <ol className="mb-1 space-y-0.5">
              {turn.marks.map((mark, i) => (
                <li key={mark.id} className="flex gap-1.5">
                  <span
                    className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-bold text-white ring-1 ring-white/70"
                    style={{ backgroundColor: markColor(i).css }}
                  >
                    {i + 1}
                  </span>
                  <span>{mark.text}</span>
                </li>
              ))}
            </ol>
          )}
          {turn.prompt && <p className="whitespace-pre-wrap">{turn.prompt}</p>}
          <p className="mt-1 text-[10px] text-white/70">
            on {source ? versionLabel(source) : 'a removed version'} · {getModel(turn.modelId).label}
            {turn.candidates > 1 ? ` · ${turn.candidates} results` : ''}
            {turn.withReferences ? ' · with references' : ''}
            {turn.localOnly && turn.marks.length > 0 ? ' · only around arrows' : ''}
            {turn.findObject ? ' · find the object' : ''}
            {turn.paint ? ' · painted area' : ''}
          </p>
        </div>
      </div>

      {/* The outcome */}
      <div className="max-w-[95%] rounded-2xl rounded-bl-md bg-zinc-900 px-3.5 py-2.5 text-xs text-zinc-300">
        {running ? (
          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <span className="h-2 w-2 animate-pulse rounded-full bg-blue-400" />
              {turn.findObject && !turn.found ? (
                // (the edit itself has not been asked for yet)
                <span>Finding the object first — asking Gemini where it is…</span>
              ) : (
                <span>
                  Working on it… try <b>{Math.max(1, attempts + 1)}</b>
                  {live ? ` of ${live.cap}` : ''}
                  {answers > 0 && ` · ${answers}/${turn.candidates} done`}
                </span>
              )}
              <button type="button" onClick={onStop} className="ml-auto text-[11px] text-zinc-500 hover:text-red-400">
                stop
              </button>
            </div>
            {onItsWay && (
              <p className="text-[11px] text-zinc-500">
                <AnswerWait lane={onItsWay} />
              </p>
            )}
            {waiting ? (
              <p className="text-[11px] text-amber-400">{friendlyReason(waiting.lastReason)} — retrying shortly</p>
            ) : (
              lastFailure && (
                <p className="text-[11px] text-zinc-500" title={lastFailure}>
                  Last try {friendlyReason(lastFailure)} — trying again
                  {refusals > 1 ? ` (${refusals} so far)` : ''}
                </p>
              )
            )}
          </div>
        ) : (
          <p className={statusTone(turn)} title={turn.errorMessage ?? turn.lastFailure ?? undefined}>
            {statusText(turn, answers, refusals)}
          </p>
        )}

        {results.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-2">
            {results.map((v) => (
              <button
                key={v.id}
                type="button"
                onClick={() => onSelectVersion(v.id)}
                title="Show this version and edit from it next"
                className={`relative overflow-hidden rounded-xl border-2 ${
                  session.selectedVersionId === v.id ? 'border-blue-500' : 'border-transparent hover:border-zinc-600'
                }`}
              >
                <PreviewImage
                  full={v.image.objectUrl}
                  small={v.image.thumbUrl}
                  alt={versionLabel(v)}
                  className="h-20 w-20 object-cover"
                />
                <span className="absolute inset-x-0 bottom-0 bg-black/55 py-0.5 text-center text-[10px] text-white">
                  v{v.number}
                </span>
              </button>
            ))}
          </div>
        )}
        {turn.found && (
          <p className="mt-1.5 text-[11px] text-zinc-500" title={turn.found.problem ?? undefined}>
            {foundNote(turn, results)}
          </p>
        )}
        {[...localNotes(turn, results), ...paintNotes(results)].map((note) => (
          <p key={note} className="mt-1.5 text-[11px] text-zinc-500">
            {note}
          </p>
        ))}

        {!running && turn.status !== 'complete' && (
          <button
            type="button"
            onClick={onRetry}
            disabled={!canRetry}
            className="mt-2 rounded-full border border-zinc-700 px-3 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
          >
            ↻ Try this edit again
          </button>
        )}
        {!running && onPaintAgain && (
          <button
            type="button"
            onClick={onPaintAgain}
            title="Puts this painted area back on the picture, to change or to edit inside it again"
            className="ml-1.5 mt-2 rounded-full border border-zinc-700 px-3 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800"
          >
            🖌 Paint this area again
          </button>
        )}
      </div>
    </div>
  )
}

function statusText(turn: EditTurn, got: number, refusals: number): string {
  const tries = `${turn.attempts} ${turn.attempts === 1 ? 'try' : 'tries'}`
  switch (turn.status) {
    case 'complete':
      if (refusals === 0) return 'Done on the first try.'
      // In a local edit, an answer can also be set aside because it changed
      // nothing at the arrows — not only because it was refused
      // … and a painted edit's because it came back in another shape
      return (turn.localOnly && turn.marks.length > 0) || turn.paint
        ? `Done in ${tries} — ${refusals} earlier ${refusals === 1 ? 'answer wasn’t' : 'answers weren’t'} usable.`
        : `Done in ${tries} — ${refusals} ${refusals === 1 ? 'was' : 'were'} turned down along the way.`
    case 'cap-reached':
      return `Gave up after ${tries}${got > 0 ? ` with ${got}/${turn.candidates}` : ''} — last one ${
        friendlyReason(turn.lastFailure) ?? 'failed'
      }. ${
        isPeopleFilter(turn.lastFailure)
          ? 'See “People” and “Prominent people” in the settings panel (Picture).'
          : 'Try rewording the edit, or raise Max attempts.'
      }`
    case 'stopped':
      return got > 0 ? `Stopped — kept ${got} result${got === 1 ? '' : 's'}.` : 'Stopped.'
    case 'error':
      return turn.errorMessage ?? 'Something went wrong.'
    default:
      return ''
  }
}

function statusTone(turn: EditTurn): string {
  if (turn.status === 'complete') return 'text-emerald-400'
  if (turn.status === 'error') return 'text-red-400'
  if (turn.status === 'cap-reached') return 'text-amber-400'
  return 'text-zinc-400'
}

// What an "only around the arrows" edit kept, in plain words
function localNotes(turn: EditTurn, results: EditVersion[]): string[] {
  const local = results.filter((v) => v.local)
  if (local.length === 0) return []
  const notes: string[] = []
  // Arrows no result changed (one result missing an arrow another one got
  // isn't worth a warning)
  const missed = turn.marks
    .map((_, i) => i)
    .filter((i) => local.every((v) => v.local!.info.arrowsChanged[i] === false))
    .map((i) => i + 1)
  if (missed.length > 0) {
    const one = missed.length === 1
    notes.push(
      `Nothing changed at ${one ? 'arrow' : 'arrows'} ${listing(missed)} — try again, or reword ${
        one ? 'that instruction' : 'those instructions'
      }.`,
    )
  }
  if (local.some((v) => v.local!.info.widespread)) {
    notes.push(
      'The model also changed things away from the arrows — only the part around them was kept. Hold “whole picture” to see everything it did, or use it instead.',
    )
  } else if (turn.prompt) {
    notes.push(
      'Your extra instruction was only kept where it touched the arrows — hold “whole picture” to compare, or use the whole picture.',
    )
  }
  if (local.some((v) => v.local!.info.reachedLimit)) {
    notes.push('The change may go further than what was kept — hold “what changed” to check, or use the whole picture.')
  }
  if (notes.length === 0) {
    notes.push('Only what changed around the arrows was kept — everything else is your original, pixel for pixel.')
  }
  return notes
}

// What a painted edit kept, in plain words
function paintNotes(results: EditVersion[]): string[] {
  const painted = results.filter((v) => v.paint)
  if (painted.length === 0) return []
  const notes: string[] = []
  if (painted.some((v) => v.paint!.info.outsideChanged)) {
    notes.push(
      'The model changed things outside the painted area too — those were not taken. Check that the painted part still lines up with what is around it.',
    )
  } else {
    notes.push('Only the painted area was taken from the model — everything else is your original, pixel for pixel.')
  }
  // Softer than the rest: the answer had fewer pixels than the part it went
  // into — because that part had to be sent smaller, or because the model
  // answered smaller than it was sent
  const soft = painted.filter((v) => v.paint!.info.softer).map((v) => v.paint!.info)
  if (soft.length > 0) {
    const sent = Math.min(...soft.map((info) => info.sentShare))
    const answered = Math.min(...soft.map((info) => info.answerShare))
    notes.push(
      sent < 1
        ? `The painted area was too large to send at its full size: it was sent at ${percent(sent)} size` +
            (answered < sent - 0.01 ? ` (and answered at ${percent(answered)})` : '') +
            ', so the painted part is softer than the rest. Painting a smaller area — or spots that are far apart ' +
            'one at a time — keeps it sharp.'
        : `The model’s answer came back smaller than what it was sent (at ${percent(answered)} size), so the ` +
            'painted part is a little softer than the rest.',
    )
  }
  if (painted.some((v) => v.paint!.info.flattened)) {
    notes.push(
      'This picture has see-through parts. The model only edits pictures without any, so it was shown this one on ' +
        'white — and the painted part of the result is solid. Everything else is as see-through as it was.',
    )
  }
  if (painted.some((v) => v.paint!.info.jpeg)) {
    notes.push(
      'The model’s answer came as a JPEG — the painted part carries its compression. Everything else is untouched.',
    )
  }
  if (painted.every((v) => v.paint!.info.insideChange < 1)) {
    notes.push('Hardly anything changed inside the painted area — try again, or say it differently.')
  }
  return notes
}

// What "find the object" came back with, and what was made of it, in plain words
function foundNote(turn: EditTurn, results: EditVersion[]): string {
  const found = turn.found!
  if (found.problem) return `“Find the object” didn’t get an answer (${found.problem}) — carried on without it.`
  // An area is "used" if any result's cut went by it
  const local = results.filter((v) => v.local)
  const usedBy = (i: number) => local.some((v) => v.local!.info.extentsUsed?.[i])
  const settled = local.length > 0
  const named: string[] = []
  const unused: number[] = []
  const missing: number[] = []
  found.boxes.forEach((box, i) => {
    if (!box) missing.push(i + 1)
    else if (!settled || usedBy(i)) named.push(`${found.labels[i] ?? 'the thing'} (${i + 1})`)
    else unused.push(i + 1)
  })
  const parts: string[] = []
  if (named.length > 0) parts.push(`Found: ${named.join(', ')}`)
  if (unused.length > 0)
    parts.push(
      `the area found at ${unused.length === 1 ? 'arrow' : 'arrows'} ${listing(unused)} wasn’t gone by (it didn’t fit the arrow, or what it held stayed as it was)`,
    )
  if (missing.length > 0) parts.push(`nothing found at ${missing.length === 1 ? 'arrow' : 'arrows'} ${listing(missing)}`)
  if (found.faces.length > 0) {
    // An arrow pointing into a face's area still edits what it points at there
    const into = turn.marks.some((m) =>
      found.faces.some((f) => m.x >= f.x0 && m.x <= f.x1 && m.y >= f.y0 && m.y <= f.y1),
    )
    parts.push(
      `${found.faces.length} ${found.faces.length === 1 ? 'face' : 'faces'} guarded` +
        (into ? ' (an arrow points into one: only what it points at changes there)' : ''),
    )
  } else if (named.length > 0) {
    // (with none reported, nothing guards a face that lies in a found area)
    parts.push('no face reported — if there is one near the thing, check it')
  }
  const text = parts.join(' · ')
  const sentence = text.charAt(0).toUpperCase() + text.slice(1)
  return named.length > 0 || found.faces.length > 0 ? `${sentence}. Hold “what changed” to see where.` : `${sentence}.`
}

// A share under 1, as a percentage (never rounded up to "100%")
function percent(share: number): string {
  return `${Math.min(99, Math.max(1, Math.round(share * 100)))}%`
}

// 1 · 1 and 2 · 1, 2 and 3
function listing(items: number[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

function versionLabel(v: EditVersion): string {
  return v.number === 0 ? 'Original' : `Version ${v.number}`
}

function editPrompt(session: EditSession, v: EditVersion): string {
  const turn = session.turns.find((t) => t.id === v.turnId)
  return turn ? summarizeEdit(turn.prompt, turn.marks) : ''
}

type Peek = null | 'before' | 'whole' | 'area'

// The picture the stage shows: the one asked for once the browser has it
// decoded, the one before it until then (see where it is used). The same
// picture under another view — the tint over it, say — needs no wait.
function useOnStage(src: string, peek: Peek, versionId: string): { src: string; peek: Peek; versionId: string } {
  const [shown, setShown] = useState({ src, peek, versionId })
  useEffect(() => {
    let live = true
    const swap = () => {
      if (!live) return
      setShown((was) =>
        was.src === src && was.peek === peek && was.versionId === versionId ? was : { src, peek, versionId },
      )
    }
    const next = new Image()
    next.src = src
    if (typeof next.decode === 'function') next.decode().then(swap, swap)
    else swap()
    return () => {
      live = false
    }
  }, [src, peek, versionId])
  return shown.src === src ? { src, peek, versionId } : shown
}
