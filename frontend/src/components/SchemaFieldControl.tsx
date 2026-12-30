import clsx from 'clsx'
import type { UiField, UiOption, UiVisibleIf } from '../types'

function matchesCondition(cond: UiVisibleIf, values: Record<string, unknown>): boolean {
  const current = values[cond.field]
  // Pydantic serializes an omitted optional `equals` as null. Treat that as
  // absent so a condition such as `{one_of: [...]}` is evaluated correctly.
  if (cond.equals !== undefined && cond.equals !== null) return current === cond.equals
  if (cond.one_of) return cond.one_of.includes(current)
  return true
}

export function isFieldVisible(field: UiField, values: Record<string, unknown>): boolean {
  const cond = field.visible_if
  if (!cond) return true
  return matchesCondition(cond, values)
}

/**
 * This field's options, narrowed by any `restrict_if` rules whose `when`
 * condition currently matches (e.g. dropping `amd` from `accelerator` once
 * `engine == trt-llm`). Applies uniformly regardless of whether the options
 * came from literal `options:`, `options_ref`, or a `presets_ref` pool.
 */
export function visibleOptions(field: UiField, values: Record<string, unknown>): UiOption[] {
  if (!field.restrict_if || field.restrict_if.length === 0) return field.options
  const excluded = new Set<string>()
  for (const rule of field.restrict_if) {
    if (matchesCondition(rule.when, values)) {
      for (const v of rule.exclude_values) excluded.add(v)
    }
  }
  if (excluded.size === 0) return field.options
  return field.options.filter((o) => !excluded.has(o.value))
}

export function formatOverridesTooltip(overrides?: Record<string, unknown>): string {
  if (!overrides || Object.keys(overrides).length === 0) return ''
  return Object.entries(overrides)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n')
}

/**
 * A `maps_to` may reference other fields' current values via `{fieldKey}`
 * placeholders — e.g. RHAIIS's per-accelerator engine image override,
 * `rhaiis.engines.{engine}.images.{accelerator}`, composes the real Forge
 * override key from two other fields rather than a single fixed one.
 * Fields with no placeholders resolve to themselves unchanged.
 */
export function resolveMapsTo(mapsTo: string, values: Record<string, unknown>): string {
  return mapsTo.replace(/\{(\w+)\}/g, (_match, key: string) => {
    const v = values[key]
    return typeof v === 'string' ? v : ''
  })
}

export function rawOptionValue(field: UiField, value: unknown): unknown {
  const option = field.options.find((item) => item.value === value)
  if (option && field.maps_to && Object.prototype.hasOwnProperty.call(option.overrides, field.maps_to)) {
    return option.overrides[field.maps_to]
  }
  return value
}

export default function FieldControl({
  field,
  value,
  onChange,
  options,
  disabled = false,
  lockedOption,
  inputId,
  labelledBy,
}: {
  field: UiField
  value: unknown
  onChange: (value: unknown) => void
  /** Defaults to `field.options` — pass a `visibleOptions(field, values)` result to apply `restrict_if`. */
  options?: UiOption[]
  disabled?: boolean
  /** Keep a pipeline-pinned option selected while showing other choices as unavailable. */
  lockedOption?: string
  inputId?: string
  labelledBy?: string
}) {
  const opts = options ?? field.options
  switch (field.type) {
    case 'boolean':
      return (
        <div className="mt-2">
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input
              type="checkbox"
              id={inputId}
              checked={!!value}
              onChange={(e) => onChange(e.target.checked)}
              disabled={disabled}
              className="rounded border-gray-300 text-indigo-600"
            />
            {field.placeholder || 'Enabled'}
          </label>
        </div>
      )

    case 'number':
      return (
        <input
          type="number"
          id={inputId}
          value={value === undefined || value === null ? '' : (value as number | string)}
          min={field.min ?? undefined}
          max={field.max ?? undefined}
          onChange={(e) => onChange(e.target.value === '' ? '' : Number(e.target.value))}
          disabled={disabled}
          className="input mt-1"
          placeholder={field.placeholder}
        />
      )

    case 'textarea':
      return (
        <textarea
          id={inputId}
          value={(value as string) || ''}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          rows={3}
          className="input mt-1 font-mono"
          placeholder={field.placeholder}
        />
      )

    case 'select':
      return (
        <select
          id={inputId}
          value={(value as string) || ''}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          className="input mt-1"
        >
          <option value="">{field.required ? 'Select...' : 'None'}</option>
          {opts.map((opt) => (
            <option key={opt.value} value={opt.value} title={formatOverridesTooltip(opt.overrides)}>
              {opt.label || opt.value}
            </option>
          ))}
        </select>
      )

    case 'radio':
      return (
        <div className="mt-2 flex flex-wrap gap-1.5" role={labelledBy ? "group" : undefined} aria-labelledby={labelledBy}>
          {opts.map((opt) => {
            const optionDisabled = disabled || (lockedOption !== undefined && opt.value !== lockedOption)
            return (
              <button
                key={opt.value}
                type="button"
                title={formatOverridesTooltip(opt.overrides)}
                disabled={optionDisabled}
                aria-pressed={value === opt.value}
                onClick={() => onChange(
                  lockedOption !== undefined
                    ? opt.value
                    : value === opt.value ? '' : opt.value
                )}
                className={clsx(
                  'px-3 py-1.5 rounded-md text-xs font-medium border transition-colors',
                  value === opt.value
                    ? 'border-indigo-500 bg-indigo-50 text-indigo-700'
                    : 'border-gray-300 bg-white text-gray-600 hover:border-gray-400',
                  optionDisabled && 'cursor-not-allowed opacity-40 hover:border-gray-300'
                )}
              >
                {opt.label || opt.value}
              </button>
            )
          })}
          {opts.length === 0 && <p className="text-xs text-gray-400">None available.</p>}
        </div>
      )

    case 'multiselect': {
      const selected = Array.isArray(value) ? (value as string[]) : []
      const toggle = (v: string) =>
        onChange(selected.includes(v) ? selected.filter((s) => s !== v) : [...selected, v])
      return (
        <div className="mt-2 flex flex-wrap gap-1.5" role={labelledBy ? "group" : undefined} aria-labelledby={labelledBy}>
          {opts.map((opt) => (
            <label
              key={opt.value}
              title={formatOverridesTooltip(opt.overrides)}
              className={clsx(
                'flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium border cursor-pointer select-none',
                selected.includes(opt.value)
                  ? 'border-indigo-500 bg-indigo-50 text-indigo-700'
                  : 'border-gray-300 bg-white text-gray-600 hover:border-gray-400'
              )}
            >
              <input
                type="checkbox"
                className="h-3 w-3 rounded border-gray-300 text-indigo-600"
                checked={selected.includes(opt.value)}
                onChange={() => toggle(opt.value)}
                disabled={disabled}
              />
              {opt.label || opt.value}
            </label>
          ))}
          {opts.length === 0 && <p className="text-xs text-gray-400">None available.</p>}
        </div>
      )
    }

    case 'text':
    default:
      return (
        <input
          type="text"
          id={inputId}
          value={(value as string) || ''}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          className="input mt-1"
          placeholder={field.placeholder}
        />
      )
  }
}
