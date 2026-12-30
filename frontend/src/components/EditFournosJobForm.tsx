import { useId, useRef, useState, type FormEvent } from 'react'
import { useEditSubmitJob, useForgeProjects, useGithubReleases, usePipelines, useProjectUiSchema } from '../hooks/useFournos'
import { useHearthClusters } from '../hooks/useHearth'
import { getDisplayName } from '../stores/authStore'
import type { UiField, UiOption } from '../types'
import { filterRhaiisSingleClusters, getHearthClusterOptions, normalizeClusterName } from '../utils/cptClusterOptions'
import { toYamlPreview } from '../utils/fournosJobPreview'
import { normalizeRhaiisOverrides, RHAIIS_WORKLOAD_KEYS } from '../utils/rhaiisOverrides'
import ClusterCombobox from './ClusterCombobox'
import FieldControl, { isFieldVisible, rawOptionValue, visibleOptions } from './SchemaFieldControl'
import { getProjectSubmitAdapter, setTensorParallelOverride } from './rhaiis/rhaiisSubmitAdapter'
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

function readOverride(row: OverrideField | undefined): unknown {
  if (!row || row.format === 'text') return row?.value
  try {
    return JSON.parse(row.value)
  } catch {
    return undefined
  }
}

function choiceValue(field: UiField, value: string): unknown {
  if (field.maps_to === 'tests.rhaiis.model_key' && value === '__custom_model__') return 'custom'
  if (field.maps_to === 'tests.rhaiis.workload_key' && value === '__custom_workload__') return 'custom'
  return rawOptionValue(field, value)
}

function choiceOptions(choices: UiOption[], selected: string[]): UiOption[] {
  const available = choices.filter((option) =>
    !['__custom_model__', '__custom_workload__'].includes(option.value) || selected.includes(option.value),
  )
  return [...available, ...selected.filter((value) => !available.some((option) => option.value === value))
    .map((value) => ({ value, label: `${value} (from source job)`, overrides: {}, extra: {} }))]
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
  const nextOverrideId = useRef(overrides.length)
  const [error, setError] = useState('')
  const submit = useEditSubmitJob(name)
  const { data: pipelines } = usePipelines()
  const { data: schema } = useProjectUiSchema(project || undefined)
  const { data: projects } = useForgeProjects()
  const requiresHearth = project === 'rhaiis'
  const { data: releases } = useGithubReleases(requiresHearth)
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
  const formMode = schema?.ui_schema?.modes.find((mode) => mode.id === 'single' && mode.kind === 'form')
    ?? schema?.ui_schema?.modes.find((mode) => mode.kind === 'form')
  const fallbackPresets = !requiresHearth ? projects?.find((item) => item.name === project)?.presets : undefined
  const fields: UiField[] = formMode?.sections.flatMap((section) => section.fields) ?? (fallbackPresets?.length ? [{
    key: 'preset', label: 'Preset', type: 'select', required: false,
    help: '', placeholder: '', restrict_if: [],
    options: fallbackPresets.map((preset) => ({ value: preset, label: preset, overrides: {}, extra: {} })),
  }] : [])
  const presetFills = formMode?.quick_presets?.find((preset) => args.includes(preset.key))?.fills ?? {}
  const adapter = getProjectSubmitAdapter(project)
  const assignedArguments = new Set([clusterArgIndex])
  const choices = fields.filter((field) => field.options.length > 0
    && ['select', 'radio', 'multiselect'].includes(field.type)
    && !field.maps_to?.includes('{')).map((field) => {
    const mappedKey = field.maps_to === 'tests.rhaiis.workload_key' && requiresHearth
      ? RHAIIS_WORKLOAD_KEYS : field.maps_to
    const toOption = (raw: unknown) => field.options.find((option) =>
      option.value === raw || choiceValue(field, option.value) === raw,
    )?.value
    const multiple = field.type === 'multiselect'
    const matches = args.flatMap((arg, index) => {
      if (assignedArguments.has(index)) return []
      const value = toOption(arg) ?? (requiresHearth && field.key === 'model' ? toOption(arg.replace(/\/tp\d+$/i, '')) : undefined)
      return value === undefined ? [] : [{ index, value }]
    })
    const bindings = multiple ? matches : matches.slice(0, 1)
    for (const binding of bindings) assignedArguments.add(binding.index)
    const inherited = bindings.length ? bindings.map(({ value }) => value) : presetFills[field.key]
    const raw = readOverride(overrides.find((row) => row.key === mappedKey)) ?? inherited
    const selected = (Array.isArray(raw) ? raw : [raw]).flatMap((value) => {
      const option = toOption(value) ?? (typeof value === 'string' ? value : '')
      return option ? [option] : []
    })
    return { field, mappedKey, bindings, selected, value: multiple ? selected : selected[0] ?? '' }
  })
  const choiceValues = Object.fromEntries(choices.map(({ field, value }) => [field.key, value]))
  const extraArguments = args.map((arg, index) => ({ arg, index })).filter(({ index }) => !assignedArguments.has(index))
  const gpuOptions = chosenCluster?.gpu_short_names ?? []

  function changeCluster(value: string) {
    setCluster(value)
    const target = clusters?.find((option) => normalizeClusterName(option.name) === normalizeClusterName(value))
    if (target && target.name !== chosenCluster?.name && target.gpu_short_names?.length) {
      const shortNames = target.gpu_short_names
      setGpuType((previous) => shortNames.includes(previous) ? previous : shortNames.length === 1 ? shortNames[0] : '')
    }
  }

  function changeChoice(choice: typeof choices[number], value: unknown) {
    const { field, mappedKey, bindings } = choice
    const selected = (Array.isArray(value) ? value : [value]).filter((item): item is string =>
      typeof item === 'string' && item.length > 0,
    )
    if (field.required && choice.selected.length && !selected.length) return
    if (!mappedKey || bindings.length) {
      setArgs((items) => {
        const next = [...items]
        bindings.forEach(({ index }, position) => { next[index] = selected[position] ?? '' })
        return [...next, ...selected.slice(bindings.length)]
      })
    }
    if (!mappedKey) return
    const rawValue = field.type === 'multiselect'
      ? selected.flatMap((item) => choiceValue(field, item))
      : selected[0] ? choiceValue(field, selected[0]) : undefined
    const updated: Spec = { [mappedKey]: rawValue }
    if (requiresHearth && field.key === 'model' && selected.length) {
      const sizing = adapter?.handleFieldChange({ field, value, values: choiceValues, modelField: field, autoEngineVersion: '' })
      const tp = sizing?.updates.tp_size
      if (typeof tp === 'number' && value !== '__custom_model__') {
        setTensorParallelOverride(updated, choiceValues.engine, tp)
        setGpuCount(String(Math.max(Number(gpuCount) || 0, tp)))
      }
    }
    const updates = Object.entries(updated).map(([key, rawValue]) => ({ key, rawValue, id: nextOverrideId.current++ }))
    setOverrides((rows) => {
      const retained = rows.filter((row) => !Object.prototype.hasOwnProperty.call(updated, row.key))
      const replaced = updates.flatMap(({ key, rawValue, id }) => rawValue === undefined ? [] : [{
        id: rows.find((row) => row.key === key)?.id ?? id,
        key,
        value: typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue),
        format: typeof rawValue === 'string' ? 'text' as const : 'json' as const,
      }])
      return [...retained, ...replaced]
    })
  }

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
            onChange={changeCluster}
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
        <label className={label}>GPU type
          {gpuOptions.length > 0 ? (
            <select className={control} value={gpuType} onChange={(event) => setGpuType(event.target.value)}>
              <option value="">None</option>
              {gpuType && !gpuOptions.includes(gpuType) && <option>{gpuType}</option>}
              {gpuOptions.map((option) => <option key={option}>{option}</option>)}
            </select>
          ) : (
            <input className={control} value={gpuType} onChange={(event) => setGpuType(event.target.value)} />
          )}
        </label>
        <label className={label}>GPU count<input className={control} type="number" min="0" step="1" value={gpuCount} onChange={(event) => setGpuCount(event.target.value)} /></label>
        <label className="flex items-center gap-2 text-sm text-gray-700 sm:col-span-2"><input type="checkbox" checked={exclusive} onChange={(event) => setExclusive(event.target.checked)} /> Exclusive (lock cluster for this job)</label>
      </div>

      <fieldset className="my-4 rounded-lg border border-gray-200 p-3">
        <legend className="px-1 text-sm font-semibold text-gray-900">Build Source</legend>
        <label className={label}>Commit SHA or release tag
          <input className={control} value={buildSource} onChange={(event) => setBuildSource(event.target.value)} disabled={useLatestMain} required={project === 'rhaiis' && !useLatestMain} />
        </label>
        {requiresHearth && !!releases?.length && (
          <label className={`${label} mt-3`}>Published Forge releases
            <select className={control} disabled={useLatestMain}
              value={releases.some((release) => release.tag_name === buildSource) ? buildSource : ''}
              onChange={(event) => setBuildSource(event.target.value)}>
              <option value="">Select a release tag</option>
              {releases.map((release) => <option key={release.tag_name} value={release.tag_name}>
                {release.name || release.tag_name}{release.prerelease ? ' (pre-release)' : ''}
              </option>)}
            </select>
          </label>
        )}
        <label className="mt-3 flex items-center gap-2 text-sm text-gray-700"><input type="checkbox" checked={useLatestMain} onChange={(event) => setUseLatestMain(event.target.checked)} /> Use latest main</label>
        {useLatestMain && <p className="mt-1 text-sm text-amber-700">Changes on main may cause failures and make this run harder to reproduce.</p>}
      </fieldset>

      {choices.length > 0 && <fieldset className="my-4 rounded-lg border border-gray-200 p-3">
        <legend className="px-1 text-sm font-semibold text-gray-900">Project options</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          {choices.filter(({ field }) => isFieldVisible(field, choiceValues)).map((choice) => {
            const { field, selected, value } = choice
            const id = `${formId}-choice-${field.key}`
            const options = choiceOptions(visibleOptions(field, choiceValues), selected)
            return (
              <div key={field.key}>
                {field.type === 'select'
                  ? <label htmlFor={id} className={label}>{field.label || field.key}</label>
                  : <span id={id} className={label}>{field.label || field.key}</span>}
                <FieldControl field={field} value={value}
                  options={adapter?.orderFieldOptions?.(field, options) ?? options}
                  inputId={id} labelledBy={field.type !== 'select' ? id : undefined}
                  onChange={(next) => changeChoice(choice, next)} />
                {field.help && <p className="mt-1 text-xs text-gray-500">{field.help}</p>}
              </div>
            )
          })}
        </div>
      </fieldset>}

      <fieldset className="my-4 rounded-lg border border-gray-200 p-3">
        <legend className="px-1 text-sm font-semibold text-gray-900">{choices.length ? 'Additional Forge arguments' : 'Forge arguments'}</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          {extraArguments.map(({ arg, index }) => (
            <label key={index} className={label}>{`Forge argument ${index + 1}`}
              <input className={control} value={arg}
                onChange={(event) => setArgs((items) => items.map((item, i) => i === index ? event.target.value : item))} />
            </label>
          ))}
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
          const id = nextOverrideId.current++
          setOverrides((rows) => [...rows, { id, key: '', value: '', format: 'text' }])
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
