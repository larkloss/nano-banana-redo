import { useState } from 'react'
import { MAIN_SUBJECT, MAX_SUBJECT_NAME, type Subject } from '../../lib/subjects'

interface Props {
  subjects: Subject[]
  activeId: string
  onSelect: (id: string) => void
  // Each returns what is wrong with the name, or null when it was done
  onCreate: (name: string, copy: boolean) => string | null
  onRename: (id: string, name: string) => string | null
  onRemove: (id: string) => void
  disabled: boolean
}

// (`about`: the subject it was opened on)
type Form =
  | null
  | { kind: 'new' | 'rename'; about: string; name: string; error: string | null }
  | { kind: 'remove'; about: string }

// Who the pictures are of: one tab per subject. The prompt below — modules
// and plain prompt — and the reference photos are those of the chosen one.
export function SubjectTabs({ subjects, activeId, onSelect, onCreate, onRename, onRemove, disabled }: Props) {
  const [form, setForm] = useState<Form>(null)
  const active = subjects.find((s) => s.id === activeId) ?? subjects[0]
  // A form that was open is closed, not left to act on, when the bar is
  // locked (a run, an edit) and when the page has moved to another subject
  // (this one was deleted in another tab, say)
  if (form && (disabled || form.about !== active.id)) setForm(null)

  const finish = (problem: string | null) => {
    if (disabled) return
    if (problem === null) setForm(null)
    else if (form && form.kind !== 'remove') setForm({ ...form, error: problem })
  }
  const submit = (copy = false) => {
    if (disabled || !form || form.kind === 'remove') return
    finish(form.kind === 'new' ? onCreate(form.name, copy) : onRename(active.id, form.name))
  }

  const small =
    'rounded-full border border-zinc-700 px-3 py-1 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-40'

  return (
    <section data-subjects className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">Subject</span>
        <div role="tablist" aria-label="Subject" className="flex flex-wrap items-center gap-1.5">
          {subjects.map((subject) => (
            <button
              key={subject.id}
              type="button"
              role="tab"
              aria-selected={subject.id === active.id}
              data-subject={subject.id}
              onClick={() => {
                setForm(null)
                onSelect(subject.id)
              }}
              disabled={disabled}
              title={
                subject.id === active.id
                  ? 'The prompt and the reference photos below are this subject’s'
                  : `Switch to ${subject.name}: its own prompt and reference photos`
              }
              className={`max-w-[16rem] truncate rounded-full px-3.5 py-1.5 text-xs font-medium disabled:opacity-50 ${
                subject.id === active.id
                  ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
                  : 'border border-zinc-700 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'
              }`}
            >
              {subject.name}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setForm({ kind: 'new', about: active.id, name: '', error: null })}
          disabled={disabled}
          title="Another subject, with a prompt and reference photos of its own"
          className={small}
        >
          + New subject
        </button>
        <span className="ml-auto flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setForm({ kind: 'rename', about: active.id, name: active.name, error: null })}
            disabled={disabled}
            className={small}
          >
            Rename
          </button>
          {active.id !== MAIN_SUBJECT && (
            <button type="button" onClick={() => setForm({ kind: 'remove', about: active.id })} disabled={disabled} className={small}>
              Delete
            </button>
          )}
        </span>
      </div>

      {form && form.kind !== 'remove' && (
        <form
          data-subject-form={form.kind}
          onSubmit={(e) => {
            e.preventDefault()
            submit(false)
          }}
          className="flex flex-wrap items-center gap-2 rounded-2xl border border-zinc-800 bg-zinc-900/60 px-3 py-2"
        >
          <input
            autoFocus
            value={form.name}
            maxLength={MAX_SUBJECT_NAME}
            onChange={(e) => setForm({ ...form, name: e.target.value, error: null })}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setForm(null)
            }}
            placeholder={form.kind === 'new' ? 'Name of the new subject, e.g. Gwen' : 'Name'}
            aria-label="Subject name"
            className="min-w-[12rem] flex-1 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 outline-none focus:border-blue-500"
          />
          {form.kind === 'new' ? (
            <>
              <button
                type="submit"
                title="Empty modules, no prompt, no reference photos"
                className="rounded-full bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500"
              >
                Start empty
              </button>
              <button
                type="button"
                onClick={() => submit(true)}
                title={`The modules, their variants and the plain prompt of ${active.name}, to rewrite for the new subject. Reference photos are not copied.`}
                className="rounded-full border border-zinc-700 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
              >
                Copy {active.name}’s prompt
              </button>
            </>
          ) : (
            <button
              type="submit"
              className="rounded-full bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500"
            >
              Rename
            </button>
          )}
          <button type="button" onClick={() => setForm(null)} className={small}>
            Cancel
          </button>
          {form.error && (
            <p role="alert" className="w-full text-[11px] text-amber-400">
              {form.error}
            </p>
          )}
        </form>
      )}

      {form?.kind === 'remove' && (
        <div
          role="alertdialog"
          aria-label={`Delete ${active.name}`}
          className="flex flex-wrap items-center gap-2 rounded-2xl border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-zinc-300"
        >
          <span className="flex-1">
            Delete <strong className="text-zinc-100">{active.name}</strong>? Its prompt modules, plain prompt and
            reference photos go with it. Pictures already made stay in the gallery.
          </span>
          <button
            type="button"
            onClick={() => {
              setForm(null)
              if (!disabled) onRemove(active.id)
            }}
            className="rounded-full bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-500"
          >
            Delete {active.name}
          </button>
          <button type="button" onClick={() => setForm(null)} className={small}>
            Keep it
          </button>
        </div>
      )}
    </section>
  )
}
