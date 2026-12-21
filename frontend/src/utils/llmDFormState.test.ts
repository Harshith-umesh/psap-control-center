import { expect, it } from 'vitest'
import type { UiField } from '../types'
import { CUSTOM_LLM_D_MODEL, llmDFormState, type LlmDCatalog } from './llmDFormState'
import { llmDExperimentOverrides } from './llmDSubmission'

function field(key: string, options: Record<string, Record<string, unknown>>): UiField {
  return {
    key, label: key, type: 'select', required: false, help: '', placeholder: '', restrict_if: [],
    options: Object.entries(options).map(([value, overrides]) => ({ value, label: value, overrides, extra: {} })),
  }
}

const gemma = {
  'runtime.deployment_profile': 'gemma-3.6',
  'runtime.model_topology': { replicas: 8, tensor_parallelism: 1 },
  'runtime.router.peak_prefill_throughput': 60040,
}

const fields = [
  field('llm_d_topology', { inherit: {}, simple: {}, intelligentrouting: {}, pd: {}, profiles: {} }),
  field('llm_d_epp', {
    rhoai: {}, 'rhoai-3.5': {}, 'rhoai-3.6': {},
    'approximate-prefix-cache.yaml': {}, 'precise-prefix-cache.yaml': {}, file: {}, inline: {},
  }),
  field('smoke_preset', { 'smoke-sim': { 'runtime.deployment_profile': 'sim-x2' } }),
  field('release_recipe', { gemma: {} }),
  field('llm_d_rhoai', { 'rhoai-rc': { 'platform.rhoai.custom_catalog.enabled': true } }),
  field('additional_presets', {
    gemma,
    mixed: { 'runtime.deployment_profile': ['intelligentrouting-tp2-x4', 'pd-d.x1-p.tp1-d.tp1-p.x1'] },
  }),
]

const catalog: LlmDCatalog = {
  deployment: 'approximate',
  templates: {
    simple: { kind: 'single', scheduler: false },
    intelligentrouting: { kind: 'single', scheduler: true },
    pd: { kind: 'pd', scheduler: true },
    sim: { kind: 'sim', scheduler: false },
  },
  profiles: {
    approximate: { kind: 'single', scheduler: true, schedulerFile: 'approximate-prefix-cache.yaml' },
    'gemma-3.6': { kind: 'single', scheduler: true, needsModelSizing: true, schedulerFile: 'default-3.6GA.yaml' },
  },
  schedulerFiles: [
    'default-3.5GA.yaml', 'default-3.5GA-pd.yaml', 'default-3.6GA.yaml', 'default-3.6GA-pd.yaml',
    'approximate-prefix-cache.yaml', 'precise-prefix-cache.yaml', 'my-experiment.yaml',
  ],
  routerOptions: ['recipe', 'config_file', 'config_yaml', 'profile_weights', 'peak_prefill_throughput'],
}

const form = (values: Record<string, unknown>, pipeline = 'forge-test-only', build = catalog) =>
  llmDFormState({ llm_d_run_kind: 'benchmark', llm_d_topology: 'inherit', ...values }, pipeline, fields, build)

it('keeps the scheduler off for Simple and drops single-workload recipes from P/D', () => {
  const simple = form({ llm_d_topology: 'simple', llm_d_epp: 'rhoai-3.5' })
  expect(simple.values).toMatchObject({ llm_d_epp: '', llm_d_can_configure_epp: false, llm_d_has_epp: false })
  const pd = form({ llm_d_topology: 'pd', llm_d_epp: 'precise-prefix-cache.yaml' })
  expect(pd.values.llm_d_epp).toBe('')
  expect(pd.fieldOptions.llm_d_epp.map(({value}) => value)).toEqual(['rhoai-3.5', 'rhoai-3.6', 'file', 'inline'])
  expect(pd.topologies).toEqual(['pd'])
})

it('uses the release recipe’s effective model, topology, and 3.6 calibration', () => {
  const release = form({ llm_d_run_kind: 'release', release_recipe: 'gemma', model: 'irrelevant' })
  expect(release.deploymentNames).toEqual(['gemma-3.6'])
  expect(release.topologies).toEqual(['single'])
  expect(release.requiresPeak).toBe(true)
  expect(release.modelPeak).toBe(60040)
  expect(release.error).toBe('')
  const overrides = llmDExperimentOverrides(release.values, 'forge-test-only', release)
  expect(overrides).toEqual({ overrides: {}, error: '' })
  const custom = form({ llm_d_topology: 'profiles', deployment_profiles: ['gemma-3.6'], model: CUSTOM_LLM_D_MODEL })
  expect(custom.fieldOptions.deployment_profiles.map(({value}) => value)).toEqual(['approximate'])
  expect(custom.values.deployment_profiles).toEqual([])
})

it('offers topology-matched bundled recipes for a preset with mixed deployments', () => {
  const mixed = form({ additional_presets: ['mixed'] })
  expect(mixed.topologies).toEqual(['single', 'pd'])
  expect(mixed.fieldOptions.llm_d_epp.map(({value}) => value)).toEqual(['rhoai', 'rhoai-3.5', 'rhoai-3.6'])
})

it('uses only the manifests and scheduler features available in the chosen Forge build', () => {
  const older = { ...catalog, routerOptions: ['peak_prefill_throughput'], schedulerFiles: ['default-3.5GA-pd.yaml'] }
  const pd = form({ llm_d_topology: 'pd', llm_d_epp: 'inline' }, 'forge-test-only', older)
  expect(pd.fieldOptions.llm_d_epp.map(({value}) => value)).toEqual(['rhoai-3.5'])
  expect(pd.tuneWeights).toBe(false)
  expect(pd.values.llm_d_epp).toBe('')
  const file = form({ llm_d_topology: 'pd', llm_d_epp: 'file', llm_d_epp_file: 'removed.yaml' })
  expect(file.fieldOptions.llm_d_epp_file.map(({value}) => value)).toEqual(['my-experiment.yaml'])
  expect(file.values.llm_d_epp_file).toBe('')
})

it('keeps simulation and installation controls in the relevant pipeline and run type', () => {
  const values = { llm_d_run_kind: 'smoke', smoke_preset: 'smoke-sim', llm_d_rhoai: 'rhoai-rc', llm_d_topology: 'pd' }
  const testOnly = form(values)
  expect(testOnly.values).toMatchObject({
    llm_d_topology: 'inherit', llm_d_has_serving: false, llm_d_can_configure_epp: false,
    llm_d_can_install: false, llm_d_rhoai: '',
  })
  expect(form(values, 'forge-full').error).toMatch(/catalog image/)
  expect(form({ ...values, llm_d_rhoai_catalog: 'quay.io/org/catalog:version' }, 'forge-full').error).toBe('')
})
