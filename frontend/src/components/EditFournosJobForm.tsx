import { useId, useState, type FormEvent, type SetStateAction } from 'react'
import { useEditSubmitJob, useForgeProjects, useGithubReleases, usePipelines, useProjectUiSchema } from '../hooks/useFournos'
import { useHearthClusters } from '../hooks/useHearth'
import { getDisplayName } from '../stores/authStore'
import type { UiField, UiOption } from '../types'
import { filterRhaiisSingleClusters, getHearthClusterOptions, normalizeClusterName } from '../utils/cptClusterOptions'
import { toYamlPreview } from '../utils/fournosJobPreview'
import {
  formatForgeOverrideLines, normalizeRhaiisOverrides, parseRhaiisOverrideLines, readPrefixCaching,
  RHAIIS_PREFIX_CACHE_KEYS, RHAIIS_WORKLOAD_KEYS, tensorParallelOverrideKey, writePrefixCaching,
} from '../utils/rhaiisOverrides'
import ClusterCombobox from './ClusterCombobox'
import FieldControl, { isFieldVisible, rawOptionValue, resolveMapsTo, visibleOptions } from './SchemaFieldControl'
import { getProjectSubmitAdapter, RhaiisAdvancedOverrides, setTensorParallelOverride } from './rhaiis/rhaiisSubmitAdapter'
import YamlPreview from './YamlPreview'
import { FournosPriorityOptions } from './FournosPriorityOptions'

type Spec = Record<string, unknown>

function asObject(value: unknown): Spec {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Spec : {}
}

function choiceValue(field: UiField, value: string): unknown {
  if (field.maps_to === 'tests.rhaiis.model_key' && value === '__custom_model__') return 'custom'
  if (field.maps_to === 'tests.rhaiis.workload_key' && value === '__custom_workload__') return 'custom'
  return rawOptionValue(field, value)
}

function choiceOptions(choices: UiOption[], selected: string[]): UiOption[] {
  return [...choices, ...selected.filter((value) => !choices.some((option) => option.value === value))
    .map((value) => ({ value, label: `${value} (from source job)`, overrides: {}, extra: {} }))]
}

function overrideKey(field: UiField, values: Spec, project: string): string | undefined {
  if (project === 'rhaiis') {
    if (field.key === 'workload') return RHAIIS_WORKLOAD_KEYS
    if (field.key === 'slack_member_id') return 'tests.rhaiis.slack_user'
    if (field.key === 'tp_size') return tensorParallelOverrideKey(values.engine)
  }
  if (!field.maps_to) return undefined
  for (const [, reference] of field.maps_to.matchAll(/\{(\w+)\}/g)) {
    if (!values[reference]) return undefined
  }
  return resolveMapsTo(field.maps_to, values)
}

function inputValue(field: UiField, raw: unknown): unknown {
  const value = raw ?? field.default
  if (field.type === 'boolean') return value === true || value === 'true'
  if (field.type === 'number') return typeof value === 'number' || typeof value === 'string' ? value : ''
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}

const customFieldKeys: Record<string, string> = {
  custom_model_name: 'models.custom.name',
  custom_model_id: 'models.custom.hf_model_id',
  custom_workload_data: 'workloads.custom.data',
  custom_workload_concurrencies: 'workloads.custom.rates',
  custom_workload_max_seconds: 'workloads.custom.max_seconds',
  custom_workload_samples: 'workloads.custom.samples',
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
  const [sourceOverrides] = useState(() => {
    const originalOverrides = { ...asObject(forge.configOverrides) }
    if (project === 'rhaiis') {
      normalizeRhaiisOverrides(originalOverrides)
      if (originalOverrides['tests.rhaiis.slack_member_id'] && !originalOverrides['tests.rhaiis.slack_user']) {
        originalOverrides['tests.rhaiis.slack_user'] = originalOverrides['tests.rhaiis.slack_member_id']
      }
      delete originalOverrides['tests.rhaiis.slack_member_id']
    }
    return originalOverrides
  })
  const [overrideUpdates, setOverrideUpdates] = useState<Spec>({})
  const overrides = { ...sourceOverrides, ...overrideUpdates }
  const [advancedDraft, setAdvancedDraft] = useState<{ text: string; originalKeys: string[] }>()
  const [compareEnabled, setCompareEnabled] = useState(Boolean(sourceOverrides['tests.rhaiis.compare_version']))
  const [error, setError] = useState('')
  const submit = useEditSubmitJob(name)
  const { data: pipelines } = usePipelines()
  const { data: schema, isLoading: schemaLoading } = useProjectUiSchema(project || undefined)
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
    const mappedKey = overrideKey(field, {}, project)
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
    const raw = (mappedKey ? overrides[mappedKey] : undefined) ?? inherited
    const selected = (Array.isArray(raw) ? raw : [raw]).flatMap((value) => {
      const option = toOption(value) ?? (typeof value === 'string' ? value : '')
      return option ? [option] : []
    })
    return { field, mappedKey, bindings, selected, value: multiple ? selected : selected[0] ?? '' }
  })
  const choiceValues = Object.fromEntries(choices.map(({ field, value }) => [field.key, value]))
  const activeEngine = choiceValues.engine
  const customModel = choiceValues.model === '__custom_model__'
  const customWorkload = Array.isArray(choiceValues.workload) && choiceValues.workload.includes('__custom_workload__')
  const runSettings = fields.flatMap((field): { field: UiField; value: unknown }[] => {
    if (!['boolean', 'text', 'number', 'textarea'].includes(field.type)) return []
    if (requiresHearth && field.key === 'compare_versions') return [{ field, value: compareEnabled }]
    if (requiresHearth && field.key === 'prefix_caching') return [{ field, value: readPrefixCaching(overrides, activeEngine) }]
    const key = overrideKey(field, choiceValues, project)
    if (!key) return []
    const inherited = field.key === 'tp_size' && typeof activeEngine === 'string'
      ? adapter?.getDerivedState({ cluster }, fields, choiceValues).tpSize
      : presetFills[field.key]
    return [{ field, value: inputValue(field, overrides[key] ?? inherited) }]
  })
  const values: Spec = {
    ...choiceValues,
    ...Object.fromEntries(runSettings.map(({ field, value }) => [field.key, value])),
    gpu_count: Number(gpuCount),
  }
  const managedKeys = new Set([...choices, ...runSettings].map(({ field }) => overrideKey(field, values, project)))
  if (requiresHearth && fields.some((field) => field.key === 'prefix_caching')) {
    for (const key of RHAIIS_PREFIX_CACHE_KEYS) managedKeys.add(key)
  }
  if (requiresHearth && fields.some((field) => field.key === 'compare_versions')) {
    managedKeys.add('rhaiis.compare_versions.enabled')
  }
  if (requiresHearth && (customModel || customWorkload)) {
    for (const [key, configKey] of Object.entries(customFieldKeys)) {
      if (key.startsWith('custom_model') ? !customModel : !customWorkload) continue
      managedKeys.add(configKey)
      const saved = overrides[configKey]
      values[key] = Array.isArray(saved) ? saved.join(',') : saved
    }
    if (customModel) {
      const key = tensorParallelOverrideKey(activeEngine)
      managedKeys.add(key)
      values.custom_model_tp = overrides[key] ?? 1
    }
  }
  const advanced = Object.fromEntries(Object.entries(overrides).filter(([key, value]) => !managedKeys.has(key) && value !== undefined))
  const advancedText = advancedDraft?.text ?? formatForgeOverrideLines(advanced)
  const customFieldsValid = (!customModel || Boolean(String(values.custom_model_id ?? '').trim()))
    && (!customWorkload || (Boolean(String(values.custom_workload_data ?? '').trim())
      && Boolean(String(values.custom_workload_concurrencies ?? '').trim())))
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
    if (requiresHearth && field.key === 'engine' && values.prefix_caching !== undefined) {
      const prefix: Spec = {}
      writePrefixCaching(prefix, rawValue, values.prefix_caching === true)
      for (const key of RHAIIS_PREFIX_CACHE_KEYS) updated[key] = prefix[key]
    }
    if (requiresHearth && field.key === 'model' && selected.length) {
      const sizing = adapter?.handleFieldChange({ field, value, values: choiceValues, modelField: field, autoEngineVersion: '' })
      const tp = sizing?.updates.tp_size
      if (typeof tp === 'number' && value !== '__custom_model__') {
        setTensorParallelOverride(updated, choiceValues.engine, tp)
        setGpuCount(String(Math.max(Number(gpuCount) || 0, tp)))
      }
    }
    setOverrideUpdates((previous) => ({ ...previous, ...updated }))
  }

  function changeSetting(field: UiField, value: unknown) {
    if (requiresHearth && field.key === 'prefix_caching') {
      const updated: Spec = {}
      writePrefixCaching(updated, activeEngine, value === true)
      setOverrideUpdates((previous) => ({
        ...previous, ...Object.fromEntries(RHAIIS_PREFIX_CACHE_KEYS.map((key) => [key, updated[key]])),
      }))
      return
    }
    if (requiresHearth && field.key === 'compare_versions') {
      setCompareEnabled(value === true)
      if (!value) setOverrideUpdates((previous) => ({ ...previous, 'tests.rhaiis.compare_version': undefined }))
      return
    }
    const key = overrideKey(field, values, project)
    if (!key) return
    if (requiresHearth && field.key === 'agent_analysis' && value === true) setCompareEnabled(true)
    if (requiresHearth && field.key === 'tp_size') {
      setGpuCount((previous) => String(Math.max(Number(previous) || 1, Number(value) || 1)))
    }
    setOverrideUpdates((previous) => ({ ...previous, [key]: value === '' ? undefined : value }))
  }

  function changeCustomField(key: string, value: unknown) {
    if (key === 'advanced_overrides') {
      setAdvancedDraft((previous) => ({ text: String(value), originalKeys: previous?.originalKeys ?? Object.keys(advanced) }))
      return
    }
    const configKey = customFieldKeys[key]
    if (!configKey) return
    const next = key === 'custom_workload_concurrencies' && value
      ? String(value).split(',').map((item) => Number(item.trim()) || 0) : value
    setOverrideUpdates((previous) => ({ ...previous, [configKey]: next === '' ? undefined : next }))
  }

  function changeCustomSizing(update: SetStateAction<Spec>) {
    const next = typeof update === 'function' ? update(values) : update
    if (next.custom_model_tp === values.custom_model_tp) return
    const tp = Number(next.custom_model_tp) || 1
    setOverrideUpdates((previous) => ({ ...previous, [tensorParallelOverrideKey(activeEngine)]: tp }))
    setGpuCount(String(next.gpu_count))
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
    const configOverrides = { ...sourceOverrides }
    for (const key of advancedDraft?.originalKeys ?? []) delete configOverrides[key]
    for (const [key, value] of Object.entries(overrideUpdates)) {
      if (value === undefined) delete configOverrides[key]
      else configOverrides[key] = value
    }
    if (advancedDraft) Object.assign(configOverrides, parseRhaiisOverrideLines(advancedDraft.text))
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
    if (requiresHearth && !useLatestMain && !buildSource.trim()) {
      setError('Choose a build source before submitting a RHAIIS job.')
      return
    }
    if (!customFieldsValid) {
      setError('Complete the required custom model or workload fields before submitting.')
      return
    }
    try {
      const result = await submit.mutateAsync(buildSpec())
      onSubmitted(result.redirect || `/testing/jobs/${encodeURIComponent(result.job_name)}`)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not submit the edited job.')
    }
  }

  const invalidOriginalCluster = requiresHearth && hearth.data?.available && !chosenCluster
  const derived = adapter?.getDerivedState({ cluster, clusterGpuType: gpuType }, fields, values)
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

      {(choices.length > 0 || runSettings.length > 0) && <fieldset className="my-4 space-y-4">
        <legend className="px-1 text-sm font-semibold text-gray-900">Project options</legend>
        {(formMode?.sections ?? [{ id: 'presets', label: '', fields }]).map((section) => {
          const controls = section.fields.flatMap((field) => {
            const choice = choices.find((item) => item.field.key === field.key)
            const setting = runSettings.find((item) => item.field.key === field.key)
            if ((!choice && !setting) || !isFieldVisible(field, values)) return []
            const presentation = adapter && formMode ? adapter.fieldPresentation(field, values, formMode) : undefined
            return presentation?.hidden ? [] : [{ field, choice, presentation }]
          })
          if (!controls.length) return null
          const sectionLabel = adapter?.sectionLabel(section) || section.label
          return (
            <fieldset key={section.id} className="space-y-3 rounded-lg border border-gray-200 p-4">
              {sectionLabel && <legend className="px-1 text-sm font-semibold text-gray-900">{sectionLabel}</legend>}
              <div className="grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
                {controls.map(({ field, choice, presentation }) => {
                  const id = `${formId}-setting-${field.key}`
                  const grouped = field.type === 'radio' || field.type === 'multiselect'
                  const options = choiceOptions(visibleOptions(field, values), choice?.selected ?? [])
                  const fieldLabel = presentation?.label || field.label || field.key
                  return (
                    <div key={field.key} className={field.type === 'textarea' || ['model', 'workload'].includes(field.key) ? 'sm:col-span-2' : undefined}>
                      {grouped
                        ? <span id={id} className={label}>{fieldLabel}</span>
                        : <label htmlFor={id} className={label}>{fieldLabel}</label>}
                      <FieldControl field={field} value={values[field.key]}
                        options={adapter?.orderFieldOptions?.(field, options) ?? options}
                        inputId={grouped ? undefined : id} labelledBy={grouped ? id : undefined}
                        disabled={presentation?.disabled}
                        onChange={(next) => choice ? changeChoice(choice, next) : changeSetting(field, next)} />
                      {field.help && <p className="mt-1 text-xs text-gray-400">{field.help}</p>}
                      {derived && adapter?.renderFieldExtras({
                        field, values, derived,
                        setFieldValue: changeCustomField, setValues: changeCustomSizing,
                      })}
                    </div>
                  )
                })}
              </div>
            </fieldset>
          )
        })}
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

      <div className="my-4">
        {schemaLoading ? (
          <p className="text-sm text-gray-500">Loading saved project settings…</p>
        ) : requiresHearth ? (
          <RhaiisAdvancedOverrides value={advancedText} onChange={(text) => changeCustomField('advanced_overrides', text)} />
        ) : (
          <label className={label}>Config Overrides
            <textarea className={`${control} font-mono`} rows={4} placeholder="key: value (one per line)"
              value={advancedText} onChange={(event) => changeCustomField('advanced_overrides', event.target.value)} />
          </label>
        )}
      </div>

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
