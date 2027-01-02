import type { PromptModule, PromptWorkspace } from '../types'
import { defaultWorkspace, loadPromptWorkspace, savePromptWorkspace } from './storage'
import { forgetStoredReferences, loadStoredReferences, rememberStoredReferences } from './refStore'

// Subjects: who the pictures are of. Each has its own prompt — the modules,
// with their variants, and the plain prompt — and its own reference photos;
// everything else (model, sizes, keys, the gallery) is shared.
//
// The first subject is what the app held before there were subjects, and it
// stays where that was kept: the modules under "nbr.promptModules.v1", the
// plain prompt in the settings, the photos in the slot "generator". So
// nothing had to be moved, and a settings file from before still fits. The
// others have entries of their own, named after their id.
//
// There is no stored list: every subject has one small entry of its own (its
// name and when it was made), and the list is whatever entries are there. Two
// devices — or two tabs — that each make a subject therefore never overwrite
// one another's, and a deleted subject leaves its entry behind as a mark, so
// that the deletion reaches the other devices and the settings file too.

export interface Subject {
  id: string
  name: string
  // When it was made (the order of the tabs; the first subject: 0)
  created: number
}

// What a subject holds besides its photos (`prompt`: not used for the first
// subject, whose plain prompt is the settings')
export interface SubjectData {
  workspace: PromptWorkspace
  prompt: string
}

// The subjects as a settings file carries them, beside the first one's
// modules and the settings it always carried
export interface FileSubjects {
  list: Subject[]
  others: Record<string, SubjectData>
  // Subjects that were deleted (so that the file takes them away elsewhere)
  removed?: string[]
}

export const MAIN_SUBJECT = 'main'
const MAIN_NAME = 'Abigail'
export const MAX_SUBJECT_NAME = 40

// Which subject the page is on: this tab's own choice, and — for a tab that
// has made none yet — the last one made in this browser. Not "nbr.…": it
// does not follow the user to other devices (cloud.ts mirrors those entries).
const ACTIVE_KEY = 'nbrdevice.subject.active.v1'

const ENTRY = /^nbr\.subject\.([a-z0-9]{1,16})\.(meta|promptModules|prompt)\.v1$/
const metaKey = (id: string) => `nbr.subject.${id}.meta.v1`
const workspaceKey = (id: string) => (id === MAIN_SUBJECT ? undefined : `nbr.subject.${id}.promptModules.v1`)
const promptKey = (id: string) => `nbr.subject.${id}.prompt.v1`
// The reference-photo slot (refStore.ts; the cloud's names for slots take letters, digits, "_" and "-")
export const refSlot = (id: string) => (id === MAIN_SUBJECT ? 'generator' : `generator_${id}`)
// Whether a change to this storage entry is one to the subjects (another tab's, say)
export const isSubjectEntry = (name: string | null) => name !== null && ENTRY.test(name)

// Ids are short and made of hex digits: they go into storage names
export function newSubjectId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}
const isId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9]{1,16}$/.test(value)

export const cleanName = (name: string) => name.replace(/\s+/g, ' ').trim().slice(0, MAX_SUBJECT_NAME)

const inOrder = (list: Subject[]) =>
  [...list].sort((a, b) =>
    a.id === MAIN_SUBJECT ? -1 : b.id === MAIN_SUBJECT ? 1 : a.created - b.created || a.id.localeCompare(b.id),
  )

// A list as it may be used: known shapes only, no id twice, the first subject first
export function normalizeSubjects(raw: unknown): Subject[] {
  const rows = Array.isArray(raw) ? raw : []
  const seen = new Set<string>()
  const list: Subject[] = []
  rows.forEach((row: { id?: unknown; name?: unknown; created?: unknown } | null, index) => {
    if (!row || !isId(row.id) || seen.has(row.id)) return
    seen.add(row.id)
    list.push({
      id: row.id,
      name: (typeof row.name === 'string' && cleanName(row.name)) || 'Subject',
      // (a list without times keeps the order it came in)
      created: row.id === MAIN_SUBJECT ? 0 : typeof row.created === 'number' && row.created > 0 ? row.created : index + 1,
    })
  })
  if (!seen.has(MAIN_SUBJECT)) list.push({ id: MAIN_SUBJECT, name: MAIN_NAME, created: 0 })
  return inOrder(list)
}

// What the entries of the subjects say: who is there, and who was deleted
function readEntries(): { list: Subject[]; removed: string[] } {
  const rows: unknown[] = []
  const removed: string[] = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const match = (localStorage.key(i) ?? '').match(ENTRY)
      if (!match || match[2] !== 'meta') continue
      try {
        const meta = JSON.parse(localStorage.getItem(metaKey(match[1])) ?? 'null') as {
          name?: unknown
          created?: unknown
          removed?: unknown
        } | null
        if (!meta) continue
        if (meta.removed) {
          if (match[1] !== MAIN_SUBJECT) removed.push(match[1])
        } else {
          rows.push({ id: match[1], name: meta.name, created: meta.created })
        }
      } catch {
        // (not an entry of this app's making)
      }
    }
  } catch {
    // (storage unavailable)
  }
  return { list: normalizeSubjects(rows), removed: removed.sort() }
}

export const loadSubjects = (): Subject[] => readEntries().list
export const loadRemovedSubjects = (): string[] => readEntries().removed

function write(name: string, value: string): void {
  try {
    localStorage.setItem(name, value)
  } catch {
    // storage full or unavailable — it just won't persist
  }
}

// A subject's own entry: its name and when it was made
export function saveSubject(subject: Subject): void {
  // (one that was deleted while this page was open and is back keeps its photos again)
  rememberStoredReferences(refSlot(subject.id))
  write(metaKey(subject.id), JSON.stringify({ name: subject.name, created: subject.created }))
}

// Nothing but the first subject under its first name: what every browser
// had before there were subjects. Not written anywhere until that changes.
export const isUntouched = (list: Subject[]) =>
  list.length === 1 && list[0].id === MAIN_SUBJECT && list[0].name === MAIN_NAME

export function loadActiveSubject(list: Subject[]): string {
  try {
    const id = sessionStorage.getItem(ACTIVE_KEY) ?? localStorage.getItem(ACTIVE_KEY)
    if (id && list.some((s) => s.id === id)) return id
  } catch {
    // (storage unavailable)
  }
  return list[0].id
}

export function saveActiveSubject(id: string): void {
  try {
    sessionStorage.setItem(ACTIVE_KEY, id)
    localStorage.setItem(ACTIVE_KEY, id)
  } catch {
    // (storage unavailable)
  }
}

export function loadSubjectData(id: string): SubjectData {
  let prompt = ''
  if (id !== MAIN_SUBJECT) {
    try {
      prompt = localStorage.getItem(promptKey(id)) ?? ''
    } catch {
      // (storage unavailable)
    }
  }
  return { workspace: loadPromptWorkspace(workspaceKey(id)), prompt }
}

export function saveSubjectWorkspace(id: string, workspace: PromptWorkspace): void {
  savePromptWorkspace(workspace, workspaceKey(id))
}

export function saveSubjectPrompt(id: string, prompt: string): void {
  if (id !== MAIN_SUBJECT) write(promptKey(id), prompt)
}

// The mark that a subject was deleted (all there is to do for one that this
// browser never had)
export function markSubjectRemoved(id: string): void {
  if (id !== MAIN_SUBJECT) write(metaKey(id), JSON.stringify({ removed: Date.now() }))
}

// Takes a subject away — its prompt and its reference photos — and leaves the
// mark that it was deleted
export function forgetSubject(id: string): void {
  if (id === MAIN_SUBJECT) return
  markSubjectRemoved(id)
  try {
    localStorage.removeItem(workspaceKey(id)!)
    localStorage.removeItem(promptKey(id))
  } catch {
    // (storage unavailable)
  }
  forgetStoredReferences(refSlot(id))
}

// A subject deleted elsewhere (another device, through the cloud; a settings
// file) may still have a prompt or photos here: they go as well. Run once,
// when the page opens.
export function tidyRemovedSubjects(): void {
  for (const id of loadRemovedSubjects()) {
    try {
      if (localStorage.getItem(workspaceKey(id)!) !== null) localStorage.removeItem(workspaceKey(id)!)
      if (localStorage.getItem(promptKey(id)) !== null) localStorage.removeItem(promptKey(id))
    } catch {
      // (storage unavailable)
    }
    void loadStoredReferences(refSlot(id)).then((refs) => {
      if (refs.length > 0) forgetStoredReferences(refSlot(id))
    })
  }
}

// A prompt to start a new subject from: the same modules and variants, as
// entries of their own
export function copyWorkspace(workspace: PromptWorkspace): PromptWorkspace {
  return {
    mode: workspace.mode,
    modules: workspace.modules.map((module): PromptModule => {
      const ids = new Map(module.variants.map((variant) => [variant.id, crypto.randomUUID()]))
      return {
        ...module,
        id: crypto.randomUUID(),
        variants: module.variants.map((variant) => ({ ...variant, id: ids.get(variant.id)! })),
        activeVariantId: module.activeVariantId ? (ids.get(module.activeVariantId) ?? null) : null,
      }
    }),
  }
}

export const emptySubjectData = (): SubjectData => ({ workspace: defaultWorkspace(), prompt: '' })

// --- for the settings file and the cloud's import ------------------------

// The subjects as a file carries them — or nothing, while there is only the
// first one under its first name and none was ever deleted (the file is then
// what it always was)
export function subjectsForFile(
  list: Subject[],
  data: Record<string, SubjectData>,
  removed: string[],
): FileSubjects | undefined {
  if (isUntouched(list) && removed.length === 0) return undefined
  const others: Record<string, SubjectData> = {}
  for (const { id } of list) if (id !== MAIN_SUBJECT && data[id]) others[id] = data[id]
  return { list, others, ...(removed.length > 0 ? { removed } : {}) }
}

// … read from a file: anything not in the known shape is left out
export function parseFileSubjects(raw: unknown): FileSubjects | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const { list: rawList, others: rawOthers, removed: rawRemoved } = raw as Record<string, unknown>
  if (!Array.isArray(rawList)) return undefined
  const list = normalizeSubjects(rawList)
  const given = rawOthers && typeof rawOthers === 'object' ? (rawOthers as Record<string, Partial<SubjectData>>) : {}
  const others: Record<string, SubjectData> = {}
  for (const { id } of list) {
    if (id === MAIN_SUBJECT) continue
    const entry = given[id]
    // (a listed subject without a prompt in the file: the file says nothing
    // about its prompt, and what the browser has of it stays)
    if (entry && entry.workspace && Array.isArray(entry.workspace.modules)) {
      others[id] = { workspace: entry.workspace, prompt: typeof entry.prompt === 'string' ? entry.prompt : '' }
    }
  }
  const removed = (Array.isArray(rawRemoved) ? rawRemoved : []).filter(
    (id): id is string => isId(id) && id !== MAIN_SUBJECT && !list.some((s) => s.id === id),
  )
  return { list, others, ...(removed.length > 0 ? { removed } : {}) }
}

// A file's subjects with, after them, the ones only this browser has (their
// reference photos are in no file, so a file does not take them away —
// unless it says that they were deleted)
export function mergeSubjectLists(file: FileSubjects, here: Subject[]): Subject[] {
  const gone = new Set(file.removed ?? [])
  return inOrder([...file.list, ...here.filter((s) => !gone.has(s.id) && !file.list.some((f) => f.id === s.id))])
}

// … and as the storage entries the app itself writes (the cloud's import)
export function subjectStorageValues(subjects: FileSubjects): Record<string, string> {
  const values: Record<string, string> = {}
  for (const subject of subjects.list) {
    // (the first subject has an entry only once it was renamed)
    if (subject.id !== MAIN_SUBJECT || subject.name !== MAIN_NAME || loadSubjects()[0].name !== MAIN_NAME) {
      values[metaKey(subject.id)] = JSON.stringify({ name: subject.name, created: subject.created })
    }
  }
  for (const [id, data] of Object.entries(subjects.others)) {
    values[workspaceKey(id)!] = JSON.stringify(data.workspace)
    values[promptKey(id)] = data.prompt
  }
  // (what is left of a deleted one here is cleared the next time the page opens)
  for (const id of subjects.removed ?? []) values[metaKey(id)] = JSON.stringify({ removed: Date.now() })
  return values
}

// Everything stored about the subjects, for a backup file
export function storedSubjectsForFile(): FileSubjects | undefined {
  const { list, removed } = readEntries()
  return subjectsForFile(list, Object.fromEntries(list.map(({ id }) => [id, loadSubjectData(id)])), removed)
}

// Is this what a subject's entry holds once the subject was deleted?
export function isRemovedEntry(value: string | null | undefined): boolean {
  if (!value) return false
  try {
    return Boolean((JSON.parse(value) as { removed?: unknown } | null)?.removed)
  } catch {
    return false
  }
}

// Every synced value that is one subject's (the first subject's are not a
// unit: they are where they always were) — or null for any other name, the
// subject's entry first and its photo list last. Where one device deleted a
// subject and another changed it, the cloud settles that for all of them at
// once, so that a subject is never left alive without its prompt, or the
// other way round.
export function subjectValueNames(name: string): string[] | null {
  const id = name.match(ENTRY)?.[1] ?? name.match(/^refs:generator_([a-z0-9]{1,16})$/)?.[1]
  if (!id || id === MAIN_SUBJECT) return null
  return [metaKey(id), workspaceKey(id)!, promptKey(id), `refs:${refSlot(id)}`]
}

// What a stored entry or photo slot of a subject is, in words (the cloud's
// banner names what is in conflict) — or null for any other entry
export function describeSubjectEntry(name: string): string | null {
  const entry = name.match(ENTRY)
  const slot = name.match(/^refs:generator_([a-z0-9]{1,16})$/)
  const id = entry?.[1] ?? slot?.[1]
  if (!id) return null
  const who = loadSubjects().find((s) => s.id === id)?.name
  if (!who) return 'a subject deleted on this device'
  return slot ? `reference photos of ${who}` : entry![2] === 'meta' ? `the subject ${who}` : `prompts of ${who}`
}

// A subject's name as a part of a file name ("Gwen Stacy" → "gwen-stacy")
export function fileTag(name: string | undefined): string {
  if (name === undefined) return 'abigail'
  const tag = name
    .normalize('NFC')
    .toLowerCase()
    .normalize('NFC')
    // (a mark counts with the letter before it; one after a sign, or at the
    // start, goes with the signs: the invisible part of "❤️", say — and the
    // parts that only say how a sign is drawn go in any case)
    .replace(/[\uFE00-\uFE0F\u20E3]/g, '')
    .replace(/(?:[^\p{L}\p{N}\p{M}]+\p{M}*)+|^\p{M}+/gu, '-')
    .replace(/^-+|-+$/g, '')
  // (a name of signs only: not to be taken for another subject's)
  return tag || 'subject'
}
