import { useEffect, useState } from 'react'
import { canSignIn, setGoogleAccess, type GoogleAccess } from '../../lib/googleAccess'
import { prepareSignIn, signIn, signOut, useSignIn } from '../../lib/vertexAuth'
import { Chip, Field } from './RunSettingsPanel'

interface Props {
  access: GoogleAccess
  disabled: boolean
}

const LANES = [1, 2, 3] as const

// A project ID (small letters, digits, hyphens; older ones with a domain in
// front, "example.com:my-project") or a project number
const PROJECT_ID = /^(?:\d+|(?:[a-z0-9.-]+:)?[a-z][a-z0-9-]{4,28}[a-z0-9])$/

const INPUT =
  'w-full rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-200 placeholder-zinc-600 ' +
  'outline-none focus:border-blue-500 disabled:opacity-50'

// Vertex AI in the user's own Google Cloud project: where it is set up and
// signed in to. Everything here stays in this browser (see googleAccess.ts);
// the sign-in itself is not stored at all.
export function VertexAccessSection({ access, disabled }: Props) {
  const hosted = canSignIn()
  const ready = hosted && Boolean(access.clientId)
  // (the hints under the two boxes wait until the box is left: no flicker while typing)
  const [typingIn, setTypingIn] = useState<'project' | 'client' | null>(null)
  // Google's script is fetched once Vertex AI is set up here, so that the
  // sign-in window can open right on the click
  useEffect(() => {
    if (ready) prepareSignIn()
  }, [ready])

  return (
    <div className="space-y-3">
      <Field label="Google Cloud project ID">
        <input
          type="text"
          value={access.projectId}
          onChange={(e) => setGoogleAccess({ projectId: e.target.value.trim() })}
          disabled={disabled}
          placeholder="my-project-123"
          autoComplete="off"
          spellCheck={false}
          aria-label="Google Cloud project ID"
          onFocus={() => setTypingIn('project')}
          onBlur={() => setTypingIn(null)}
          className={INPUT}
        />
        {typingIn !== 'project' && access.projectId && !PROJECT_ID.test(access.projectId) && (
          <p data-vertex-hint="project" className="mt-1 text-[10px] text-amber-400/90">
            This does not look like a project ID (small letters, digits and hyphens, like my-project-123) — the
            console shows it next to the project’s name.
          </p>
        )}
      </Field>
      <Field label="OAuth client ID">
        <input
          type="text"
          value={access.clientId}
          onChange={(e) => setGoogleAccess({ clientId: e.target.value.trim() })}
          disabled={disabled}
          placeholder="1234567890-abc….apps.googleusercontent.com"
          autoComplete="off"
          spellCheck={false}
          aria-label="OAuth client ID"
          onFocus={() => setTypingIn('client')}
          onBlur={() => setTypingIn(null)}
          className={INPUT}
        />
        {typingIn !== 'client' && access.clientId && !/\.apps\.googleusercontent\.com$/.test(access.clientId) && (
          <p data-vertex-hint="client" className="mt-1 text-[10px] text-amber-400/90">
            A client ID ends in .apps.googleusercontent.com.
            {access.clientId.startsWith('GOCSPX-') ? ' This looks like the client secret, which is not needed.' : ''}
          </p>
        )}
      </Field>
      <Field label="Google account · optional">
        <input
          type="email"
          value={access.email}
          onChange={(e) => setGoogleAccess({ email: e.target.value.trim() })}
          disabled={disabled}
          placeholder="you@example.com"
          autoComplete="off"
          spellCheck={false}
          aria-label="Google account e-mail"
          className={INPUT}
        />
        <p className="mt-1 text-[10px] text-zinc-600">
          Skips the “choose an account” step when signing in. Fill it in if this browser is signed in to more than
          one Google account — otherwise the hourly renewal stops at that step and the run waits for you.
        </p>
      </Field>
      <Field label="Requests at a time">
        <div className="grid grid-cols-3 gap-1.5">
          {LANES.map((n) => (
            <Chip
              key={n}
              active={access.lanes === n}
              onClick={() => setGoogleAccess({ lanes: n })}
              disabled={disabled}
              wide
            >
              {n}
            </Chip>
          ))}
        </div>
        <p className="mt-1 text-[10px] text-zinc-600">
          What a second and third API key do with Gemini keys. More than one only helps while the project’s quota
          allows it. With 2 or 3, a studio edit — and a run for a single picture — is sent 2 or 3 times at once:
          you get, and pay for, 2 or 3 results.
        </p>
      </Field>

      <SignInRow hosted={hosted} ready={ready} />
      <SetupGuide hosted={hosted} />

      <p className="text-[10px] leading-snug text-zinc-600">
        The project ID and client ID are stored in this browser only — never synced. The sign-in is not stored at
        all: it lives in this tab’s memory for about an hour at a time, and is sent to Google alone.
      </p>
    </div>
  )
}

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

// Where the sign-in stands, with the button that goes with it
function SignInRow({ hosted, ready }: { hosted: boolean; ready: boolean }) {
  const state = useSignIn()
  if (!hosted) {
    return (
      <p data-vertex-state="local-file" className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-[11px] leading-snug text-amber-300">
        Signing in with Google only works on the hosted site, not from a file opened from disk: Google only signs
        in pages with a web address. Open the site to use Vertex AI — or choose “Gemini API key” here.
      </p>
    )
  }
  const tone = {
    'signed-out': 'text-zinc-500',
    'signing-in': 'text-blue-300',
    'signed-in': 'text-emerald-400',
    needed: 'text-amber-400',
    error: 'text-red-400',
  }[state.status]
  const text = {
    'signed-out': 'Not signed in',
    'signing-in': state.scriptSlow ? 'Signing in — Google’s script has not loaded yet…' : 'Signing in — see Google’s window…',
    'signed-in': `Signed in until ${state.expiresAt ? clock(state.expiresAt) : 'later'}`,
    needed: state.before ? 'Sign-in needed again' : 'Sign-in needed',
    error: 'Sign-in failed',
  }[state.status]
  return (
    <div data-vertex-state={state.status} className="rounded-lg border border-zinc-800 bg-zinc-950 p-2.5">
      <div className="flex items-center gap-2">
        <span className={`min-w-0 flex-1 text-[11px] font-medium ${tone}`}>{text}</span>
        {state.status === 'signed-in' ? (
          <button
            type="button"
            onClick={() => void signOut()}
            className="shrink-0 rounded-md border border-zinc-700 px-2.5 py-1.5 text-[10px] text-zinc-300 hover:bg-zinc-800"
            title="Takes this page’s access back at Google and forgets the sign-in"
          >
            Sign out of Google
          </button>
        ) : (
          <button
            type="button"
            onClick={signIn}
            disabled={!ready}
            title={ready ? undefined : 'Fill in the OAuth client ID first'}
            className="shrink-0 rounded-md bg-blue-600 px-2.5 py-1.5 text-[10px] font-medium text-white hover:bg-blue-500 disabled:cursor-default disabled:opacity-40"
          >
            Sign in with Google
          </button>
        )}
      </div>
      {state.message && state.status !== 'signed-in' && (
        <p className={`mt-1.5 text-[10px] leading-snug ${state.status === 'error' ? 'text-red-400/90' : 'text-zinc-500'}`}>
          {state.message}
        </p>
      )}
    </div>
  )
}

// The one-time setup in the Google Cloud console, in plain words
function SetupGuide({ hosted }: { hosted: boolean }) {
  const [copied, setCopied] = useState(false)
  const origin = window.location.origin
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(origin)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // (no clipboard access: the address can be selected by hand)
    }
  }
  return (
    <details data-vertex-guide className="rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 text-[11px] text-zinc-400">
      <summary className="cursor-pointer select-none font-medium text-zinc-300">One-time setup in Google Cloud</summary>
      <ol className="mt-2 list-decimal space-y-1.5 pl-4 leading-snug">
        <li>
          In the Google Cloud console, pick (or create) a project with billing, and enable the{' '}
          <b className="text-zinc-300">Vertex AI API</b> for it — the console may call it “Gemini platform API”;
          its fixed name is <code className="text-zinc-300">aiplatform.googleapis.com</code> (
          <a
            href="https://console.cloud.google.com/apis/enableflow?apiid=aiplatform.googleapis.com"
            target="_blank"
            rel="noreferrer"
            className="text-blue-400 underline"
          >
            Google’s page for enabling it
          </a>
          ). The project’s ID — not its name — goes in the first box above.
        </li>
        <li>
          Your Google account needs the role <code className="text-zinc-300">roles/aiplatform.user</code> in that
          project (shown as “Agent Platform User”, formerly “Vertex AI User”). The owner of a project has it
          already; anyone else also needs “Service Usage Consumer”.
        </li>
        <li>
          In the same project, under <i>APIs &amp; Services → Credentials</i> (the console asks you to set up the
          consent screen first: any app name, your e-mail), create an{' '}
          <b className="text-zinc-300">OAuth client ID</b> of the type{' '}
          <b className="text-zinc-300">Web application</b>. Add this page’s address as an{' '}
          <i>Authorised JavaScript origin</i>:
          {hosted ? (
            <span className="mt-1 flex items-center gap-1.5">
              <code data-vertex-origin className="min-w-0 flex-1 select-all truncate rounded bg-zinc-900 px-1.5 py-1 text-zinc-200">
                {origin}
              </code>
              <button
                type="button"
                onClick={() => void copy()}
                className="shrink-0 rounded-md border border-zinc-700 px-2 py-1 text-[10px] text-zinc-300 hover:bg-zinc-800"
              >
                {copied ? 'Copied' : 'Copy'}
              </button>
            </span>
          ) : (
            <span className="mt-1 block text-amber-300">
              (the address of the hosted site — this page was opened from a file and has none)
            </span>
          )}
          The client ID it gives you goes in the second box above. No client secret is needed.
        </li>
        <li>
          The consent screen: with the audience <i>Internal</i> (possible when the project belongs to an
          organisation) nothing more is needed. While it is <i>External</i> and in <i>Testing</i>, add your own
          Google account as a <b className="text-zinc-300">test user</b> there — Google then asks for your consent
          again every seven days. The first time, its window may say “Google hasn’t verified this app”: choose
          Continue.
        </li>
        <li>
          Allow pop-ups for this site in the browser: Google signs a page in for about an hour at a time, and a long
          run renews the sign-in through a small window that closes by itself. If the browser holds that window
          back, the run waits and a banner asks for one click.
        </li>
      </ol>
      <p className="mt-2 font-medium text-zinc-300">If Google’s window shows an error</p>
      <ul data-vertex-window-errors className="mt-1 list-disc space-y-1 pl-4 leading-snug">
        <li>
          <code className="text-zinc-300">origin_mismatch</code> — this page’s address is not among the client’s
          authorised JavaScript origins (step 3; a change there can take a few minutes, sometimes longer).
        </li>
        <li>
          <code className="text-zinc-300">invalid_client</code> — the OAuth client ID above is not right.
        </li>
        <li>
          <code className="text-zinc-300">access_denied</code> or “Access blocked” — the consent screen is in
          Testing and your account is not a test user (step 4); <code className="text-zinc-300">org_internal</code>{' '}
          — the audience is Internal and the account is not in the organisation.
        </li>
      </ul>
      <p className="mt-2 leading-snug text-zinc-500">
        It only works on the hosted site, not from a file opened from disk. “Find the object” and video keep using
        a Gemini API key.
      </p>
    </details>
  )
}
