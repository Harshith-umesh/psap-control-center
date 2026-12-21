import { expect, it } from 'vitest'
import { llmDExperimentOverrides, llmDVisibleValues } from './llmDSubmission'

it('uses the Forge P/D template and keeps typed advanced overrides', () => {
  const values = llmDVisibleValues({
    llm_d_run_kind: 'benchmark',
    llm_d_topology: 'pd',
    llm_d_epp: 'precise-prefix-cache.yaml',
    llm_d_prefill_replicas: 8,
    llm_d_prefill_tp: 1,
    llm_d_decode_replicas: 2,
    llm_d_decode_tp: 4,
    llm_d_benchconf_ref: 'main',
    llm_d_yaml: 'burnin.enabled: true\nruntime.benchmark_key: [multi-turn, concurrent-8k-1k]',
  })
  expect(llmDExperimentOverrides(values, 'forge-test-only')).toEqual({
    error: '',
    overrides: {
      'runtime.deployment_profile': 'pd-d.x2-p.tp1-d.tp4-p.x8',
      'deployments.templates.pd.scheduler_manifest': 'precise-prefix-cache.yaml',
      'runtime.benchmark_key': ['multi-turn', 'concurrent-8k-1k'],
      'benchconf.custom_version.enabled': true,
      'burnin.enabled': true,
    },
  })
})

it('uses the Simple template until an EPP scheduler is selected', () => {
  const simple = { llm_d_topology: 'simple', llm_d_tp: 2, llm_d_replicas: 3 }
  expect(llmDExperimentOverrides(simple, 'forge-test-only').overrides).toEqual({
    'runtime.deployment_profile': 'simple-tp2-x3',
  })
  expect(llmDExperimentOverrides({ ...simple, llm_d_epp: 'rhoai' }, 'forge-test-only').overrides).toEqual({
    'runtime.deployment_profile': 'intelligentrouting-tp2-x3',
  })
})

it('ignores topology and EPP controls when switching to Smoke', () => {
  const values = llmDVisibleValues({ llm_d_run_kind: 'smoke', llm_d_topology: 'pd', llm_d_epp: 'file' })
  expect(llmDExperimentOverrides(values, 'forge-test-only')).toEqual({ error: '', overrides: {} })
})

it.each([
  [{ llm_d_rhoai: 'rhoai-3.6-rc2' }, /prepare phase/],
  [{ llm_d_yaml: '["a"]' }, /YAML mapping/],
  [{ llm_d_yaml: 'key: [' }, /invalid YAML/],
  [{ llm_d_topology: 'simple', llm_d_tp: 0.5, llm_d_replicas: 3 }, /whole numbers/],
  [{ llm_d_run_kind: 'benchmark', model: 'gpt-oss', llm_d_model_id: 'org/custom' }, /model preset/],
])('rejects invalid settings %j', (values, error) => {
  expect(llmDExperimentOverrides(values, 'forge-test-only').error).toMatch(error)
})
