import type { Settings } from '../../types'
import { getModel } from '../../lib/models'
import {
  IMAGE_HARMS,
  TEXT_HARMS,
  askFiltersAfresh,
  filtersModels,
  filtersRefusedAt,
  filtersSent,
  peopleConfig,
  prominentLeftOut,
  useFiltersMemory,
  type FiltersSent,
} from '../../lib/vertex'
import { contentFiltersNow } from '../../lib/vertexFilterWords'
import { Chip, Field } from './RunSettingsPanel'

interface Props {
  settings: Settings
  onUpdate: (patch: Partial<Settings>) => void
  disabled: boolean
  // What is under way and keeps the settings it started with (these are locked meanwhile)
  underWay: 'run' | 'edit' | null
}

const FILTERS = [
  { value: 'off', label: 'Off — least filtering' },
  { value: 'default', label: 'Google’s default' },
] as const

const ALL = TEXT_HARMS.length + IMAGE_HARMS.length

// Vertex AI's content filters, and — for all the filters a request has a say
// in, the people settings included — a check of what the next request says
// against the least restrictive there is, and of what Google took last.
export function VertexFiltersField({ settings, onUpdate, disabled, underWay }: Props) {
  useFiltersMemory()
  const modelId = settings.modelId
  const model = getModel(modelId)
  const off = settings.vertexFilters === 'off'
  const people = peopleConfig(settings)
  const content = contentFiltersNow(settings.vertexFilters, modelId)
  // (“allowed” is left out for a model that would not be told so: it means the same)
  const prominentSaid = people.prominentPeople === 'ALLOW_PROMINENT_PEOPLE' && prominentLeftOut(modelId)

  // What the next request says, and whether that is the least restrictive
  const rows = [
    {
      name: 'People',
      value: people.personGeneration ?? 'not said',
      least: people.personGeneration === 'ALLOW_ALL',
      why:
        settings.vertexPeople === 'adult'
          ? 'People is “Adults only”'
          : 'People is left to the model (“Adults and children” says it outright)',
    },
    {
      name: 'Prominent people',
      value: prominentSaid ? 'not said (means allowed)' : people.prominentPeople,
      least: people.prominentPeople === 'ALLOW_PROMINENT_PEOPLE',
      why: 'Prominent people are blocked',
    },
    { name: 'Content filters', value: content.value, least: content.least, why: content.why },
  ]
  const notLeast = rows.filter((row) => !row.least)
  // The other models used from this tab, each with what its next request says
  const others = filtersModels()
    .filter((id) => id !== modelId)
    .map((id) => ({ id, label: getModel(id).label, sent: filtersSent(id)!, now: contentFiltersNow(settings.vertexFilters, id) }))
  const othersLess = off && others.some((other) => !other.now.least)

  return (
    <Field label="Content filters">
      <div className="grid grid-cols-2 gap-1.5">
        {FILTERS.map((choice) => (
          <Chip
            key={choice.value}
            active={settings.vertexFilters === choice.value}
            onClick={() => onUpdate({ vertexFilters: choice.value })}
            disabled={disabled}
            wide
          >
            {choice.label}
          </Chip>
        ))}
      </div>
      <p className="mt-1 text-[10px] leading-snug text-zinc-600">
        Hate, harassment, sexually explicit and dangerous content — judged in the text and in the picture, eight
        adjustable filters in all.{' '}
        {!off
          ? 'Nothing is said about them, so Google’s default applies — which may be stricter: Google does not state it for these models.'
          : !content.least
            ? `Asked for as OFF — but ${model.label} did not take that in this tab: see below.`
            : othersLess
              ? `Each is set to OFF with every Vertex AI request to ${model.label} — but another model used from this tab did not take that: see below.`
              : 'Each is set to OFF with every Vertex AI request, edits in the studio and painted edits included.'}
      </p>
      {underWay && (
        <p data-filters-locked className="mt-1 text-[10px] leading-snug text-zinc-500">
          The {underWay} under way keeps the settings it started with. These can be changed once it has ended.
        </p>
      )}

      <div data-filters-check className="mt-2 rounded-lg border border-zinc-800 bg-zinc-950 p-2.5">
        <p className="text-[11px] font-medium text-zinc-300">What the next request to {model.label} says</p>
        <ul className="mt-1.5 space-y-1">
          {rows.map((row) => (
            <li key={row.name} data-filters-row={row.name} className="flex items-baseline gap-2 text-[10px]">
              <span className={row.least ? 'text-emerald-400' : 'text-amber-400'}>{row.least ? '✓' : '!'}</span>
              <span className="min-w-0 flex-1 text-zinc-400">{row.name}</span>
              <code className="text-zinc-300">{row.value}</code>
            </li>
          ))}
        </ul>
        <p
          data-filters-least={notLeast.length === 0 ? 'yes' : 'no'}
          className={`mt-1.5 text-[10px] leading-snug ${notLeast.length === 0 ? 'text-emerald-400' : 'text-amber-400'}`}
        >
          {notLeast.length === 0
            ? 'Every filter a request can set is at its least restrictive.'
            : `Not at the least restrictive: ${notLeast.map((row) => row.why).join('; ')}.`}
        </p>
        {off && !content.least && (
          <button
            type="button"
            data-filters-again
            onClick={() => askFiltersAfresh(modelId)}
            disabled={disabled}
            className="mt-1.5 rounded-md border border-zinc-700 px-2 py-1 text-[10px] text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
          >
            Ask {model.label} with OFF again
          </button>
        )}

        <Taken modelId={modelId} settings={settings} />

        {others.length > 0 && (
          <div
            data-filters-others={!off ? 'default' : othersLess ? 'less' : 'least'}
            className="mt-1.5 border-t border-zinc-800 pt-1.5 text-[10px] leading-snug"
          >
            <p className="text-zinc-400">Other models used from this tab (in the studio, or here before):</p>
            <ul className="mt-0.5 space-y-1">
              {others.map(({ id, label, sent, now }) => {
                const less = off && !now.least
                return (
                  <li key={id} data-filters-other={id}>
                    <span className={less ? 'text-amber-400' : 'text-zinc-300'}>
                      {label} — the next request says <code>{now.value}</code>
                      {less ? `: ${now.why}.` : off ? ' (least restrictive).' : '.'}
                    </span>{' '}
                    <span className="text-zinc-500">
                      Google last took ({clock(sent.at)}): <code>{safetyWords(sent)}</code>.
                    </span>
                    {less && (
                      <button
                        type="button"
                        data-filters-again-other={id}
                        onClick={() => askFiltersAfresh(id)}
                        disabled={disabled}
                        className="ml-1 rounded border border-zinc-700 px-1.5 py-0.5 text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
                      >
                        Ask with OFF again
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        )}

        <p className="mt-1.5 text-[10px] leading-snug text-zinc-600">
          “Took” means the request said this and Google did not turn it away. A picture can still be refused: no
          request can turn off Google’s filters for child safety, for personal data and for what its policy forbids
          outright — sexually explicit pictures among it — or the model’s own refusal to draw something.
        </p>
      </div>
    </Field>
  )
}

const clock = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

const short = (category: string) => category.replace('HARM_CATEGORY_', '')

const safetyWords = (sent: FiltersSent) =>
  sent.safety.length > 0
    ? `${sent.safety.length} × ${[...new Set(sent.safety.map((setting) => setting.threshold))].join(' / ')}`
    : 'left out'

// What the last request to this model that Google took, from this tab, said
function Taken({ modelId, settings }: { modelId: string; settings: Settings }) {
  const label = getModel(modelId).label
  const sent = filtersSent(modelId)
  const refusedAt = filtersRefusedAt(modelId)
  const refused = refusedAt !== null && (
    <p data-filters-refused className="mt-1 text-amber-400">
      A {sent ? 'later ' : ''}request ({clock(refusedAt)}) was turned away by Google as it stood — the run’s message
      says why. It is not shown here.
    </p>
  )
  if (!sent) {
    return (
      <div data-filters-sent="none" className="mt-1.5 border-t border-zinc-800 pt-1.5 text-[10px] leading-snug">
        <p className="text-zinc-500">
          Google has not taken a request to {label} from this tab yet — after the next one, this says what was in it.
        </p>
        {refused}
      </div>
    )
  }
  const people = peopleConfig(settings)
  const wanted = settings.vertexFilters === 'off'
  // The settings were changed since that request
  const stale =
    sent.asked !== wanted ||
    (sent.personGeneration ?? null) !== (people.personGeneration ?? null) ||
    // (“allowed” may have been left out for a model that would not be told: the same thing)
    (sent.prominentPeople ?? 'ALLOW_PROMINENT_PEOPLE') !== people.prominentPeople
  const fewer =
    !sent.asked || sent.form === 0
      ? null
      : sent.safety.length === 0
        ? 'Google turned the content filters down in every form, so this request went without them: its own default applied.'
        : [
            sent.safety[0].threshold !== 'OFF'
              ? 'Google turned “OFF” down, so this request said BLOCK_NONE instead — the filters run, and block nothing.'
              : '',
            sent.safety.length < ALL
              ? 'Google turned the four picture filters down, so this request went without them: its own default applied to those.'
              : '',
          ]
            .filter(Boolean)
            .join(' ')
  return (
    <div
      data-filters-sent={fewer || sent.raised.length > 0 ? 'fewer' : 'full'}
      className="mt-1.5 border-t border-zinc-800 pt-1.5 text-[10px] leading-snug"
    >
      <p className="text-zinc-400">
        The last request to {label} that Google took ({clock(sent.at)}) said:
      </p>
      <ul className="mt-1 space-y-0.5 text-zinc-300">
        <li>
          <code>personGeneration</code> — <code>{sent.personGeneration ?? 'left out'}</code>
        </li>
        <li>
          <code>prominentPeople</code> — <code>{sent.prominentPeople ?? 'left out'}</code>
          {!sent.prominentPeople && ' (which means allowed)'}
        </li>
        <li>
          <code>safetySettings</code> — <code>{safetyWords(sent)}</code>
        </li>
      </ul>
      {sent.safety.length > 0 && (
        <details className="mt-1 text-zinc-500">
          <summary className="cursor-pointer select-none">Each one</summary>
          <ul data-filters-each className="mt-1 space-y-0.5">
            {sent.safety.map((setting) => (
              <li key={setting.category}>
                <code>
                  {short(setting.category)}: {setting.threshold}
                </code>
              </li>
            ))}
          </ul>
        </details>
      )}
      {fewer && <p className="mt-1 text-amber-400">{fewer}</p>}
      {sent.raised.length > 0 && (
        <p data-filters-raised className="mt-1 text-amber-400">
          Google says it applied a stricter threshold than asked to that answer: {sent.raised.join(', ')}.
        </p>
      )}
      {refused}
      {stale && <p className="mt-1 text-zinc-500">The settings were changed since — the next request says them anew.</p>}
    </div>
  )
}
