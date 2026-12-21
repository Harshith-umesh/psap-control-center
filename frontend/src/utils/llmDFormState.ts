import type { UiField, UiOption } from '../types'

export const CUSTOM_LLM_D_MODEL = '__custom_model__'
const PREPARE_PIPELINES = new Set(['forge-full', 'forge-prepare-test', 'forge-prepare-only'])
const CACHE_RECIPES = ['approximate-prefix-cache.yaml', 'precise-prefix-cache.yaml'] as const

type Profile = {
  kind: 'single' | 'pd' | 'sim'
  scheduler: boolean
  schedulerFile?: string | null
  needsModelSizing?: boolean
}

export interface LlmDCatalog {
  ref?: string
  deployment: string | string[] | null
  profiles: Record<string, Profile>
  templates: Record<string, Profile>
  schedulerFiles: string[]
  routerOptions: string[]
  eppWeights?: EppWeights
}

export type EppTopology = Exclude<Profile['kind'], 'sim'>
export type EppWeights = Partial<Record<EppTopology, Record<string, Record<string, number>>>>

export function llmDCanInstall(pipeline: string): boolean {
  return PREPARE_PIPELINES.has(pipeline)
}

export function llmDEppManifest(recipe: 'rhoai-3.5' | 'rhoai-3.6', topology: EppTopology): string {
  return `default-${recipe.slice(6)}GA${topology === 'pd' ? '-pd' : ''}.yaml`
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return value ? [value] : []
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !!item) : []
}

function profileDescription(profile: Profile): string {
  if (profile.kind === 'sim') return 'Simulated inference without GPU model serving.'
  const serving = profile.kind === 'pd' ? 'Separate prefill and decode worker pools.' : 'The same replicas process prompts and generate tokens.'
  const scheduler = profile.schedulerFile ? ` Uses the ${profile.schedulerFile} scheduler config.`
    : profile.scheduler ? ' Uses the scheduler settings supplied by RHOAI.' : ' Runs with EPP disabled.'
  return serving + scheduler + (profile.needsModelSizing ? ' Replica count and GPU sizing come from the model preset.' : '')
}

export function llmDFormState(
  values: Record<string, unknown>,
  pipeline: string,
  fields: UiField[],
  catalog?: LlmDCatalog,
) {
  const fieldsByKey = Object.fromEntries(fields.map((field) => [field.key, field]))
  const canChooseRun = pipeline !== 'nightly' && pipeline !== 'forge-replot'
  const hasTestPhase = canChooseRun && pipeline !== 'forge-prepare-only'
  const runKind = canChooseRun ? values.llm_d_run_kind : ''
  const smoke = runKind === 'smoke'
  const topology = smoke || !canChooseRun ? 'inherit' : values.llm_d_topology
  const model = runKind === 'benchmark' ? values.model : ''
  const canInstall = llmDCanInstall(pipeline)
  const curated = ['model', 'smoke_preset', 'release_recipe', 'llm_d_rhoai'].flatMap(
    (key) => fieldsByKey[key]?.options.map(({ value }) => value) ?? [],
  )
  const extras = fieldsByKey.additional_presets?.options ?? []
  const allowedExtras = extras.filter(({ value, overrides }) => !curated.includes(value) && (
    canInstall || !Object.keys(overrides).some((key) =>
      key.startsWith('platform.rhoai.custom_catalog') || key.startsWith('platform.operators.rhods-operator'))
  ))
  const additional = strings(values.additional_presets).filter(
    (key) => allowedExtras.some((option) => option.value === key),
  )

  // The additional preset catalog includes inherited settings for all presets.
  // Forge still applies the actual preset arguments in this order.
  const runField = smoke ? 'smoke_preset' : runKind === 'release' ? 'release_recipe' : 'model'
  const selectedRun = runField === 'model' ? model : values[runField]
  const rhoai = canInstall ? values.llm_d_rhoai : ''
  const presetOptions = [fieldsByKey[runField]?.options, fieldsByKey.llm_d_rhoai?.options]
  const selectedPresets = [...new Set([selectedRun, rhoai, ...additional])]
  const preset = Object.assign({}, ...selectedPresets.filter(Boolean).map((key) =>
    extras.find((option) => option.value === key)?.overrides
      ?? presetOptions.flatMap((options) => options ?? []).find((option) => option.value === key)?.overrides,
  ))

  const profiles = catalog?.profiles ?? {}
  const templates = catalog?.templates ?? {}
  const modelSizing = model === CUSTOM_LLM_D_MODEL ? undefined : preset['runtime.model_topology']
  const namedOptions = catalog ? Object.entries(profiles).flatMap(([value, profile]) => (
    profile.needsModelSizing && !modelSizing ? [] : [{ value, label: value, description: profileDescription(profile), overrides: {}, extra: {} }]
  )) : fieldsByKey.deployment_profiles?.options ?? []
  const named = strings(values.deployment_profiles).filter(
    (key) => namedOptions.some((option) => option.value === key),
  )
  const explicitTemplate = topology === 'simple' || topology === 'intelligentrouting' || topology === 'pd'
    ? topology
    : undefined
  const deploymentNames = !canChooseRun ? [] : topology === 'profiles'
    ? named : strings(preset['runtime.deployment_profile'] ?? catalog?.deployment)
  const deployments = explicitTemplate
    ? [templates[explicitTemplate]]
    : deploymentNames.map((name) => profiles[name] ?? templates[name.split('-', 1)[0]])
  const resolved = deployments.filter((profile): profile is Profile => !!profile)
  const complete = resolved.length > 0 && resolved.length === deployments.length
  const needsModelSizing = resolved.some((profile) => profile.needsModelSizing) && !modelSizing
  const topologies = [...new Set(resolved.map((profile) => profile.kind).filter((kind) => kind !== 'sim'))]
  const canConfigureEpp = hasTestPhase && !smoke && complete && !needsModelSizing && resolved.every(
    (profile) => profile.kind !== 'sim' && profile.scheduler,
  )

  const files = new Set(catalog?.schedulerFiles)
  const routerOptions = new Set(catalog?.routerOptions)
  const customFiles = [...files].filter(
    (file) => !/^default-3\.[56]GA(?:-pd)?\.yaml$/.test(file) && !CACHE_RECIPES.some((recipe) => recipe === file),
  )
  const allowedRecipes = canConfigureEpp ? [
    ...(!explicitTemplate && routerOptions.has('recipe') ? ['rhoai'] : []),
    ...(topologies.length === 1 ? [
      ...(customFiles.length && (explicitTemplate || routerOptions.has('config_file')) ? ['file'] : []),
      ...(routerOptions.has('config_yaml') ? ['inline'] : []),
    ] : []),
    ...CACHE_RECIPES.filter((file) => (explicitTemplate || routerOptions.has('config_file')) &&
      topologies.every((kind) => kind === 'single') && files.has(file)),
    ...(['rhoai-3.5', 'rhoai-3.6'] as const).filter(
      (recipe) => (explicitTemplate || routerOptions.has('recipe')) &&
        (recipe === 'rhoai-3.5' || routerOptions.has('peak_prefill_throughput')) &&
        topologies.every((kind) => files.has(llmDEppManifest(recipe, kind))),
    ),
  ] : []
  const epp = typeof values.llm_d_epp === 'string' && allowedRecipes.includes(values.llm_d_epp)
    ? values.llm_d_epp : ''
  const modelPeak = model === CUSTOM_LLM_D_MODEL ? undefined : preset['runtime.router.peak_prefill_throughput']
  const requiresPeak = hasTestPhase && (epp === 'rhoai-3.6' ||
    (!epp && !smoke && resolved.some((profile) => /^default-3\.6GA(?:-pd)?\.yaml$/.test(profile.schedulerFile ?? ''))))
  const needsCatalogImage = canInstall && preset['platform.rhoai.custom_catalog.enabled'] === true &&
    !preset['platform.rhoai.custom_catalog.image'] && !String(values.llm_d_rhoai_catalog || '').trim()
  const fieldOptions: Record<string, UiOption[]> = {
    deployment_profiles: namedOptions,
    additional_presets: allowedExtras,
    llm_d_epp: fieldsByKey.llm_d_epp?.options.filter((option) => allowedRecipes.includes(option.value)) ?? [],
    llm_d_epp_file: customFiles.map((value) => ({ value, label: value, overrides: {}, extra: {} })),
  }
  if (catalog) {
    fieldOptions.llm_d_topology = fieldsByKey.llm_d_topology?.options.filter(
      ({ value }) => value === 'inherit' || (value === 'profiles' ? namedOptions.length > 0 : value in templates),
    ) ?? []
  }

  return {
    values: {
      ...values,
      model,
      additional_presets: additional,
      deployment_profiles: named,
      llm_d_run_kind: runKind,
      llm_d_can_choose_run: canChooseRun,
      llm_d_show_workloads: hasTestPhase && !smoke,
      llm_d_show_reporting: hasTestPhase && runKind === 'release',
      llm_d_has_test: hasTestPhase,
      llm_d_topology: topology,
      llm_d_epp: epp,
      llm_d_epp_file: customFiles.some((file) => file === values.llm_d_epp_file) ? values.llm_d_epp_file : '',
      llm_d_can_configure_epp: canConfigureEpp,
      llm_d_has_epp: hasTestPhase && resolved.some((profile) => profile.kind !== 'sim' && profile.scheduler),
      llm_d_has_serving: hasTestPhase && (!complete || resolved.some((profile) => profile.kind !== 'sim')),
      llm_d_can_install: canInstall,
      llm_d_rhoai: rhoai,
      llm_d_rhoai_channel: canInstall ? values.llm_d_rhoai_channel : '',
      llm_d_rhoai_catalog: canInstall ? values.llm_d_rhoai_catalog : '',
      llm_d_benchconf_ref: hasTestPhase ? values.llm_d_benchconf_ref : '',
    } as Record<string, unknown>,
    fieldOptions,
    topologies,
    tuneWeights: routerOptions.has('profile_weights'),
    eppWeights: catalog?.eppWeights,
    requiresPeak,
    modelPeak: typeof modelPeak === 'number' && Number.isFinite(modelPeak) && modelPeak > 0 ? modelPeak : undefined,
    modelName: typeof preset['runtime.model_name'] === 'string' && model !== CUSTOM_LLM_D_MODEL
      ? preset['runtime.model_name'] : null,
    deploymentNames: explicitTemplate ? [] : deploymentNames,
    error: needsModelSizing
      ? 'Choose a model preset that supplies sizing for the selected Forge deployment profiles.'
      : catalog && deployments.length > 0 && !complete
        ? 'The chosen presets reference a deployment missing from the Forge catalog.'
        : needsCatalogImage ? 'Enter a catalog image for the selected custom RHOAI release.' : '',
  }
}
