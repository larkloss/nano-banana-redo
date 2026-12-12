import type { Settings } from '../../types'
import { getModel } from '../../lib/models'
import { IMAGE_HARMS, TEXT_HARMS, peopleConfig, useFiltersSent, type FiltersSent } from '../../lib/vertex'
import { Chip, Field } from './RunSettingsPanel'

interface Props {
  settings: Settings
  onUpdate: (patch: Partial<Settings>) => void
  disabled: boolean
}

const FILTERS = [
  { value: 'off', label: 'Off — least filtering' },
  { value: 'default', label: 'Google’s default' },
] as const

const ALL = TEXT_HARMS.length + IMAGE_HARMS.length

// Vertex AI's content filters, and — for all the filters a request has a say
// in, the people settings included — a check of what is sent against the
// least restrictive there is, and against what Google accepted last.
export function VertexFiltersField({ settings, onUpdate, disabled }: Props) {
  const model = getModel(settings.modelId)
  const sent = useFiltersSent(settings.modelId)
  const off = settings.vertexFilters === 'off'
  const people = peopleConfig(settings)

  // What the next request says, and whether that is the least restrictive
  const rows = [
    {
      name: 'People',
      value: people.personGeneration ?? 'not said',
      least: people.personGeneration === 'ALLOW_ALL',
      short:
        settings.vertexPeople === 'adult' ? 'People is “Adults only”' : 'People is left to the model (“Adults and children” says it)',
    },
    {
      name: 'Prominent people',
      value: people.prominentPeople,
      least: people.prominentPeople === 'ALLOW_PROMINENT_PEOPLE',
      short: 'Prominent people are blocked',
    },
    {
      name: 'Content filters',
      value: off ? `${ALL} × OFF` : 'not said',
      least: off,
      short: 'Content filters are left at Google’s default',
    },
  ]
  const notLeast = rows.filter((row) => !row.least)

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
        filters in all.{' '}
        {off
          ? 'Each is set to OFF with every Vertex AI request, edits in the studio and painted edits included.'
          : 'Nothing is said about them, so Google’s default applies — which it does not state for these models.'}
      </p>

      <div data-filters-check className="mt-2 rounded-lg border border-zinc-800 bg-zinc-950 p-2.5">
        <p className="text-[11px] font-medium text-zinc-300">Filters, as the next request says them</p>
        <ul className="mt-1.5 space-y-1">
          {rows.map((row) => (
            <li key={row.name} className="flex items-baseline gap-2 text-[10px]">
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
            : `Not at the least restrictive: ${notLeast.map((row) => row.short).join('; ')}.`}
        </p>

        <Accepted sent={sent} label={model.label} settings={settings} />

        <p className="mt-1.5 text-[10px] leading-snug text-zinc-600">
          No request can turn off Google’s filters for child safety, personal data and prohibited content, or the
          model’s own refusal to draw something.
        </p>
      </div>
    </Field>
  )
}

const clock = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

const short = (category: string) => category.replace('HARM_CATEGORY_', '')

// What Google accepted with the last request to this model, from this tab
function Accepted({ sent, label, settings }: { sent: FiltersSent | null; label: string; settings: Settings }) {
  if (!sent) {
    return (
      <p data-filters-sent="none" className="mt-1.5 border-t border-zinc-800 pt-1.5 text-[10px] leading-snug text-zinc-500">
        Nothing was sent to {label} from this tab yet — after the next picture, this says what Google accepted.
      </p>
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
  const thresholds = [...new Set(sent.safety.map((setting) => setting.threshold))]
  const fewer =
    !sent.asked || sent.form === 0
      ? null
      : sent.safety.length === 0
        ? 'Google did not take the content filters for this model in any form: its own default applies to them.'
        : [
            thresholds[0] !== 'OFF'
              ? 'Google did not take “OFF” for this model: the filters were sent as BLOCK_NONE instead — they run, and block nothing.'
              : '',
            sent.safety.length < ALL
              ? 'Google did not take the four picture categories for this model: they were left out, and its own default applies to them.'
              : '',
          ]
            .filter(Boolean)
            .join(' ')
  return (
    <div data-filters-sent={fewer ? 'fewer' : 'full'} className="mt-1.5 border-t border-zinc-800 pt-1.5 text-[10px] leading-snug">
      <p className="text-zinc-400">
        Google accepted the last request to {label} ({clock(sent.at)}) with:
      </p>
      <ul className="mt-1 space-y-0.5 text-zinc-300">
        <li>
          <code>personGeneration</code> — <code>{sent.personGeneration ?? 'left out'}</code>
        </li>
        <li>
          <code>prominentPeople</code> —{' '}
          <code>{sent.prominentPeople ?? 'left out'}</code>
          {!sent.prominentPeople && ' (which means allowed)'}
        </li>
        <li>
          <code>safetySettings</code> —{' '}
          {sent.safety.length > 0 ? (
            <code>
              {sent.safety.length} × {thresholds.join(' / ')}
            </code>
          ) : (
            <code>left out</code>
          )}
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
      {stale && <p className="mt-1 text-zinc-500">The settings were changed since — the next request says them anew.</p>}
    </div>
  )
}
