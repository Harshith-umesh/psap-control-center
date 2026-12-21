import { useId } from 'react'
import type { EppTopology, EppWeights } from '../utils/llmDFormState'

export default function LlmDEppTuning({
  values,
  defaults,
  topologies,
  requiresPeak,
  modelPeak,
  onChange,
}: {
  values: Record<string, unknown>
  defaults: EppWeights
  topologies: EppTopology[]
  requiresPeak: boolean
  modelPeak?: number
  onChange: (key: string, value: unknown) => void
}) {
  const peakId = useId()
  if (requiresPeak) {
    return (
      <div className="mt-3 text-sm text-gray-700">
        <label htmlFor={peakId} className="block">
          Peak prefill throughput (tokens/sec)
          {modelPeak === undefined && <span aria-hidden="true" className="ml-0.5 text-red-500">*</span>}
        </label>
        <input
          id={peakId}
          aria-describedby={`${peakId}-help`}
          aria-required={modelPeak === undefined || undefined}
          type="number" step="any" min="0" className="input mt-1"
          value={(values.llm_d_epp_peak as number | '') ?? ''}
          placeholder={modelPeak === undefined ? undefined : String(modelPeak)}
          onChange={(event) => onChange('llm_d_epp_peak', event.target.value === '' ? '' : event.target.valueAsNumber)}
        />
        <p id={`${peakId}-help`} className="mt-1 text-xs text-gray-600">
          The model’s token processing rate during the prompt stage.
          {' '}{modelPeak === undefined ? 'Enter a value for this model.' : 'Leave blank to use the model preset’s calibration.'}
        </p>
      </div>
    )
  }
  if (values.llm_d_epp !== 'rhoai-3.5') return null

  const tunableTopologies = topologies.filter((kind) => Object.keys(defaults[kind] || {}).length > 0)
  if (tunableTopologies.length === 0) return null
  const weights = (values.llm_d_epp_weights || {}) as EppWeights

  return (
    <details className="mt-3 rounded-md border border-gray-200 p-3">
      <summary className="cursor-pointer text-sm font-medium text-gray-700">Tune scorer weights</summary>
      <p className="mt-2 text-xs text-gray-500">
        Higher weights give a scorer more influence when the scheduler ranks replicas. Leave a field blank to keep its recipe weight.
        {tunableTopologies.length > 1 && ' Forge applies the weights to the matching deployment.'}
      </p>
      {tunableTopologies.map((kind) => (
        <div key={kind} className="mt-3 space-y-2">
          <h4 className="text-sm font-semibold text-gray-700">{kind === 'pd' ? 'Prefill/Decode' : 'Single deployment'}</h4>
          {Object.entries(defaults[kind] || {}).map(([profile, scorers]) => (
            <fieldset key={profile} className="grid gap-2">
              <legend className="text-xs font-medium capitalize text-gray-600">{profile} profile</legend>
              {Object.entries(scorers).map(([plugin, weight]) => (
                <label key={plugin} className="flex items-center justify-between gap-2 text-xs text-gray-700">
                  <span>{plugin}</span>
                  <input
                    type="number" min="0" step="any" className="input w-24"
                    aria-label={`${kind === 'pd' ? 'P/D' : 'Single'} ${profile} ${plugin} weight`}
                    placeholder={String(weight)}
                    value={weights[kind]?.[profile]?.[plugin] ?? ''}
                    onChange={(event) => {
                      const next = { ...weights[kind]?.[profile] }
                      if (event.target.value === '') delete next[plugin]
                      else next[plugin] = event.target.valueAsNumber
                      onChange('llm_d_epp_weights', { ...weights, [kind]: { ...weights[kind], [profile]: next } })
                    }}
                  />
                </label>
              ))}
            </fieldset>
          ))}
        </div>
      ))}
    </details>
  )
}
