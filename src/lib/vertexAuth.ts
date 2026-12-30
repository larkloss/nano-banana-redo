import { useSyncExternalStore } from 'react'
import { canSignIn, getGoogleAccess, onGoogleAccessChange } from './googleAccess'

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
//   - in its last minutes still hands it out, and asks for a new one on the
//     side (once): a run goes on while there is a token that works,
//   - without one, asks for a new one (one sign-in, however many are asking),
//   - and, when that can't be done without a click, waits: the state says a
//     sign-in is needed, the page shows a button, and the wait ends when a
//     token has arrived — or when the caller's run is stopped.
// Google's script is only loaded once Vertex AI is actually used.

const SCRIPT_URL = 'https://accounts.google.com/gsi/client'
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform'
// With less than this left, a new token is asked for
const MARGIN_MS = 5 * 60 * 1000
// … and with less than this left, the old one is no longer handed out
const LEAST_LEFT_MS = 60 * 1000
// Requests held up by a sign-in for longer than this are said to be waiting
// (the banner): a renewal that goes through by itself is quicker
const HOLD_NOTICE_MS = 2500
// A sign-in no click asked for that has not answered after this long is
// taken for one that needs a click (its answer still counts if it comes)
const QUIET_PATIENCE_MS = 20_000
// How long a sign-in waits for Google's script before the page says that it is the script it waits for
const SCRIPT_PATIENCE_MS = 20_000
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
  // This tab has been signed in before (a sign-in is then needed "again")
  before: boolean
  // Signing in, and it is Google's script that is waited for: it has not loaded yet
  scriptSlow?: boolean
}

let state: SignInState = { status: 'signed-out', expiresAt: null, message: null, waiting: false, before: false }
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
  // Google's window has simply not answered yet (someone may still be
  // reading it): not a failure, the sign-in is still "under way"
  unanswered = false
  constructor(message: string, needsClick: boolean, replaced = false) {
    super(message)
    this.needsClick = needsClick
    this.replaced = replaced
  }
}

const UNANSWERED =
  'Google’s window has not answered yet. If you don’t see it, open it again with the button — and if it shows an ' +
  'error, the setup guide below says what each one means.'

// Google's window shows its own error page for a setup mistake, and tells
// this page nothing: where to look it up
const WINDOW_ERROR =
  ' If Google’s window showed an error, the setup guide in the settings panel says what each one means.'

const RAN_OUT = 'The sign-in has run out — Google signs a page in for about an hour at a time.'

const BLOCKED =
  'The browser did not open Google’s sign-in window. Sign in with the button — and allow pop-ups for this site, ' +
  'so that a long run can renew the sign-in on its own.'

// --- the token --------------------------------------------------------------

// (`clientId`: the OAuth client it was got with)
let token: { value: string; expiresAt: number; clientId: string } | null = null
// The token a new one was already asked for on the side
let renewalTriedFor: string | null = null
let expiryTimer: number | undefined
// Why a sign-in is needed, when it is (said again when a later sign-in that
// nobody clicked for is given up)
let whyNeeded: string | null = null
// Whoever waits for a token that takes a click
const arrivals = new Set<(value: string) => void>()

function accept(response: TokenResponse, clientId: string): string {
  const value = response.access_token!
  const seconds = Number(response.expires_in)
  const expiresAt = Date.now() + (Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000
  token = { value, expiresAt, clientId }
  clearTimeout(expiryTimer)
  expiryTimer = window.setTimeout(() => {
    if (token?.value !== value) return
    token = null
    whyNeeded = RAN_OUT
    setState({ status: 'needed', expiresAt: null, message: RAN_OUT })
  }, expiresAt - Date.now())
  whyNeeded = null
  sideUnanswered = false
  setState({ status: 'signed-in', expiresAt, message: null, before: true })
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
// (token clients are numbered: an answer from an earlier one — its window was
// still open when the client ID was changed — is not the awaited one)
let client: { id: string; number: number; tokens: TokenClient } | null = null
let clientNumber = 0
let pending: { resolve: (value: string) => void; reject: (problem: SignInProblem) => void } | null = null
// Whether a token from a window nobody waits for any more is still taken
// (yes after a sign-in that merely took long; no once the page signed out)
let lateTokensCount = true

// Google's window answered — closed, refused — after its sign-in was no
// longer awaited (it had taken too long): the page stops saying it is
// signing in, and says what the window said
function lateAnswer(problem: SignInProblem): void {
  if (attempt) return
  // (also when the page had stopped saying so: a renewal on the side)
  if (state.status !== 'signing-in' && !sideUnanswered) return
  sideUnanswered = false
  failed(problem)
}
// A renewal on the side went unanswered and the panel was put back to
// "signed in": what its window answers later is still said
let sideUnanswered = false

// A sign-in did not go through: said. While the sign-in from before still
// works (a renewal on the side), also that requests go on with it — so that
// pictures still arriving under "sign-in needed" are no puzzle.
function failed(problem: SignInProblem): void {
  const goesOn =
    token && token.expiresAt - Date.now() > LEAST_LEFT_MS
      ? ` Requests go on with the current sign-in until ${clock(token.expiresAt - LEAST_LEFT_MS)}, then wait for you.`
      : ''
  whyNeeded = problem.message
  setState({
    status: problem.needsClick ? 'needed' : 'error',
    expiresAt: null,
    message: `${problem.message}${goesOn}`,
  })
}

function problemOf(code: string | undefined, detail: string | undefined): SignInProblem {
  if (code === 'popup_failed_to_open') return new SignInProblem(BLOCKED, true)
  if (code === 'popup_closed' || code === 'user_cancel') {
    return new SignInProblem(`The sign-in window was closed before it finished.${WINDOW_ERROR}`, true)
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
    const number = ++clientNumber
    // The sign-in this client's answer is for, if it is still awaited
    const takeAwaited = () => {
      if (client?.number !== number) return null
      const awaited = pending
      pending = null
      return awaited
    }
    client = {
      id: clientId,
      number,
      tokens: oauth2.initTokenClient({
        client_id: clientId,
        scope: SCOPE,
        callback: (response) => {
          const current = client?.number === number
          const awaited = takeAwaited()
          if (!response.access_token) {
            const problem = problemOf(response.error, response.error_description)
            if (awaited) awaited.reject(problem)
            else if (current) lateAnswer(problem)
            return
          }
          // A token nobody may use any more — the page was signed out since
          // its window opened, the client ID is another one now, or Vertex
          // AI is no longer the access — is given straight back. Not while
          // requests are waiting for a sign-in, though: a run under way gets
          // the token it was started with a right to, and can end.
          const access = getGoogleAccess()
          const waitedFor = arrivals.size > 0 || attemptAwaited > 0
          if (
            !current ||
            access.clientId !== clientId ||
            (access.mode !== 'vertex' && !waitedFor) ||
            (!awaited && !lateTokensCount)
          ) {
            try {
              oauth2.revoke(response.access_token)
            } catch {
              // (it runs out by itself within the hour)
            }
            awaited?.reject(new SignInProblem('The sign-in was given back: the settings changed meanwhile.', true))
            return
          }
          // (a token that comes after its sign-in was given up on still counts)
          const value = accept(response, clientId)
          awaited?.resolve(value)
        },
        error_callback: (error) => {
          const current = client?.number === number
          const awaited = takeAwaited()
          const problem = problemOf(error.type, error.message)
          if (awaited) awaited.reject(problem)
          else if (current) lateAnswer(problem)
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
    lateTokensCount = true
    sideUnanswered = false
    if (!fromClick) {
      timer = window.setTimeout(() => {
        if (pending !== mine) return
        pending = null
        const problem = new SignInProblem('Google’s sign-in window has not answered yet.', true)
        problem.unanswered = true
        reject(problem)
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

// The sign-in under way, shared by everyone who wants a token — whether a
// click started it, and how many requests are waiting for it
let attempt: Promise<string> | null = null
let attemptFromClick = false
let attemptAwaited = 0
// Sign-ins are numbered; one that was given up before Google was even asked
// (its script still loading) does not ask
let signInNumber = 0
let givenUpNumber = 0

async function signInOnce(fromClick: boolean): Promise<string> {
  try {
    const { clientId, email } = getGoogleAccess()
    if (!canSignIn()) throw new SignInProblem('Google’s sign-in only works on the hosted site.', false)
    if (!clientId) throw new SignInProblem('The OAuth client ID is missing — fill it in first.', false)
    setState({ status: 'signing-in', message: null, scriptSlow: false })
    const number = ++signInNumber
    // (a script that takes long is still waited for — it may yet come, and
    // the sign-in then goes on by itself — but the page says what it waits for)
    const slow = window.setTimeout(() => {
      if (number === signInNumber && state.status === 'signing-in') setState({ scriptSlow: true })
    }, SCRIPT_PATIENCE_MS)
    let oauth2: GoogleOauth2
    try {
      oauth2 = await loadScript()
    } finally {
      window.clearTimeout(slow)
      if (state.scriptSlow) setState({ scriptSlow: false })
    }
    // (this one, or — it and a later one both given up — an earlier one)
    if (number <= givenUpNumber) throw new SignInProblem('Stopped.', true, true)
    return await ask(oauth2, clientId, email, fromClick)
  } catch (err) {
    const problem =
      err instanceof SignInProblem ? err : new SignInProblem(err instanceof Error ? err.message : String(err), false)
    // (replaced by a newer sign-in: that one says how it went. And a token
    // may have arrived meanwhile, from a window that was given up on.)
    if (problem.unanswered) {
      if (state.status === 'signing-in') {
        // With requests waiting for it, still "signing in": the window may
        // be open, with someone reading it. With none (a renewal on the
        // side, or the run has ended meanwhile), the page does not go on
        // saying so — an answer that still comes counts all the same.
        if (attemptAwaited > 0 || arrivals.size > 0) setState({ message: UNANSWERED })
        else {
          notSigningIn()
          sideUnanswered = true
        }
      }
    } else if (!problem.replaced && state.status !== 'signed-in') failed(problem)
    throw problem
  }
}

function startSignIn(fromClick: boolean): Promise<string> {
  const mine = signInOnce(fromClick)
  attempt = mine
  attemptFromClick = fromClick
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

// Requests held up by a sign-in, and said to be (`waiting`, the banner)
let held = 0

// A sign-in no click asked for, with nobody waiting for it any more (the
// run was stopped): given up, so that the next run starts its own — from
// its click, which may open a window. (If Google's window answers after
// all, the token still counts.)
function giveUpQuietSignIn(): void {
  if (!attempt || attemptFromClick || attemptAwaited > 0) return
  if (pending) {
    const awaited = pending
    pending = null
    awaited.reject(new SignInProblem('Stopped.', true, true))
  } else {
    // (Google's script is still loading: the sign-in is not to ask once it
    // has — and the next run does not wait for it, but starts its own)
    givenUpNumber = signInNumber
    attempt = null
  }
  notSigningIn()
}

// The state when no sign-in is under way after all
function notSigningIn(): void {
  if (state.status !== 'signing-in') return
  // (a token in its last minute is no longer handed out: with requests
  // waiting for a new one, the page does not call itself signed in on it)
  const signedIn =
    token !== null && (token.expiresAt - Date.now() > LEAST_LEFT_MS || (held === 0 && arrivals.size === 0))
  setState({
    status: signedIn ? 'signed-in' : state.before ? 'needed' : 'signed-out',
    expiresAt: signedIn ? token!.expiresAt : null,
    message: !signedIn && state.before ? whyNeeded : null,
  })
}

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

// A token that is good for a request made now. Does not fail because a
// sign-in takes a click: it waits for the click (see above). Ends with an
// AbortError when `signal` is aborted.
export async function getAccessToken(signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new DOMException('Stopped', 'AbortError')
  const left = token ? token.expiresAt - Date.now() : 0
  if (token && left > MARGIN_MS) return token.value
  if (token && left > LEAST_LEFT_MS) {
    // Still good: used — and a new one is asked for on the side, once. If
    // that takes a click, the panel says so while the run goes on.
    if (!attempt && renewalTriedFor !== token.value) {
      renewalTriedFor = token.value
      void startSignIn(false).catch(() => undefined)
    }
    return token.value
  }

  let holding = false
  const hold = () => {
    if (holding) return
    holding = true
    held += 1
    if (held === 1) setState({ waiting: true })
  }
  const release = () => {
    if (!holding) return
    holding = false
    held -= 1
    if (held === 0) setState({ waiting: false })
  }
  let arrived: (value: string) => void = () => undefined
  const notice = window.setTimeout(hold, HOLD_NOTICE_MS)
  try {
    const signingIn = attempt ?? startSignIn(false)
    attemptAwaited += 1
    try {
      // (the newest there is, however long it lasts)
      return await untilAborted(signingIn, signal)
    } catch (err) {
      if (signal?.aborted) throw err
    } finally {
      attemptAwaited -= 1
      if (signal?.aborted && attempt === signingIn) giveUpQuietSignIn()
    }
    // It takes a click: wait for the token that click brings
    hold()
    const arrival = new Promise<string>((resolve) => (arrived = resolve))
    arrivals.add(arrived)
    return await untilAborted(arrival, signal)
  } finally {
    clearTimeout(notice)
    arrivals.delete(arrived)
    release()
    // Stopped while waiting for a window that had not answered: with nobody
    // waiting and no sign-in under way, the page is not "signing in" any more
    if (signal?.aborted && held === 0 && !attempt && !pending) notSigningIn()
  }
}

// The API answered that this token is not (or no longer) good
export function dropToken(value: string): void {
  if (token?.value !== value) return
  forget()
  whyNeeded = 'Google no longer accepted the sign-in.'
  setState({ status: 'needed', expiresAt: null, message: whyNeeded })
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
  // (a window still open from before does not sign the page in again)
  lateTokensCount = false
  sideUnanswered = false
  whyNeeded = null
  setState({ status: 'signed-out', expiresAt: null, message: null, before: false })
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

// A sign-in belongs to the OAuth client it was made with, and to Vertex AI
// being the way in: when the client ID is changed, or the access is switched
// to "Gemini API key" — here or in another tab — it is given back
onGoogleAccessChange(() => {
  if (!token && !pending) return
  const { mode, clientId } = getGoogleAccess()
  const mine = token?.clientId ?? client?.id
  if (mode !== 'vertex' || (mine !== undefined && clientId !== mine)) void signOut()
})
