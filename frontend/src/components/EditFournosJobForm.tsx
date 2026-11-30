import { useId, useState, type FormEvent } from 'react'
import { useEditSubmitJob, usePipelines, useProjectUiSchema } from '../hooks/useFournos'
import { useHearthClusters } from '../hooks/useHearth'
import { getDisplayName } from '../stores/authStore'
import type { UiField } from '../types'
import { filterRhaiisSingleClusters, getHearthClusterOptions, normalizeClusterName } from '../utils/cptClusterOptions'
import { toYamlPreview } from '../utils/fournosJobPreview'
import { normalizeRhaiisOverrides } from '../utils/rhaiisOverrides'
import ClusterCombobox from './ClusterCombobox'
import YamlPreview from './YamlPreview'
import { FournosPriorityOptions } from './FournosPriorityOptions'

type Spec = Record<string, unknown>

function asObject(value: unknown): Spec {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Spec : {}
}

interface OverrideField {
  id: number
  key: string
  value: string
  format: 'text' | 'json'
}

function overrideFields(overrides: Spec): OverrideField[] {
  return Object.entries(overrides).map(([key, value], id) => ({
    id,
    key,
    value: typeof value === 'string' ? value : JSON.stringify(value) ?? 'null',
    format: typeof value === 'string' ? 'text' : 'json',
  }))
}

function buildOverrides(rows: OverrideField[]): Spec {
  const names = new Set<string>()
  return Object.fromEntries(rows.map(({ key, value, format }) => {
    const name = key.trim()
    if (!name) throw new Error('Enter a name for every config override.')
    if (names.has(name)) throw new Error(`Config override names must be unique: ${name}.`)
    names.add(name)
    try {
      return [name, format === 'text' ? value : JSON.parse(value)]
    } catch {
      throw new Error(`Enter a valid structured value for ${name}, or choose Text.`)
    }
  }))
}

const rhaiisOverrideLabels: Record<string, string> = {
  'tests.rhaiis.version': 'Version label',
  'tests.rhaiis.model_key': 'Model',
  'tests.rhaiis.workload_keys': 'Workload profiles',
  'tests.rhaiis.slack_user': 'Slack member ID',
}

const prSourceKeys = ['PULL_NUMBER', 'PULL_TITLE', 'PULL_HEAD_REF', 'REPO_OWNER', 'REPO_NAME', 'CONTROL_CENTER_PR_URL', 'CONTROL_CENTER_REQUESTED_SHA']
const managedEnvKeys = new Set([...prSourceKeys, 'PULL_PULL_SHA'])

const control = 'input mt-1 w-full'
const label = 'block text-sm font-medium text-gray-700'

export default function EditFournosJobForm({
  name, sourceSpec: originalSpec, onClose, onSubmitted,
}: {
  name: string
  sourceSpec: Spec
  onClose: () => void
  onSubmitted: (path: string) => void
}) {
  const formId = useId()
  const [sourceSpec] = useState(originalSpec)
  const engine = asObject(sourceSpec.executionEngine)
  const forge = asObject(engine.forge)
  const project = String(forge.project || '')
  const sourceCluster = String(sourceSpec.cluster || '')
  const sourceArgs = Array.isArray(forge.args) ? forge.args.map(String) : []
  const hardware = asObject(sourceSpec.hardware)
  const originalEnv = asObject(sourceSpec.env)
  const originalBuild = String(originalEnv.PULL_PULL_SHA || '')
  const [environment, setEnvironment] = useState(() => JSON.stringify(
    Object.fromEntries(Object.entries(originalEnv).filter(([key]) => !managedEnvKeys.has(key))), null, 2,
  ))
  const [cluster, setCluster] = useState(sourceCluster)
  const [pipeline, setPipeline] = useState(String(sourceSpec.pipeline || ''))
  const [priority, setPriority] = useState(String(sourceSpec.priority || ''))
  const [exclusive, setExclusive] = useState(Boolean(sourceSpec.exclusive))
  const [buildSource, setBuildSource] = useState(originalBuild === 'main' ? '' : originalBuild)
  const [useLatestMain, setUseLatestMain] = useState(originalBuild === 'main')
  const [gpuType, setGpuType] = useState(String(hardware.gpuType ?? ''))
  const [gpuCount, setGpuCount] = useState(String(hardware.gpuCount ?? ''))
  const [args, setArgs] = useState(sourceArgs)
  const [overrides, setOverrides] = useState(() => {
    const originalOverrides = { ...asObject(forge.configOverrides) }
    if (project === 'rhaiis') normalizeRhaiisOverrides(originalOverrides)
    return overrideFields(originalOverrides)
  })
  const [nextOverrideId, setNextOverrideId] = useState(overrides.length)
  const [error, setError] = useState('')
  const submit = useEditSubmitJob(name)
  const { data: pipelines } = usePipelines()
  const { data: schema } = useProjectUiSchema(project || undefined)
  const requiresHearth = project === 'rhaiis'
  const hearth = useHearthClusters(requiresHearth)
  const hearthOptions = getHearthClusterOptions(hearth.data?.clusters ?? [])
  const clusters = requiresHearth ? filterRhaiisSingleClusters(hearthOptions, schema?.ui_schema) : undefined
  const chosenCluster = hearth.data?.available && !hearth.isError
    ? clusters?.find((option) => normalizeClusterName(option.name) === normalizeClusterName(cluster))
    : undefined

  const submissionCluster = requiresHearth ? chosenCluster?.name : cluster.trim()

  // A legacy job may list the cluster argument separately from its cluster
  // field. Keep its position in the Forge arguments when changing clusters.
  const originalClusterArgIndex = sourceArgs.findIndex(
    (arg) => normalizeClusterName(arg) === normalizeClusterName(sourceCluster),
  )
  const clusterArgIndex = project === 'rhaiis'
    ? (originalClusterArgIndex >= 0 ? originalClusterArgIndex : sourceArgs.findIndex(
        (arg) => hearthOptions.some((option) => normalizeClusterName(option.name) === normalizeClusterName(arg)),
      ))
    : -1
  const fields = schema?.ui_schema?.modes.find((mode) => mode.kind === 'form')
    ?.sections.flatMap((section) => section.fields) ?? []
  const usedFields = new Set<string>()
  const argumentFields = sourceArgs.map((arg, index): UiField | undefined => {
    if (index === clusterArgIndex) return undefined
    const field = fields.find((candidate) => !candidate.maps_to && !usedFields.has(candidate.key)
      && candidate.options.some((option) => option.value === arg))
    if (field) usedFields.add(field.key)
    return field
  })

  function buildSpec(): Spec {
    const spec = { ...sourceSpec }
    delete spec.schedule
    delete spec.scheduledStartTime
    delete spec.shutdown

    const owner = getDisplayName()
    if (owner) spec.owner = owner
    spec.cluster = submissionCluster || cluster.trim()
    spec.pipeline = pipeline.trim()
    spec.exclusive = exclusive
    if (priority) spec.priority = priority
    else delete spec.priority

    const nextHardware = { ...hardware }
    if (gpuType.trim()) nextHardware.gpuType = gpuType.trim()
    else delete nextHardware.gpuType
    if (gpuCount) nextHardware.gpuCount = Number(gpuCount)
    else delete nextHardware.gpuCount
    if (Object.keys(nextHardware).length) spec.hardware = nextHardware
    else delete spec.hardware

    const env: unknown = JSON.parse(environment)
    if (!env || typeof env !== 'object' || Array.isArray(env)
      || Object.values(env).some((value) => typeof value !== 'string')) {
      throw new Error('Environment variables must be a JSON object with string values.')
    }
    if (Object.keys(env).some((key) => managedEnvKeys.has(key))) {
      throw new Error('Use Build Source to change the revision. PR metadata is managed automatically.')
    }
    const nextEnv: Spec = { ...env }
    const nextBuild = useLatestMain ? 'main' : buildSource.trim()
    if (nextBuild === originalBuild) {
      for (const key of prSourceKeys) {
        if (Object.prototype.hasOwnProperty.call(originalEnv, key)) nextEnv[key] = originalEnv[key]
      }
    }
    if (nextBuild) nextEnv.PULL_PULL_SHA = nextBuild
    if (Object.keys(nextEnv).length) spec.env = nextEnv
    else delete spec.env

    const nextArgs = args.map((arg, index) => index === clusterArgIndex ? spec.cluster : arg)
    const configOverrides = buildOverrides(overrides)
    if (project === 'rhaiis') normalizeRhaiisOverrides(configOverrides)
    spec.executionEngine = {
      ...engine,
      forge: {
        ...forge,
        args: nextArgs.filter((arg) => String(arg).trim()),
        configOverrides,
      },
    }
    return spec
  }

  let preview = ''
  try {
    preview = toYamlPreview({ apiVersion: 'fournos.dev/v1', kind: 'FournosJob', spec: buildSpec() })
  } catch {
    // Keep the form editable while an override is incomplete.
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    setError('')
    if (requiresHearth && !chosenCluster) {
      setError('Choose a valid cluster from Hearth before submitting.')
      return
    }
    if (project === 'rhaiis' && !useLatestMain && !buildSource.trim()) {
      setError('Choose a build source before submitting a RHAIIS job.')
      return
    }
    try {
      const result = await submit.mutateAsync(buildSpec())
      onSubmitted(result.redirect || `/testing/jobs/${encodeURIComponent(result.job_name)}`)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not submit the edited job.')
    }
  }

  function updateOverride(id: number, patch: Partial<OverrideField>) {
    setOverrides((rows) => rows.map((row) => row.id === id ? { ...row, ...patch } : row))
  }

  const invalidOriginalCluster = requiresHearth && hearth.data?.available && !chosenCluster
  return (
    <form className="rounded-xl border border-indigo-200 bg-white p-4 shadow-sm sm:p-5" onSubmit={handleSubmit}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-gray-900">Edit and submit as a new job</h2>
          <p className="mt-1 text-sm text-gray-500">Settings from <code>{name}</code> are prefilled. Submit creates a one-off run under your account.</p>
        </div>
        <button type="button" onClick={onClose} className="text-sm text-gray-600">Close</button>
      </div>

      <div className="my-4 grid gap-4 sm:grid-cols-2">
        <label className={label}>Project<input className={control} value={project} readOnly /></label>
        <label className={label}>Pipeline
          <select className={control} required value={pipeline} onChange={(event) => setPipeline(event.target.value)}>
            {!pipeline && <option value="">Choose a pipeline</option>}
            {[...new Set([pipeline, ...(pipelines ?? [])].filter(Boolean))].map((key) => <option key={key}>{key}</option>)}
          </select>
        </label>
        <div>
          <label htmlFor={`${formId}-cluster`} className={label}>Cluster</label>
          <ClusterCombobox
            inputId={`${formId}-cluster`}
            value={cluster}
            onChange={setCluster}
            clusterOptions={clusters}
            clusterOptionsLoading={requiresHearth && hearth.isLoading}
            clusterOptionsUnavailable={requiresHearth && (hearth.isError || hearth.data?.available === false)}
            required
          />
          {invalidOriginalCluster && <p className="mt-1 text-sm text-amber-700">Choose a cluster ID from Hearth, such as <code>hera</code>.</p>}
        </div>
        <label className={label}>Priority
          <select className={control} value={priority} onChange={(event) => setPriority(event.target.value)}>
            <FournosPriorityOptions value={priority} />
          </select>
        </label>
        <label className={label}>GPU type<input className={control} value={gpuType} onChange={(event) => setGpuType(event.target.value)} /></label>
        <label className={label}>GPU count<input className={control} type="number" min="0" step="1" value={gpuCount} onChange={(event) => setGpuCount(event.target.value)} /></label>
        <label className="flex items-center gap-2 text-sm text-gray-700 sm:col-span-2"><input type="checkbox" checked={exclusive} onChange={(event) => setExclusive(event.target.checked)} /> Exclusive (lock cluster for this job)</label>
      </div>

      <fieldset className="my-4 rounded-lg border border-gray-200 p-3">
        <legend className="px-1 text-sm font-semibold text-gray-900">Build Source</legend>
        <label className={label}>Commit SHA or release tag
          <input className={control} value={buildSource} onChange={(event) => setBuildSource(event.target.value)} disabled={useLatestMain} required={project === 'rhaiis' && !useLatestMain} />
        </label>
        <label className="mt-3 flex items-center gap-2 text-sm text-gray-700"><input type="checkbox" checked={useLatestMain} onChange={(event) => setUseLatestMain(event.target.checked)} /> Use latest main</label>
        {useLatestMain && <p className="mt-1 text-sm text-amber-700">Changes on main may cause failures and make this run harder to reproduce.</p>}
      </fieldset>

      <fieldset className="my-4 rounded-lg border border-gray-200 p-3">
        <legend className="px-1 text-sm font-semibold text-gray-900">Forge arguments</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          {args.map((arg, index) => {
            if (index === clusterArgIndex) return null
            const field = argumentFields[index]
            const listId = `${formId}-arg-${index}`
            return (
              <label key={index} className={label}>{field?.label || `Forge argument ${index + 1}`}
                <input className={control} list={field ? listId : undefined} value={arg}
                  onChange={(event) => setArgs((items) => items.map((item, i) => i === index ? event.target.value : item))} />
                {field && <datalist id={listId}>{field.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</datalist>}
              </label>
            )
          })}
        </div>
        <button type="button" className="btn-secondary mt-2" onClick={() => setArgs((items) => [...items, ''])}>Add argument</button>
      </fieldset>

      <details className="my-4 rounded-lg border border-gray-200 p-3">
        <summary className="cursor-pointer text-sm font-semibold">Environment variables</summary>
        <label className={label}>Job environment (JSON)
          <textarea className={control} rows={4} value={environment} onChange={(event) => setEnvironment(event.target.value)} />
        </label>
      </details>

      <fieldset className="my-4 space-y-3 rounded-lg border border-gray-200 p-3">
        <legend className="px-1 text-sm font-semibold text-gray-900">Config overrides</legend>
        {overrides.map((row) => (
          <div key={row.id} className="grid items-end gap-2 sm:grid-cols-[1fr_1fr_auto_auto]">
            <label className={label}>Setting<input className={control} value={row.key} onChange={(event) => updateOverride(row.id, { key: event.target.value })} required /></label>
            <label className={label}>
              {fields.find((field) => field.maps_to === row.key)?.label
                || (project === 'rhaiis' ? rhaiisOverrideLabels[row.key] : undefined) || 'Value'}
              <input className={control} value={row.value} onChange={(event) => updateOverride(row.id, { value: event.target.value })} />
            </label>
            <label className={label}>Type<select className={control} value={row.format} onChange={(event) => updateOverride(row.id, { format: event.target.value === 'json' ? 'json' : 'text' })}>
              <option value="text">Text</option><option value="json">Structured</option>
            </select></label>
            <button type="button" className="btn-secondary" onClick={() => setOverrides((rows) => rows.filter((item) => item.id !== row.id))}>Remove</button>
          </div>
        ))}
        <button type="button" className="btn-secondary" onClick={() => {
          setOverrides((rows) => [...rows, { id: nextOverrideId, key: '', value: '', format: 'text' }])
          setNextOverrideId((id) => id + 1)
        }}>Add override</button>
      </fieldset>

      {preview && <YamlPreview yaml={preview} defaultOpen={false} />}
      {error && <p role="alert" className="mt-2 text-sm text-red-600">{error}</p>}
      <div className="mt-3 flex justify-end">
        <button type="submit" disabled={submit.isPending || !submissionCluster || !project} className="btn-primary">
          {submit.isPending ? 'Submitting…' : 'Submit as new job'}
        </button>
      </div>
    </form>
  )
}
