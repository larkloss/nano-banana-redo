import { signIn, useSignIn } from '../../lib/vertexAuth'

// Shown while a Vertex AI run is held up by Google's sign-in: because it
// takes a click (the hour ran out and the browser would not open the sign-in
// window by itself, or the window was closed), or because its window has
// been open for more than a moment. Sits above everything, the edit
// studio included, so the run is never stuck out of sight. One click signs
// in again and the run carries on by itself.
export function VertexSignInBanner() {
  const state = useSignIn()
  if (!state.waiting || state.status === 'signed-in') return null
  const opening = state.status === 'signing-in'
  // (not a window that is waited for: the script that would open it)
  const loading = opening && state.scriptSlow
  return (
    <div
      role="alert"
      data-vertex-banner
      className="soft-shadow fixed left-1/2 top-4 z-[70] flex w-[min(92vw,640px)] -translate-x-1/2 items-center gap-3 rounded-2xl border border-amber-500/60 bg-zinc-900 px-4 py-3 text-xs text-zinc-200"
    >
      <span className="min-w-0 flex-1">
        <strong className="text-amber-400">
          {loading
            ? 'Google’s sign-in script has not loaded yet.'
            : opening
              ? 'Waiting for Google’s sign-in window.'
              : 'Sign in with Google to carry on.'}
        </strong>{' '}
        {loading
          ? 'The run is paused until it has, and carries on by itself then — check the connection, a VPN or a content blocker.'
          : opening
            ? 'The run carries on by itself once you have signed in there.'
            : `The run is paused until then — nothing is lost. ${state.message ?? ''}`}
      </span>
      {/* (nothing to click while the script is on its way) */}
      <button
        hidden={loading}
        type="button"
        onClick={signIn}
        className="shrink-0 rounded-full bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500"
      >
        {opening ? 'Open it again' : 'Sign in with Google'}
      </button>
    </div>
  )
}
