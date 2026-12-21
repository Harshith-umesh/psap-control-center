import { JSON_SCHEMA, load } from 'js-yaml'
import { CUSTOM_LLM_D_MODEL, llmDCanInstall, llmDEppManifest, type EppTopology, type EppWeights } from './llmDFormState'

type EppState = {
  topologies: EppTopology[]
  requiresPeak: boolean
  modelPeak?: number
  tuneWeights?: boolean
  eppWeights?: EppWeights
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function validateEppYaml(raw: string): string {
  if (!raw) return 'Enter an EndpointPickerConfig YAML document.'
  let document: unknown
  try {
    document = load(raw, { schema: JSON_SCHEMA })
  } catch {
    return 'The EndpointPickerConfig contains invalid YAML.'
  }
  if (!isRecord(document) || document.kind !== 'EndpointPickerConfig' || typeof document.apiVersion !== 'string' || !document.apiVersion.trim()) {
    return 'Enter an EndpointPickerConfig YAML document with an apiVersion.'
  }
  if (!Array.isArray(document.plugins) || !Array.isArray(document.schedulingProfiles) || !document.schedulingProfiles.length) {
    return 'EndpointPickerConfig requires plugins and schedulingProfiles lists.'
  }
  const plugins = new Set<string>()
  for (const plugin of document.plugins) {
    const name = plugin?.name ?? plugin?.type
    if (typeof plugin?.type !== 'string' || !plugin.type || typeof name !== 'string' || !name || plugins.has(name)) {
      return 'Each EPP plugin needs a type and a unique name.'
    }
    if ('parameters' in plugin) {
      const parameters: unknown = plugin.parameters
      if (!isRecord(parameters)) return 'EPP plugin parameters must be a mapping.'
      const peak = parameters.peakPrefillThroughput
      if ('peakPrefillThroughput' in parameters && (typeof peak !== 'number' || !Number.isFinite(peak) || peak <= 0)) {
        return 'Set a positive peakPrefillThroughput in the custom scheduler YAML.'
      }
    }
    plugins.add(name)
  }
  const profiles = new Set<string>()
  for (const profile of document.schedulingProfiles) {
    if (typeof profile?.name !== 'string' || !profile.name || profiles.has(profile.name) || !Array.isArray(profile.plugins)) {
      return 'Each EPP scheduling profile needs a unique name and a plugins list.'
    }
    const refs = profile.plugins.map((entry: unknown) => isRecord(entry) ? entry.pluginRef : undefined)
    if (new Set(refs).size !== refs.length || refs.some((ref: unknown) => typeof ref !== 'string' || !plugins.has(ref))) {
      return 'Each EPP scheduling profile must reference declared plugins once.'
    }
    profiles.add(profile.name)
  }
  return ''
}

function llmDEppOverrides(values: Record<string, unknown>, state: EppState) {
  const overrides: Record<string, unknown> = {}
  const { llm_d_topology: topology, llm_d_epp: epp } = values
  const template = topology === 'pd' || topology === 'intelligentrouting' ? topology : ''
  if (topology === 'simple' && epp) {
    return { overrides, error: 'Choose Single workload with EPP or Prefill/Decode to configure the scheduler.' }
  }
  if (epp === 'inline') {
    const raw = String(values.llm_d_epp_yaml || '').trim()
    const error = validateEppYaml(raw)
    if (error) return { overrides, error }
    overrides['runtime.router.config_yaml'] = raw
  } else if (epp === 'rhoai') {
    if (!template) overrides['runtime.router.recipe'] = 'installed'
  } else if (epp === 'rhoai-3.5' || epp === 'rhoai-3.6') {
    if (template) {
      overrides[`deployments.templates.${template}.scheduler_manifest`] = llmDEppManifest(epp, template === 'pd' ? 'pd' : 'single')
    } else {
      overrides['runtime.router.recipe'] = epp
    }
  } else if (epp) {
    const filename = epp === 'file' ? String(values.llm_d_epp_file || '').trim() : String(epp)
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.ya?ml$/.test(filename)) {
      return { overrides, error: 'Enter the EPP config filename from Forge, such as custom-epp.yaml.' }
    }
    if (epp === 'file' && /^(?:default-3\.[56]GA(?:-pd)?|(?:approximate|precise)-prefix-cache)\.yaml$/.test(filename)) {
      return { overrides, error: 'Select the bundled scheduler recipe from the list.' }
    }
    if (state.topologies.includes('pd') && /^(?:approximate|precise)-prefix-cache\.yaml$/.test(filename)) {
      return { overrides, error: 'Choose a Prefill/Decode scheduler recipe for this deployment.' }
    }
    const key = template ? `deployments.templates.${template}.scheduler_manifest` : 'runtime.router.config_file'
    overrides[key] = filename
  }

  if (state.requiresPeak) {
    const value = values.llm_d_epp_peak
    if (value === undefined || value === '') {
      if (state.modelPeak === undefined) return { overrides, error: 'Enter peak prefill throughput for this model.' }
    } else {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        return { overrides, error: 'Enter a positive peak prefill throughput.' }
      }
      overrides['runtime.router.peak_prefill_throughput'] = value
    }
  }
  if (epp === 'rhoai-3.5' && state.tuneWeights) {
    const weights = values.llm_d_epp_weights as EppWeights | undefined
    const active = Object.fromEntries(state.topologies.flatMap((kind) => {
      const profiles = Object.entries(weights?.[kind] || {}).flatMap(([name, plugins]) => {
        const supported = state.eppWeights?.[kind]?.[name]
        const entries = Object.entries(plugins).filter(([plugin]) =>
          !state.eppWeights || (supported && Object.prototype.hasOwnProperty.call(supported, plugin)),
        )
        return entries.length ? [[name, Object.fromEntries(entries)] as const] : []
      })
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

const FORM_CONFIG_KEYS = [
  'runtime.model_name', 'runtime.model_topology', 'runtime.deployment_profile',
  'runtime.router', 'runtime.benchmark_key', 'deployments.profiles', 'deployments.templates',
  'deployments.defaults.router_image', 'deployments.defaults.scheduler',
  'deployments.defaults.scheduler_manifest', 'deployments.defaults.simulator',
  'deployments.defaults.prefill', 'deployments.defaults.decode', 'platform.rhoai.custom_catalog',
  'platform.operators.rhods-operator',
]

function formManagedOverride(overrides: Record<string, unknown>, prefix = ''): string | undefined {
  for (const [key, value] of Object.entries(overrides)) {
    const path = prefix + key
    if (FORM_CONFIG_KEYS.some((managed) => path === managed || path.startsWith(managed + '.'))) return path
    if (!FORM_CONFIG_KEYS.some((managed) => managed.startsWith(path + '.'))) continue
    // A scalar at an ancestor would replace a managed subtree.
    const conflict = isRecord(value) ? formManagedOverride(value, path + '.') : path
    if (conflict) return conflict
  }
}

export function llmDExperimentOverrides(values: Record<string, unknown>, pipeline: string, state: EppState) {
  const overrides: Record<string, unknown> = {}
  const topology = values.llm_d_topology
  if (values.model === CUSTOM_LLM_D_MODEL && !/^[\w.-]+\/[\w.-]+$/.test(String(values.llm_d_model_id || '').trim())) {
    return { overrides, error: 'Enter a Hugging Face model ID in organization/model format.' }
  }

  // The profile name selects a Forge template and supplies its numeric topology.
  if (topology === 'simple' || topology === 'intelligentrouting' || topology === 'pd') {
    const counts = topology === 'pd'
      ? [values.llm_d_decode_replicas, values.llm_d_prefill_tp, values.llm_d_decode_tp, values.llm_d_prefill_replicas]
      : [values.llm_d_tp, values.llm_d_replicas]
    if (!counts.every(value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0)) {
      return { overrides, error: 'Enter positive whole numbers for replicas and tensor parallelism.' }
    }
    const [first, second, third, fourth] = counts
    overrides['runtime.deployment_profile'] = topology === 'pd'
      ? `pd-d.x${first}-p.tp${second}-d.tp${third}-p.x${fourth}`
      : `${topology}-tp${first}-x${second}`
  }

  const scheduler = llmDEppOverrides(values, state)
  if (scheduler.error) return scheduler
  Object.assign(overrides, scheduler.overrides)

  const catalogImage = String(values.llm_d_rhoai_catalog || '').trim()
  if ((values.llm_d_rhoai || catalogImage || values.llm_d_rhoai_channel) && !llmDCanInstall(pipeline)) {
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
    if (!isRecord(extra)) {
      return { overrides, error: 'Forge config overrides must be a YAML mapping.' }
    }
    const conflict = formManagedOverride(extra)
    if (conflict) return { overrides, error: `Use the form controls to set ${conflict}.` }
    return { overrides: { ...overrides, ...extra }, error: '' }
  } catch {
    return { overrides, error: 'Forge config overrides contain invalid YAML.' }
  }
}
