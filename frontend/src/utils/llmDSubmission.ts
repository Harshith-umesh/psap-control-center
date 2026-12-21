import { JSON_SCHEMA, load } from 'js-yaml'

const PREPARE_PIPELINES = new Set(['forge-full', 'forge-prepare-test', 'forge-prepare-only'])

export function llmDVisibleValues(values: Record<string, unknown>): Record<string, unknown> {
  const topology = values.llm_d_run_kind === 'smoke' ? 'inherit' : values.llm_d_topology
  return {
    ...values,
    llm_d_topology: topology,
    llm_d_epp: topology === 'simple' || topology === 'pd' ? values.llm_d_epp : '',
  }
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

    if (epp && epp !== 'rhoai') {
      const filename = epp === 'file' ? String(values.llm_d_epp_file || '').trim() : String(epp)
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.ya?ml$/.test(filename)) {
        return { overrides, error: 'Enter the EPP config filename from Forge, such as custom-epp.yaml.' }
      }
      overrides[`deployments.templates.${template}.scheduler_manifest`] = filename
    }
  }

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
