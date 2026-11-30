const priorities = [
  { value: 'manual', label: 'manual — 200 (highest, Intlab)' },
  { value: 'nightly', label: 'nightly — 100 (Intlab)' },
  { value: 'presubmit', label: 'presubmit — 50 (Intlab)' },
  { value: 'adhoc', label: 'adhoc — 10 (lowest, Intlab)' },
  { value: '', label: 'Cluster default (no priority class)' },
]

export function FournosPriorityOptions({ value }: { value: string }) {
  return (
    <>
      {priorities.map((priority) => <option key={priority.value} value={priority.value}>{priority.label}</option>)}
      {value && !priorities.some((priority) => priority.value === value) && <option value={value}>{value} (from source job)</option>}
    </>
  )
}
