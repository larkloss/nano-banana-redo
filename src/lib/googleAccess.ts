import { useSyncExternalStore } from 'react'
import { getModel } from './models'

// How Google's image models are reached from this browser: with Gemini API
// keys (the default, and all there was before), or through Vertex AI in the
// user's own Google Cloud project, signed in with Google.
//
// The choice and the Vertex details belong to this browser only, like the
// API keys. The storage entry is deliberately not named "nbr.…": the cloud
// sync mirrors exactly the entries with that prefix, so this one never
// leaves the device — and it is no part of the settings that travel in a
// sync file. (The sign-in itself is not stored anywhere: see vertexAuth.ts.)
const ACCESS_KEY = 'nbrdevice.googleAccess.v1'

export interface GoogleAccess {
  mode: 'key' | 'vertex'
  // The Google Cloud project the requests are made in (and billed to)
  projectId: string
  // The "Web application" OAuth client the user created for this site
  clientId: string
  // Optional: the Google account to sign in with, so the chooser is skipped
  email: string
  // Requests at a time. Stands in for "one lane per key": Vertex has one
  // identity, so the number is simply chosen.
  lanes: 1 | 2 | 3
}

const DEFAULT_ACCESS: GoogleAccess = { mode: 'key', projectId: '', clientId: '', email: '', lanes: 1 }

function load(): GoogleAccess {
  try {
    const raw = JSON.parse(localStorage.getItem(ACCESS_KEY) ?? '{}') as Partial<GoogleAccess>
    const text = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 200) : '')
    return {
      mode: raw.mode === 'vertex' ? 'vertex' : 'key',
      projectId: text(raw.projectId),
      clientId: text(raw.clientId),
      email: text(raw.email),
      lanes: raw.lanes === 2 || raw.lanes === 3 ? raw.lanes : 1,
    }
  } catch {
    return DEFAULT_ACCESS
  }
}

let current: GoogleAccess | null = null
const listeners = new Set<() => void>()

export function getGoogleAccess(): GoogleAccess {
  return (current ??= load())
}

export function setGoogleAccess(patch: Partial<GoogleAccess>): void {
  current = { ...getGoogleAccess(), ...patch }
  try {
    localStorage.setItem(ACCESS_KEY, JSON.stringify(current))
  } catch {
    // storage full or unavailable — the choice just won't persist
  }
  listeners.forEach((listener) => listener())
}

// Told whenever the access changes — here, or in another tab of this browser
export function onGoogleAccessChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

// Another tab changed it: this one shows and uses the same from then on
// (and can't write its own, older copy back over it) — but not in the middle
// of a run. A run keeps the project and the sign-in it started with; what
// the other tab changed is taken over when the run has ended.
let runs = 0
let changedElsewhere = false

function takeOver(): void {
  changedElsewhere = false
  current = load()
  listeners.forEach((listener) => listener())
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== ACCESS_KEY && event.key !== null) return
    if (runs > 0) changedElsewhere = true
    else takeOver()
  })
}

// Call when a run through Vertex AI starts; call what it returns when the
// run has ended
export function holdGoogleAccess(): () => void {
  runs += 1
  let over = false
  return () => {
    if (over) return
    over = true
    runs -= 1
    if (runs === 0 && changedElsewhere) takeOver()
  }
}

export function useGoogleAccess(): GoogleAccess {
  return useSyncExternalStore((listener) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }, getGoogleAccess)
}

// Google's sign-in only works on a page with a web address (an "authorised
// JavaScript origin"): not on a file opened from disk
export function canSignIn(): boolean {
  return window.location.protocol === 'https:' || window.location.protocol === 'http:'
}

// The entry a Vertex run has in place of each API key (one per request at a
// time). Never sent anywhere.
const VERTEX_LANE = 'vertex'

// How a model's requests travel, and with what
export type Route =
  // With API keys: one lane per key
  | { via: 'keys'; keys: string[] }
  // Through Vertex AI: one lane per request at a time
  | { via: 'vertex'; keys: string[] }
  // Not at all: `problem` says what is missing — or nothing does, when it is
  // simply the provider's API key (callers have their own words for that)
  | { via: 'none'; problem?: string }

// `keys`: the saved API keys of the model's provider. `mock`: the page runs
// without keys or network (?mock=1), where the access makes no difference.
export function routeFor(modelId: string, access: GoogleAccess, keys: string[], mock: boolean): Route {
  const model = getModel(modelId)
  const withKeys: Route = keys.length > 0 ? { via: 'keys', keys } : mock ? { via: 'keys', keys: ['mock'] } : { via: 'none' }
  if (mock || model.provider !== 'gemini' || access.mode !== 'vertex') return withKeys
  if (!model.vertexId) {
    // Not offered through Vertex AI here: on with a Gemini key, if there is one
    if (withKeys.via === 'keys') return withKeys
    return {
      via: 'none',
      problem: `${model.label} is not available through Vertex AI in this app — it needs a Gemini API key (settings panel).`,
    }
  }
  if (!canSignIn()) {
    return {
      via: 'none',
      problem:
        'Vertex AI only works on the hosted site, not from a file opened from disk — open the site, or choose ' +
        '“Gemini API key” in the settings panel.',
    }
  }
  const missing = [!access.projectId && 'the Project ID', !access.clientId && 'the OAuth client ID'].filter(Boolean)
  if (missing.length > 0) {
    return {
      via: 'none',
      problem: `Vertex AI is chosen, but ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} missing — fill ${
        missing.length > 1 ? 'them' : 'it'
      } in in the settings panel.`,
    }
  }
  return { via: 'vertex', keys: Array.from({ length: access.lanes }, () => VERTEX_LANE) }
}

// Whether a model's requests go through Vertex AI right now (for what the
// page shows: the people settings, a line in the edit studio)
export function goesThroughVertex(modelId: string, access: GoogleAccess): boolean {
  return access.mode === 'vertex' && getModel(modelId).provider === 'gemini' && Boolean(getModel(modelId).vertexId)
}
