export interface DescribedOption {
  value: string
  label: string
  description?: string
}

export default function OptionDescriptions({
  id,
  label,
  options,
  value,
}: {
  id: string
  label: string
  options: DescribedOption[]
  value: unknown
}) {
  const described = options.filter((option) => option.description)
  if (!described.length) return null
  const comparisonLabel = /^[A-Z]{2}/.test(label) ? label : label.toLowerCase()
  const comparisonTitle = comparisonLabel.endsWith('s') ? comparisonLabel : `${comparisonLabel} options`

  const selected = Array.isArray(value)
    ? value.flatMap((key) => described.find((option) => option.value === key) ?? [])
    : described.filter((option) => option.value === (value ?? ''))

  return (
    <div className="mt-1 space-y-1 text-xs text-gray-600">
      <div id={id} aria-live="polite">
        {selected.length === 1 && <p>{selected[0].description}</p>}
        {selected.length > 1 && (
          <ul className="space-y-1">
            {selected.map((option) => (
              <li key={option.value}><span className="font-medium">{option.label}.</span> {option.description}</li>
            ))}
          </ul>
        )}
      </div>
      {described.length > 1 && (
        <details>
          <summary className="w-fit cursor-pointer font-medium text-indigo-700">Compare {comparisonTitle}</summary>
          <dl className="mt-2 space-y-2 rounded-md border border-gray-200 bg-gray-50 p-3">
            {described.map((option) => (
              <div key={option.value}>
                <dt className="font-medium text-gray-900">{option.label}</dt>
                <dd>{option.description}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
    </div>
  )
}
