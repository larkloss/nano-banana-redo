import type { Settings } from '../types'
import { getModel } from './models'
import { IMAGE_HARMS, TEXT_HARMS, filtersForm } from './vertex'

const ALL = TEXT_HARMS.length + IMAGE_HARMS.length

// How the next request to a model says the content filters, in the page's
// words — from the setting, and from what the model has taken in this tab.
// (Call useFiltersMemory first: this reads what the tab remembers.)
export function contentFiltersNow(
  setting: Settings['vertexFilters'],
  modelId: string,
): { value: string; least: boolean; why: string; chip: string } {
  if (setting !== 'off') {
    return {
      value: 'not said',
      least: false,
      why: 'Content filters are left at Google’s default, which may be stricter',
      chip: 'filters: Google’s default',
    }
  }
  const label = getModel(modelId).label
  const form = filtersForm(modelId)
  if (!form) {
    return {
      value: 'not said',
      least: false,
      why: `${label} did not take the content filters in any form, so Google’s default applies to them`,
      chip: 'filters: Google’s default (not taken)',
    }
  }
  const value = `${form.count} × ${form.threshold}`
  if (form.count === ALL && form.threshold === 'OFF') return { value, least: true, why: '', chip: 'filters off' }
  const why = [
    form.threshold !== 'OFF' ? `${label} did not take “OFF”, so the content filters go out as BLOCK_NONE` : '',
    form.count < ALL ? `${label} did not take the four picture filters, so Google’s default applies to those` : '',
  ]
    .filter(Boolean)
    .join('; ')
  return { value, least: false, why, chip: `filters: ${value}` }
}
