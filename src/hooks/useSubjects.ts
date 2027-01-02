import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react'
import type { PromptWorkspace } from '../types'
import { useWorkspaceApi } from './usePromptWorkspace'
import { forgetStoredReferences, rememberStoredReferences } from '../lib/refStore'
import {
  MAIN_SUBJECT,
  cleanName,
  copyWorkspace,
  emptySubjectData,
  forgetSubject,
  isSubjectEntry,
  loadActiveSubject,
  loadRemovedSubjects,
  loadSubjectData,
  loadSubjects,
  markSubjectRemoved,
  mergeSubjectLists,
  newSubjectId,
  refSlot,
  saveActiveSubject,
  saveSubject,
  saveSubjectPrompt,
  saveSubjectWorkspace,
  subjectsForFile,
  tidyRemovedSubjects,
  type FileSubjects,
  type Subject,
  type SubjectData,
} from '../lib/subjects'

interface State {
  list: Subject[]
  activeId: string
  data: Record<string, SubjectData>
  // Subjects that were deleted (the settings file carries them on)
  removed: string[]
}

function loadState(): State {
  tidyRemovedSubjects()
  const list = loadSubjects()
  return {
    list,
    activeId: loadActiveSubject(list),
    data: Object.fromEntries(list.map(({ id }) => [id, loadSubjectData(id)])),
    removed: loadRemovedSubjects(),
  }
}

// What a name is refused for — or null
function nameProblem(name: string, list: Subject[], except?: string): string | null {
  if (!name) return 'Give it a name.'
  const taken = list.some((s) => s.id !== except && s.name.toLowerCase() === name.toLowerCase())
  return taken ? `There is a subject called “${name}” already.` : null
}

// The subjects (see lib/subjects.ts): the list, which one the page is on,
// and each one's prompt — all held here, so that switching is instant and
// every change is written under the subject it was made for.
export function useSubjects() {
  const [state, setState] = useState<State>(loadState)
  const active = state.list.find((s) => s.id === state.activeId) ?? state.list[0]
  const activeId = active.id

  // --- writing -------------------------------------------------------------
  // What is known to be stored, per entry. The first subject's modules are
  // written once on opening, as they always were; the others only when changed.
  const [stored] = useState(() => {
    const known = new Map<string, string>()
    for (const { id } of state.list) {
      if (id === MAIN_SUBJECT) continue
      known.set(`w:${id}`, JSON.stringify(state.data[id].workspace))
      known.set(`p:${id}`, state.data[id].prompt)
    }
    return known
  })
  const saveTimer = useRef<number | undefined>(undefined)
  useEffect(() => {
    const write = () => {
      for (const { id } of state.list) {
        const data = state.data[id]
        if (!data) continue
        const workspace = JSON.stringify(data.workspace)
        if (stored.get(`w:${id}`) !== workspace) {
          saveSubjectWorkspace(id, data.workspace)
          stored.set(`w:${id}`, workspace)
        }
        if (id !== MAIN_SUBJECT && stored.get(`p:${id}`) !== data.prompt) {
          saveSubjectPrompt(id, data.prompt)
          stored.set(`p:${id}`, data.prompt)
        }
      }
    }
    clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(write, 500)
    return () => clearTimeout(saveTimer.current)
  }, [state.list, state.data, stored])

  // --- the subject the page is on -----------------------------------------
  const setWorkspace = useCallback(
    (action: SetStateAction<PromptWorkspace>) =>
      setState((prev) => {
        const id = prev.list.some((s) => s.id === prev.activeId) ? prev.activeId : prev.list[0].id
        const current = prev.data[id] ?? emptySubjectData()
        const workspace = typeof action === 'function' ? action(current.workspace) : action
        return workspace === current.workspace
          ? prev
          : { ...prev, data: { ...prev.data, [id]: { ...current, workspace } } }
      }),
    [],
  )
  const workspaceApi = useWorkspaceApi((state.data[activeId] ?? emptySubjectData()).workspace, setWorkspace)

  // (the plain prompt of every subject but the first, whose is the settings')
  const prompt = state.data[activeId]?.prompt ?? ''
  const setPrompt = useCallback(
    (value: string) =>
      setState((prev) => {
        if (!prev.list.some((s) => s.id === prev.activeId)) return prev
        const current = prev.data[prev.activeId] ?? emptySubjectData()
        return { ...prev, data: { ...prev.data, [prev.activeId]: { ...current, prompt: value } } }
      }),
    [],
  )

  // --- the list -------------------------------------------------------------
  // (each subject has an entry of its own, written as it is made or renamed:
  // nothing here writes over what another tab or device made)
  const select = (id: string) => {
    if (id === activeId || !state.list.some((s) => s.id === id)) return
    saveActiveSubject(id)
    setState((prev) => ({ ...prev, activeId: id }))
  }

  // A new subject: empty, or with a copy of the prompt of the one the page is
  // on (`copyPrompt`: that subject's plain prompt, where it is not held here).
  // Returns what is wrong with the name, or null when the subject was made.
  const create = (rawName: string, copy: boolean, copyPrompt = ''): string | null => {
    const name = cleanName(rawName)
    const problem = nameProblem(name, state.list)
    if (problem) return problem
    const id = newSubjectId()
    const from = state.data[activeId]
    const data: SubjectData =
      copy && from
        ? { workspace: copyWorkspace(from.workspace), prompt: activeId === MAIN_SUBJECT ? copyPrompt : from.prompt }
        : emptySubjectData()
    const subject: Subject = { id, name, created: Date.now() }
    // (written at once: a new subject is no keystroke)
    saveSubject(subject)
    saveSubjectWorkspace(id, data.workspace)
    saveSubjectPrompt(id, data.prompt)
    stored.set(`w:${id}`, JSON.stringify(data.workspace))
    stored.set(`p:${id}`, data.prompt)
    saveActiveSubject(id)
    setState((prev) => ({ ...prev, list: [...prev.list, subject], activeId: id, data: { ...prev.data, [id]: data } }))
    return null
  }

  const rename = (id: string, rawName: string): string | null => {
    const name = cleanName(rawName)
    const subject = state.list.find((s) => s.id === id)
    if (!subject) return 'That subject is no longer there.'
    if (name === subject.name) return null
    const problem = nameProblem(name, state.list, id)
    if (problem) return problem
    saveSubject({ ...subject, name })
    setState((prev) => ({ ...prev, list: prev.list.map((s) => (s.id === id ? { ...s, name } : s)) }))
    return null
  }

  // (the first subject stays: it is where everything from before is kept)
  const remove = (id: string) => {
    if (id === MAIN_SUBJECT || !state.list.some((s) => s.id === id)) return
    forgetSubject(id)
    stored.delete(`w:${id}`)
    stored.delete(`p:${id}`)
    if (state.activeId === id) saveActiveSubject(MAIN_SUBJECT)
    setState((prev) => without(prev, [id]))
  }

  // (the state as it is, for what happens outside a render)
  const latest = useRef(state)
  useEffect(() => {
    latest.current = state
  }, [state])

  // How often this tab took in what another tab stored: that is no edit made
  // here, and the settings file is the other tab's to write
  const [takenIn, setTakenIn] = useState(0)

  // Another tab of this browser made, renamed or deleted a subject, or wrote
  // one's prompt: this one takes the list as it now is, and the prompt of
  // every subject it has no unsaved changes of its own to. (A subject that is
  // gone is no longer written to from here.)
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.storageArea !== localStorage || !isSubjectEntry(e.key)) return
      const list = loadSubjects()
      const removed = loadRemovedSubjects()
      // What this tab holds unchanged since it was last stored is taken anew
      // from what is stored now; what it has unsaved changes to stays its own
      const fresh: Record<string, SubjectData> = {}
      for (const { id } of list) {
        // (the first subject's prompt is where it always was, and is not re-read)
        if (id === MAIN_SUBJECT) continue
        rememberStoredReferences(refSlot(id))
        const held = latest.current.data[id]
        if (held && (stored.get(`w:${id}`) !== JSON.stringify(held.workspace) || stored.get(`p:${id}`) !== held.prompt)) {
          continue
        }
        const now = loadSubjectData(id)
        const workspace = JSON.stringify(now.workspace)
        if (held && stored.get(`w:${id}`) === workspace && stored.get(`p:${id}`) === now.prompt) continue
        fresh[id] = now
        stored.set(`w:${id}`, workspace)
        stored.set(`p:${id}`, now.prompt)
      }
      for (const { id } of latest.current.list) {
        if (!list.some((now) => now.id === id)) forgetStoredReferences(refSlot(id), false)
      }
      setState((prev) => {
        const gone = prev.list.filter((s) => !list.some((now) => now.id === s.id)).map((s) => s.id)
        const next = without(prev, gone)
        return { ...next, list, data: { ...next.data, ...fresh }, removed }
      })
      setTakenIn((n) => n + 1)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [stored])

  // --- the settings file ----------------------------------------------------
  const mainWorkspace = (state.data[MAIN_SUBJECT] ?? emptySubjectData()).workspace
  const fileSubjects = useMemo(
    () => subjectsForFile(state.list, state.data, state.removed),
    [state.list, state.data, state.removed],
  )

  // What a settings file holds is taken over: the first subject's modules
  // always, and — from a file that knows of subjects — its subjects with
  // their prompts. A subject only this browser has is kept (its reference
  // photos are in no file), unless the file says that it was deleted.
  const adopt = useCallback(
    (workspace: PromptWorkspace, subjects: FileSubjects | undefined) => {
      const prev = latest.current
      const data: Record<string, SubjectData> = {
        ...prev.data,
        [MAIN_SUBJECT]: { ...(prev.data[MAIN_SUBJECT] ?? emptySubjectData()), workspace },
      }
      if (!subjects) {
        setState({ ...prev, data })
        return
      }
      const list = mergeSubjectLists(subjects, prev.list)
      const gone = prev.list.filter((s) => !list.some((now) => now.id === s.id)).map((s) => s.id)
      for (const id of gone) {
        forgetSubject(id)
        stored.delete(`w:${id}`)
        stored.delete(`p:${id}`)
        delete data[id]
      }
      for (const subject of list) {
        const before = prev.list.find((s) => s.id === subject.id)
        // (the first subject has an entry only once it has another name)
        if (before ? before.name !== subject.name || before.created !== subject.created : true) saveSubject(subject)
        if (subjects.others[subject.id]) data[subject.id] = subjects.others[subject.id]
        else if (!data[subject.id]) data[subject.id] = emptySubjectData()
      }
      // (a deletion the file knows of is passed on, also where the subject never was)
      const removed = [...new Set([...prev.removed, ...gone, ...(subjects.removed ?? [])])]
        .filter((id) => !list.some((s) => s.id === id))
        .sort()
      for (const id of removed) if (!prev.removed.includes(id) && !gone.includes(id)) markSubjectRemoved(id)
      const activeId = list.some((s) => s.id === prev.activeId) ? prev.activeId : MAIN_SUBJECT
      if (activeId !== prev.activeId) saveActiveSubject(activeId)
      setState({ list, activeId, data, removed })
    },
    [stored],
  )

  return {
    subjects: state.list,
    active,
    isMain: activeId === MAIN_SUBJECT,
    // (where the page keeps this subject's reference photos)
    refSlot: refSlot(activeId),
    workspaceApi,
    prompt,
    setPrompt,
    select,
    create,
    rename,
    remove,
    mainWorkspace,
    fileSubjects,
    takenIn,
    adopt,
  }
}

// The state without these subjects (the page moves to the first one if it was on one of them)
function without(prev: State, ids: string[]): State {
  if (ids.length === 0) return prev
  const data = { ...prev.data }
  for (const id of ids) delete data[id]
  return {
    list: prev.list.filter((s) => !ids.includes(s.id)),
    activeId: ids.includes(prev.activeId) ? MAIN_SUBJECT : prev.activeId,
    data,
    removed: [...new Set([...prev.removed, ...ids])].sort(),
  }
}
