import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react'
import type { PromptWorkspace } from '../types'
import { useWorkspaceApi } from './usePromptWorkspace'
import {
  MAIN_SUBJECT,
  cleanName,
  copyWorkspace,
  emptySubjectData,
  forgetSubject,
  isUntouched,
  loadActiveSubject,
  loadSubjectData,
  loadSubjects,
  mergeSubjectLists,
  newSubjectId,
  refSlot,
  saveActiveSubject,
  saveSubjectPrompt,
  saveSubjectWorkspace,
  saveSubjects,
  subjectsForFile,
  type FileSubjects,
  type Subject,
  type SubjectData,
} from '../lib/subjects'

interface State {
  list: Subject[]
  activeId: string
  data: Record<string, SubjectData>
}

function loadState(): State {
  const list = loadSubjects()
  return {
    list,
    activeId: loadActiveSubject(list),
    data: Object.fromEntries(list.map(({ id }) => [id, loadSubjectData(id)])),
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
      const known = stored
      for (const { id } of state.list) {
        const data = state.data[id]
        if (!data) continue
        const workspace = JSON.stringify(data.workspace)
        if (known.get(`w:${id}`) !== workspace) {
          saveSubjectWorkspace(id, data.workspace)
          known.set(`w:${id}`, workspace)
        }
        if (id !== MAIN_SUBJECT && known.get(`p:${id}`) !== data.prompt) {
          saveSubjectPrompt(id, data.prompt)
          known.set(`p:${id}`, data.prompt)
        }
      }
    }
    clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(write, 500)
    return () => clearTimeout(saveTimer.current)
  }, [state.list, state.data, stored])

  // The list and the subject the page is on are written as they change (not
  // on opening: a browser that never touched them stores nothing about them)
  const setList = (list: Subject[], more: Partial<State> = {}) => {
    saveSubjects(list)
    setState((prev) => ({ ...prev, ...more, list }))
  }

  // --- the subject the page is on -----------------------------------------
  const setWorkspace = useCallback(
    (action: SetStateAction<PromptWorkspace>) =>
      setState((prev) => {
        const id = prev.list.some((s) => s.id === prev.activeId) ? prev.activeId : prev.list[0].id
        const current = prev.data[id] ?? emptySubjectData()
        const workspace = typeof action === 'function' ? action(current.workspace) : action
        return workspace === current.workspace
          ? prev
          : {
              ...prev,
              data: { ...prev.data, [id]: { ...current, workspace } },
            }
      }),
    [],
  )
  const workspaceApi = useWorkspaceApi((state.data[activeId] ?? emptySubjectData()).workspace, setWorkspace)

  // (the plain prompt of every subject but the first, whose is the settings')
  const prompt = state.data[activeId]?.prompt ?? ''
  const setPrompt = useCallback(
    (value: string) =>
      setState((prev) => {
        const current = prev.data[prev.activeId] ?? emptySubjectData()
        return {
          ...prev,
          data: {
            ...prev.data,
            [prev.activeId]: { ...current, prompt: value },
          },
        }
      }),
    [],
  )

  // --- the list -------------------------------------------------------------
  const select = (id: string) => {
    if (!state.list.some((s) => s.id === id)) return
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
        ? {
            workspace: copyWorkspace(from.workspace),
            prompt: activeId === MAIN_SUBJECT ? copyPrompt : from.prompt,
          }
        : emptySubjectData()
    // (written at once: a new subject is no keystroke)
    saveSubjectWorkspace(id, data.workspace)
    saveSubjectPrompt(id, data.prompt)
    stored.set(`w:${id}`, JSON.stringify(data.workspace))
    stored.set(`p:${id}`, data.prompt)
    saveActiveSubject(id)
    setList([...state.list, { id, name }], {
      activeId: id,
      data: { ...state.data, [id]: data },
    })
    return null
  }

  const rename = (id: string, rawName: string): string | null => {
    const name = cleanName(rawName)
    const problem = nameProblem(name, state.list, id)
    if (problem) return problem
    setList(state.list.map((s) => (s.id === id ? { ...s, name } : s)))
    return null
  }

  // (the first subject stays: it is where everything from before is kept)
  const remove = (id: string) => {
    if (id === MAIN_SUBJECT || !state.list.some((s) => s.id === id)) return
    const list = state.list.filter((s) => s.id !== id)
    const data = { ...state.data }
    delete data[id]
    forgetSubject(id)
    stored.delete(`w:${id}`)
    stored.delete(`p:${id}`)
    const nextActive = state.activeId === id ? list[0].id : state.activeId
    if (nextActive !== state.activeId) saveActiveSubject(nextActive)
    setList(list, { activeId: nextActive, data })
  }

  // --- the settings file ----------------------------------------------------
  const mainWorkspace = (state.data[MAIN_SUBJECT] ?? emptySubjectData()).workspace
  const fileSubjects = useMemo(() => subjectsForFile(state.list, state.data), [state.list, state.data])

  // What a settings file holds is taken over: the first subject's modules
  // always, and — from a file that knows of subjects — its list and the
  // prompts of the others. A subject only this browser has is kept (its
  // reference photos are in no file, so a file must not take it away).
  const latest = useRef(state)
  useEffect(() => {
    latest.current = state
  }, [state])
  const adopt = useCallback((workspace: PromptWorkspace, subjects: FileSubjects | undefined) => {
    const prev = latest.current
    const data: Record<string, SubjectData> = {
      ...prev.data,
      [MAIN_SUBJECT]: {
        ...(prev.data[MAIN_SUBJECT] ?? emptySubjectData()),
        workspace,
      },
    }
    if (!subjects) {
      setState({ ...prev, data })
      return
    }
    const list = mergeSubjectLists(subjects.list, prev.list)
    for (const [id, entry] of Object.entries(subjects.others)) data[id] = entry
    if (!isUntouched(list) || !isUntouched(prev.list)) saveSubjects(list)
    setState({ list, activeId: prev.activeId, data })
  }, [])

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
    adopt,
  }
}
