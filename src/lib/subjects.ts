import type { PromptModule, PromptWorkspace } from '../types'
import { defaultWorkspace, loadPromptWorkspace, savePromptWorkspace } from './storage'
import { saveStoredReferences } from './refStore'

// Subjects: who the pictures are of. Each has its own prompt — the modules,
// with their variants, and the plain prompt — and its own reference photos;
// everything else (model, sizes, keys, the gallery) is shared.
//
// The first subject is what the app held before there were subjects, and it
// stays where that was kept: the modules under "nbr.promptModules.v1", the
// plain prompt in the settings, the photos in the slot "generator". So
// nothing had to be moved, and a settings file from before still fits. The
// others have entries of their own, named after their id.

export interface Subject {
  id: string
  name: string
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
}

export const MAIN_SUBJECT = 'main'
const MAIN_NAME = 'Abigail'
export const MAX_SUBJECT_NAME = 40

const LIST_KEY = 'nbr.subjects.v1'
// Which subject this browser is on. Not "nbr.…": it does not follow the user
// to other devices (cloud.ts mirrors those entries).
const ACTIVE_KEY = 'nbrdevice.subject.active.v1'

const workspaceKey = (id: string) => (id === MAIN_SUBJECT ? undefined : `nbr.subject.${id}.promptModules.v1`)
const promptKey = (id: string) => `nbr.subject.${id}.prompt.v1`
// The reference-photo slot (refStore.ts; the cloud's names for slots take letters, digits, "_" and "-")
export const LIST_STORAGE_KEY = LIST_KEY
export const refSlot = (id: string) => (id === MAIN_SUBJECT ? 'generator' : `generator_${id}`)

// Ids are short and made of hex digits: they go into storage names
export function newSubjectId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}
const isId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9]{1,16}$/.test(value)

export const cleanName = (name: string) => name.replace(/\s+/g, ' ').trim().slice(0, MAX_SUBJECT_NAME)

// A list as it may be used: known shapes only, no id twice, the first subject in it
export function normalizeSubjects(raw: unknown): Subject[] {
  const rows = Array.isArray(raw) ? raw : []
  const seen = new Set<string>()
  const list: Subject[] = []
  for (const row of rows as { id?: unknown; name?: unknown }[]) {
    if (!row || !isId(row.id) || seen.has(row.id)) continue
    seen.add(row.id)
    list.push({
      id: row.id,
      name: (typeof row.name === 'string' && cleanName(row.name)) || 'Subject',
    })
  }
  if (!seen.has(MAIN_SUBJECT)) list.unshift({ id: MAIN_SUBJECT, name: MAIN_NAME })
  return list
}

export function loadSubjects(): Subject[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(LIST_KEY) ?? 'null') as {
      subjects?: unknown
    } | null
    return normalizeSubjects(parsed?.subjects)
  } catch {
    return normalizeSubjects(null)
  }
}

export function saveSubjects(list: Subject[]): void {
  try {
    localStorage.setItem(LIST_KEY, JSON.stringify({ subjects: list }))
  } catch {
    // storage full or unavailable — the list just won't persist
  }
}

// Nothing but the first subject under its first name: what every browser
// had before there were subjects. Not written anywhere until that changes.
export const isUntouched = (list: Subject[]) =>
  list.length === 1 && list[0].id === MAIN_SUBJECT && list[0].name === MAIN_NAME

export function loadActiveSubject(list: Subject[]): string {
  try {
    const id = localStorage.getItem(ACTIVE_KEY)
    if (id && list.some((s) => s.id === id)) return id
  } catch {
    // (storage unavailable)
  }
  return list[0].id
}

export function saveActiveSubject(id: string): void {
  try {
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
  if (id === MAIN_SUBJECT) return
  try {
    localStorage.setItem(promptKey(id), prompt)
  } catch {
    // (storage full or unavailable)
  }
}

// Takes a subject's entries away — and its reference photos
export function forgetSubject(id: string): void {
  if (id === MAIN_SUBJECT) return
  try {
    localStorage.removeItem(workspaceKey(id)!)
    localStorage.removeItem(promptKey(id))
  } catch {
    // (storage unavailable)
  }
  void saveStoredReferences(refSlot(id), [])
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
        variants: module.variants.map((variant) => ({
          ...variant,
          id: ids.get(variant.id)!,
        })),
        activeVariantId: module.activeVariantId ? (ids.get(module.activeVariantId) ?? null) : null,
      }
    }),
  }
}

export const emptySubjectData = (): SubjectData => ({
  workspace: defaultWorkspace(),
  prompt: '',
})

// --- for the settings file and the cloud's import ------------------------

// The subjects as a file carries them — or nothing, while there is only the
// first one under its first name (the file is then what it always was)
export function subjectsForFile(list: Subject[], data: Record<string, SubjectData>): FileSubjects | undefined {
  if (isUntouched(list)) return undefined
  const others: Record<string, SubjectData> = {}
  for (const { id } of list) if (id !== MAIN_SUBJECT && data[id]) others[id] = data[id]
  return { list, others }
}

// … read from a file: anything not in the known shape is left out
export function parseFileSubjects(raw: unknown): FileSubjects | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const { list: rawList, others: rawOthers } = raw as {
    list?: unknown
    others?: unknown
  }
  if (!Array.isArray(rawList)) return undefined
  const list = normalizeSubjects(rawList)
  const given = rawOthers && typeof rawOthers === 'object' ? (rawOthers as Record<string, Partial<SubjectData>>) : {}
  const others: Record<string, SubjectData> = {}
  for (const { id } of list) {
    if (id === MAIN_SUBJECT) continue
    const entry = given[id]
    others[id] =
      entry && entry.workspace && Array.isArray(entry.workspace.modules)
        ? {
            workspace: entry.workspace,
            prompt: typeof entry.prompt === 'string' ? entry.prompt : '',
          }
        : emptySubjectData()
  }
  return { list, others }
}

// A file's list with, after it, the subjects only this browser has
export function mergeSubjectLists(fromFile: Subject[], here: Subject[]): Subject[] {
  return [...fromFile, ...here.filter((s) => !fromFile.some((f) => f.id === s.id))]
}

// … and as the storage entries the app itself writes (the cloud's import)
export function subjectStorageValues(subjects: FileSubjects): Record<string, string> {
  const list = mergeSubjectLists(subjects.list, loadSubjects())
  const values: Record<string, string> = {
    [LIST_KEY]: JSON.stringify({ subjects: list }),
  }
  for (const [id, data] of Object.entries(subjects.others)) {
    values[workspaceKey(id)!] = JSON.stringify(data.workspace)
    values[promptKey(id)] = data.prompt
  }
  return values
}

// Everything stored about the subjects, for a backup file
export function storedSubjectsForFile(): FileSubjects | undefined {
  const list = loadSubjects()
  return subjectsForFile(list, Object.fromEntries(list.map(({ id }) => [id, loadSubjectData(id)])))
}

// What a stored entry or photo slot of a subject is, in words (the cloud's
// banner names what is in conflict) — or null for any other entry
export function describeSubjectEntry(name: string): string | null {
  if (name === LIST_KEY) return 'the list of subjects'
  const match =
    name.match(/^nbr\.subject\.([a-z0-9]+)\.(promptModules|prompt)\.v1$/) ??
    name.match(/^refs:generator_([a-z0-9]+)()$/)
  if (!match) return null
  const who = loadSubjects().find((s) => s.id === match[1])?.name ?? 'a deleted subject'
  return `${match[2] ? 'prompts' : 'reference photos'} of ${who}`
}
