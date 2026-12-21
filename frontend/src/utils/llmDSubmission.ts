import { JSON_SCHEMA, load } from 'js-yaml'

const PREPARE_PIPELINES = new Set(['forge-full', 'forge-prepare-test', 'forge-prepare-only'])

export function llmDVisibleValues(values: Record<string, unknown>): Record<string, unknown> {
  const topology = values.llm_d_run_kind === 'smoke' ? 'inherit' : values.llm_d_topology
  return {
    ...values,
    llm_d_topology: topology,
    llm_d_epp: values.llm_d_run_kind === 'smoke' ? '' : values.llm_d_epp,
  }
}

type EppTopology = 'single' | 'pd'
export type EppWeights = Partial<Record<EppTopology, Record<string, Record<string, number>>>>

export function llmDEppTopologies(values: Record<string, unknown>): EppTopology[] {
  if (values.llm_d_topology === 'simple') return ['single']
  if (values.llm_d_topology === 'pd') return ['pd']
  return ['single', 'pd']
}

function llmDEppOverrides(values: Record<string, unknown>) {
  const overrides: Record<string, unknown> = {}
  const { llm_d_topology: topology, llm_d_epp: epp } = values
  if (!epp) return { overrides, error: '' }

  const template = topology === 'pd' ? 'pd' : topology === 'simple' ? 'intelligentrouting' : ''
  if (epp === 'inline') {
    const raw = String(values.llm_d_epp_yaml || '').trim()
    if (!raw) return { overrides, error: 'Enter an EndpointPickerConfig YAML document.' }
    try {
      const document = load(raw, { schema: JSON_SCHEMA }) as { kind?: string; apiVersion?: string } | undefined
      if (document?.kind !== 'EndpointPickerConfig' || typeof document.apiVersion !== 'string' || !document.apiVersion.trim()) {
        return { overrides, error: 'Enter an EndpointPickerConfig YAML document with an apiVersion.' }
      }
    } catch {
      return { overrides, error: 'The EndpointPickerConfig contains invalid YAML.' }
    }
    overrides['runtime.router.config_yaml'] = raw
  } else if (epp === 'rhoai') {
    if (!template) overrides['runtime.router.recipe'] = 'installed'
  } else if (epp === 'rhoai-3.5' || epp === 'rhoai-3.6') {
    if (template) {
      const suffix = topology === 'pd' ? '-pd' : ''
      overrides[`deployments.templates.${template}.scheduler_manifest`] = `default-${epp.slice(6)}GA${suffix}.yaml`
    } else {
      overrides['runtime.router.recipe'] = epp
    }
  } else {
    const filename = epp === 'file' ? String(values.llm_d_epp_file || '').trim() : String(epp)
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.ya?ml$/.test(filename)) {
      return { overrides, error: 'Enter the EPP config filename from Forge, such as custom-epp.yaml.' }
    }
    const key = template ? `deployments.templates.${template}.scheduler_manifest` : 'runtime.router.config_file'
    overrides[key] = filename
  }

  if (epp === 'rhoai-3.6' && values.llm_d_epp_peak !== undefined && values.llm_d_epp_peak !== '') {
    const value = values.llm_d_epp_peak
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      return { overrides, error: 'Enter a positive peak prefill throughput.' }
    }
    overrides['runtime.router.peak_prefill_throughput'] = value
  }
  if (epp === 'rhoai-3.5') {
    const weights = values.llm_d_epp_weights as EppWeights | undefined
    const active = Object.fromEntries(llmDEppTopologies(values).flatMap((kind) => {
      const profiles = Object.entries(weights?.[kind] || {}).filter(([, plugins]) => Object.keys(plugins).length)
      return profiles.length ? [[kind, Object.fromEntries(profiles)]] : []
    }))
    const configured = Object.values(active).flatMap((profiles) => Object.values(profiles).flatMap(Object.values))
    if (configured.some((weight) => !Number.isFinite(weight) || weight < 0)) {
      return { overrides, error: 'Enter finite, non-negative EPP scorer weights.' }
    }
    if (configured.length > 0) overrides['runtime.router.profile_weights'] = active
  }

  return { overrides, error: '' }
}

export function llmDExperimentOverrides(values: Record<string, unknown>, pipeline: string) {
  const overrides: Record<string, unknown> = {}
  const { llm_d_topology: topology, llm_d_epp: epp } = values
  const customModel = values.llm_d_run_kind === 'benchmark' && String(values.llm_d_model_id || '').trim()
  if (customModel && (values.model || !/^[\w.-]+\/[\w.-]+$/.test(customModel))) {
    return { overrides, error: 'Choose a model preset or enter one Hugging Face ID in organization/model format.' }
  }

  // The profile name selects a Forge template and supplies its numeric topology.
  if (topology === 'simple' || topology === 'pd') {
    const counts = topology === 'simple'
      ? [values.llm_d_tp, values.llm_d_replicas]
      : [values.llm_d_decode_replicas, values.llm_d_prefill_tp, values.llm_d_decode_tp, values.llm_d_prefill_replicas]
    if (!counts.every(value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0)) {
      return { overrides, error: 'Enter positive whole numbers for replicas and tensor parallelism.' }
    }
    const [first, second, third, fourth] = counts
    const template = topology === 'pd' ? 'pd' : epp ? 'intelligentrouting' : 'simple'
    overrides['runtime.deployment_profile'] = topology === 'pd'
      ? `pd-d.x${first}-p.tp${second}-d.tp${third}-p.x${fourth}`
      : `${template}-tp${first}-x${second}`
  }

  const scheduler = llmDEppOverrides(values)
  if (scheduler.error) return scheduler
  Object.assign(overrides, scheduler.overrides)

  const catalogImage = String(values.llm_d_rhoai_catalog || '').trim()
  if ((values.llm_d_rhoai || catalogImage || values.llm_d_rhoai_channel) && !PREPARE_PIPELINES.has(pipeline)) {
    return { overrides, error: 'Choose a pipeline with a prepare phase to install a RHOAI release.' }
  }
  if (catalogImage) overrides['platform.rhoai.custom_catalog.enabled'] = true
  if (String(values.llm_d_benchconf_ref || '').trim()) {
    overrides['benchconf.custom_version.enabled'] = true
  }

  const rawYaml = String(values.llm_d_yaml || '').trim()
  if (!rawYaml) return { overrides, error: '' }
  try {
    const extra: unknown = load(rawYaml, { schema: JSON_SCHEMA })
    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) {
      return { overrides, error: 'Forge config overrides must be a YAML mapping.' }
    }
    return { overrides: { ...overrides, ...extra }, error: '' }
  } catch {
    return { overrides, error: 'Forge config overrides contain invalid YAML.' }
  }
}
