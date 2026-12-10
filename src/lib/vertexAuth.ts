import { useSyncExternalStore } from 'react'
import { canSignIn, getGoogleAccess } from './googleAccess'

// Signing in with Google for Vertex AI (Google Identity Services, the
// "token model": a popup hands this page a short-lived access token).
//
// The token is kept in this module's memory and nowhere else — not in
// localStorage, sessionStorage or IndexedDB, not in anything that is synced,
// not in the address. Closing or reloading the tab forgets it.
//
// A token lasts about an hour and a browser gets no way to renew it quietly:
// a new one means asking Google again, through a popup that closes by itself
// when access was granted before. A browser may refuse to open a popup that
// no click asked for. So whoever needs a token calls getAccessToken, which
//   - hands out the current one while it has a few minutes left,
//   - otherwise asks for a new one (one sign-in, however many are asking),
//   - and, when that can't be done without a click, waits: the state says a
//     sign-in is needed, the page shows a button, and the wait ends when a
//     token has arrived — or when the caller's run is stopped.
// Google's script is only loaded once Vertex AI is actually used.

const SCRIPT_URL = 'https://accounts.google.com/gsi/client'
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform'
// A token is handed out while it has at least this long left
const MARGIN_MS = 5 * 60 * 1000
// A sign-in no click asked for that has not answered after this long is
// taken for one that needs a click (its answer still counts if it comes)
const QUIET_PATIENCE_MS = 20_000
// How long "Sign out" waits for Google to confirm before it is done anyway
const REVOKE_PATIENCE_MS = 5000

// The parts of Google's script that are used
interface TokenResponse {
  access_token?: string
  expires_in?: number | string
  error?: string
  error_description?: string
}
interface TokenClient {
  requestAccessToken(overrides?: { prompt?: string; login_hint?: string }): void
}
interface GoogleOauth2 {
  initTokenClient(config: {
    client_id: string
    scope: string
    callback: (response: TokenResponse) => void
    error_callback?: (error: { type?: string; message?: string }) => void
  }): TokenClient
  revoke(token: string, done?: () => void): void
}
type GoogleWindow = Window & { google?: { accounts?: { oauth2?: GoogleOauth2 } } }

export interface SignInState {
  // 'needed': a token can only be had with a click (the last one ran out, or
  // the browser would not open the window by itself). 'error': the sign-in
  // failed for another reason. Both come with `message`.
  status: 'signed-out' | 'signing-in' | 'signed-in' | 'needed' | 'error'
  // When the current token runs out (signed in only)
  expiresAt: number | null
  message: string | null
  // Requests are held up until someone signs in
  waiting: boolean
}

let state: SignInState = { status: 'signed-out', expiresAt: null, message: null, waiting: false }
const listeners = new Set<() => void>()

function setState(patch: Partial<SignInState>): void {
  state = { ...state, ...patch }
  listeners.forEach((listener) => listener())
}

export function useSignIn(): SignInState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => state,
  )
}

// Why a sign-in did not give a token. `needsClick`: nothing is wrong, it
// just takes the user (shown as "sign-in needed"); otherwise an error.
class SignInProblem extends Error {
  needsClick: boolean
  // Another sign-in took this one's place: nothing to report
  replaced: boolean
  constructor(message: string, needsClick: boolean, replaced = false) {
    super(message)
    this.needsClick = needsClick
    this.replaced = replaced
  }
}

const BLOCKED =
  'The browser did not open Google’s sign-in window by itself. Sign in with the button — and allow pop-ups for ' +
  'this site, so that a long run can renew the sign-in on its own.'

// --- the token --------------------------------------------------------------

let token: { value: string; expiresAt: number } | null = null
let expiryTimer: number | undefined
// Whoever waits for a token that takes a click
const arrivals = new Set<(value: string) => void>()

function accept(response: TokenResponse): string {
  const value = response.access_token!
  const seconds = Number(response.expires_in)
  const expiresAt = Date.now() + (Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000
  token = { value, expiresAt }
  clearTimeout(expiryTimer)
  expiryTimer = window.setTimeout(() => {
    if (token?.value !== value) return
    token = null
    setState({
      status: 'needed',
      expiresAt: null,
      message: 'The sign-in has run out — Google signs a page in for about an hour at a time.',
    })
  }, expiresAt - Date.now())
  setState({ status: 'signed-in', expiresAt, message: null })
  const waiting = [...arrivals]
  arrivals.clear()
  waiting.forEach((resolve) => resolve(value))
  return value
}

function forget(): void {
  token = null
  clearTimeout(expiryTimer)
}

// --- Google's script --------------------------------------------------------

let script: Promise<GoogleOauth2> | null = null

function loadScript(): Promise<GoogleOauth2> {
  const ready = () => (window as GoogleWindow).google?.accounts?.oauth2
  const loaded = ready()
  if (loaded) return Promise.resolve(loaded)
  return (script ??= new Promise<GoogleOauth2>((resolve, reject) => {
    const element = document.createElement('script')
    const fail = () => {
      script = null
      element.remove()
      reject(
        new SignInProblem(
          'Google’s sign-in script could not be loaded — check the connection, or a content blocker.',
          false,
        ),
      )
    }
    element.src = SCRIPT_URL
    element.async = true
    element.onload = () => {
      const oauth2 = ready()
      if (oauth2) resolve(oauth2)
      else fail()
    }
    element.onerror = fail
    document.head.append(element)
  }))
}

// Fetches Google's script ahead of the first click on "Sign in" (a popup
// must open soon after the click that asked for it)
export function prepareSignIn(): void {
  if (canSignIn()) void loadScript().catch(() => undefined)
}

// --- one sign-in ------------------------------------------------------------

// The token client (made for one OAuth client ID) and the sign-in whose
// answer is awaited
let client: { id: string; tokens: TokenClient } | null = null
let pending: { resolve: (value: string) => void; reject: (problem: SignInProblem) => void } | null = null

function problemOf(code: string | undefined, detail: string | undefined): SignInProblem {
  if (code === 'popup_failed_to_open') return new SignInProblem(BLOCKED, true)
  if (code === 'popup_closed' || code === 'user_cancel') {
    return new SignInProblem('The sign-in window was closed before it finished.', true)
  }
  if (code === 'interaction_required' || code === 'login_required' || code === 'consent_required') {
    return new SignInProblem('Google needs you to sign in again.', true)
  }
  if (code === 'access_denied') {
    return new SignInProblem('Access was not granted in Google’s sign-in window.', false)
  }
  return new SignInProblem(`Google’s sign-in failed: ${detail || code || 'no reason given'}.`, false)
}

function tokenClient(oauth2: GoogleOauth2, clientId: string): TokenClient {
  if (client?.id !== clientId) {
    client = {
      id: clientId,
      tokens: oauth2.initTokenClient({
        client_id: clientId,
        scope: SCOPE,
        callback: (response) => {
          const awaited = pending
          pending = null
          // (a token that comes after its sign-in was given up on still counts)
          if (response.access_token) {
            const value = accept(response)
            awaited?.resolve(value)
          } else {
            awaited?.reject(problemOf(response.error, response.error_description))
          }
        },
        error_callback: (error) => {
          const awaited = pending
          pending = null
          awaited?.reject(problemOf(error.type, error.message))
        },
      }),
    }
  }
  return client.tokens
}

// Asks Google for a token. `fromClick`: a click asked for it, so a window
// may open and stay open as long as the user needs.
function ask(oauth2: GoogleOauth2, clientId: string, email: string, fromClick: boolean): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    // (a sign-in still awaited makes way: its window is this one's now)
    pending?.reject(new SignInProblem('Another sign-in was started.', true, true))
    let timer: number | undefined
    const mine = {
      resolve: (value: string) => {
        clearTimeout(timer)
        resolve(value)
      },
      reject: (problem: SignInProblem) => {
        clearTimeout(timer)
        reject(problem)
      },
    }
    pending = mine
    if (!fromClick) {
      timer = window.setTimeout(() => {
        if (pending !== mine) return
        pending = null
        reject(new SignInProblem('Google’s sign-in window did not finish by itself.', true))
      }, QUIET_PATIENCE_MS)
    }
    try {
      tokenClient(oauth2, clientId).requestAccessToken({ prompt: '', ...(email ? { login_hint: email } : {}) })
    } catch (err) {
      if (pending === mine) pending = null
      const why = err instanceof Error ? err.message : String(err)
      mine.reject(new SignInProblem(`Google’s sign-in failed: ${why}.`, false))
    }
  })
}

// The sign-in under way, shared by everyone who wants a token
let attempt: Promise<string> | null = null

async function signInOnce(fromClick: boolean): Promise<string> {
  try {
    const { clientId, email } = getGoogleAccess()
    if (!canSignIn()) throw new SignInProblem('Google’s sign-in only works on the hosted site.', false)
    if (!clientId) throw new SignInProblem('The OAuth client ID is missing — fill it in first.', false)
    setState({ status: 'signing-in', message: null })
    return await ask(await loadScript(), clientId, email, fromClick)
  } catch (err) {
    const problem =
      err instanceof SignInProblem ? err : new SignInProblem(err instanceof Error ? err.message : String(err), false)
    // (replaced by a newer sign-in: that one says how it went. And a token
    // may have arrived meanwhile, from a window that was given up on.)
    if (!problem.replaced && state.status !== 'signed-in') {
      setState({ status: problem.needsClick ? 'needed' : 'error', expiresAt: null, message: problem.message })
    }
    throw problem
  }
}

function startSignIn(fromClick: boolean): Promise<string> {
  const mine = signInOnce(fromClick)
  attempt = mine
  const over = () => {
    if (attempt === mine) attempt = null
  }
  // (also takes care of a failure nobody else is waiting for)
  mine.then(over, over)
  return mine
}

// --- what the rest of the app uses ------------------------------------------

function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work
  if (signal.aborted) return Promise.reject(new DOMException('Stopped', 'AbortError'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Stopped', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

// A token that is good for a request made now. Does not fail because a
// sign-in takes a click: it waits for the click (see above). Ends with an
// AbortError when `signal` is aborted.
export async function getAccessToken(signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new DOMException('Stopped', 'AbortError')
  if (token && token.expiresAt - Date.now() > MARGIN_MS) return token.value
  try {
    // (the newest there is, however long it lasts)
    return await untilAborted(attempt ?? startSignIn(false), signal)
  } catch (err) {
    if (signal?.aborted) throw err
  }
  let arrived: (value: string) => void = () => undefined
  const arrival = new Promise<string>((resolve) => (arrived = resolve))
  arrivals.add(arrived)
  setState({ waiting: true })
  try {
    return await untilAborted(arrival, signal)
  } finally {
    arrivals.delete(arrived)
    if (arrivals.size === 0) setState({ waiting: false })
  }
}

// The API answered that this token is not (or no longer) good
export function dropToken(value: string): void {
  if (token?.value !== value) return
  forget()
  setState({ status: 'needed', expiresAt: null, message: 'Google no longer accepted the sign-in.' })
}

// "Sign in with Google": call from a click
export function signIn(): void {
  void startSignIn(true).catch(() => undefined)
}

// Takes the page's access back at Google and forgets the token
export async function signOut(): Promise<void> {
  const value = token?.value
  forget()
  pending?.reject(new SignInProblem('Signed out.', true, true))
  pending = null
  setState({ status: 'signed-out', expiresAt: null, message: null })
  if (!value) return
  try {
    const oauth2 = await loadScript()
    await new Promise<void>((resolve) => {
      const timer = window.setTimeout(resolve, REVOKE_PATIENCE_MS)
      oauth2.revoke(value, () => {
        clearTimeout(timer)
        resolve()
      })
    })
  } catch {
    // Google could not be reached: the token is forgotten here all the same,
    // and runs out by itself within the hour
  }
}
