import type { HearthGPU } from '../types'

export function llmDGpuOptions(gpus: HearthGPU[]) {
  const options = new Map<string, { type: string; model: string; count: number }>()
  for (const gpu of gpus) {
    const type = gpu.short_name.trim().toLowerCase()
    if (!/^[a-z0-9]+$/.test(type) || gpu.count <= 0) continue
    const previous = options.get(type)
    options.set(type, { type, model: previous?.model || gpu.model || type, count: (previous?.count ?? 0) + gpu.count })
  }
  return [...options.values()]
}

export default function LlmDGpuReservation({
  options, type, count, valid, onTypeChange, onCountChange,
}: {
  options: ReturnType<typeof llmDGpuOptions>
  type: string
  count: string
  valid: boolean
  onTypeChange: (value: string) => void
  onCountChange: (value: string) => void
}) {
  const selected = options.find((option) => option.type === type)
  return (
    <div className="grid gap-3 sm:col-span-2 sm:grid-cols-2">
      <label className="block text-sm font-medium text-gray-700">
        GPU type
        <select className="input mt-1 w-full" value={type} onChange={(event) => onTypeChange(event.target.value)}>
          <option value="">No GPU reservation</option>
          {type && !selected && <option value={type} disabled>{type} (unavailable)</option>}
          {options.map((option) => (
            <option key={option.type} value={option.type}>
              {option.model === option.type ? option.type : `${option.model} (${option.type})`} · {option.count} total
            </option>
          ))}
        </select>
      </label>
      {type && (
        <label className="block text-sm font-medium text-gray-700">
          GPU count
          <input type="number" min={1} max={selected?.count} step={1} value={count}
            onChange={(event) => onCountChange(event.target.value)} className="input mt-1 w-full" />
        </label>
      )}
      <p className="text-xs text-gray-500 sm:col-span-2">
        {options.length
          ? 'Reserve GPUs from the selected cluster. The llm-d Cluster Profile still configures the workload.'
          : 'Select a Hearth cluster with discovered GPUs to reserve them.'}
      </p>
      {!valid && (
        <p role="alert" className="text-sm text-amber-700 sm:col-span-2">
          {selected ? `Enter a whole GPU count from 1 to ${selected.count}.` : 'The selected GPU type is unavailable on this cluster.'}
        </p>
      )}
    </div>
  )
}
