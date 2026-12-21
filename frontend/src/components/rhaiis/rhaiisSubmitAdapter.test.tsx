import { describe, expect, it } from 'vitest'
import { mergeMatrixConfigOverrides } from '../../utils/fournosJobPreview'
import type { UiField } from '../../types'
import {
  canonicalFournosGpuType,
  getProjectSubmitAdapter,
} from './rhaiisSubmitAdapter'

describe('RHAIIS submission adapter', () => {
  const adapter = getProjectSubmitAdapter('rhaiis')!

  it('normalizes registered-cluster GPU product names to Fournos short names', () => {
    expect(canonicalFournosGpuType('NVIDIA-H200')).toBe('h200')
    expect(canonicalFournosGpuType('AMD Instinct MI355X')).toBe('amd')
    expect(canonicalFournosGpuType('amd')).toBe('')
    expect(canonicalFournosGpuType('not a known accelerator')).toBe('')
  })

  it.each(['amd', 'mi355x'])('honors the discovered GPU short name %s', (shortName) => {
    const derived = adapter.getDerivedState(
      { cluster: 'mi355x', clusterGpuType: 'AMD Instinct MI355X', clusterGpuShortNames: [shortName] },
      [],
      {},
    )
    expect(derived.gpuType).toBe(shortName)
  })

  it.each([
    ['vllm', 'rhaiis.engines.vllm.args.tensor-parallel-size'],
    ['sglang', 'rhaiis.engines.sglang.args.tp-size'],
    ['trtllm', 'rhaiis.engines.trtllm.args.tp_size'],
  ])('writes the TP override for %s', (engine, expectedKey) => {
    const overrides: Record<string, string> = {}
    adapter.augmentSubmission({
      values: {
        engine,
        model: '__custom_model__',
        custom_model_id: 'org/model',
        workload: [],
      },
      derived: { gpuType: 'h200', selectedModelTp: 1, tpSize: 4, gpuCount: 4 },
      overrides,
    })

    expect(overrides[expectedKey]).toBe(4)
  })

  it('pins Qwen3-0.6B first and sorts the remaining model options alphabetically', () => {
    const options = [
      { value: 'zeta-model', label: 'Zeta Model', overrides: {}, extra: {} },
      { value: '__custom_model__', label: 'Custom model', overrides: {}, extra: {} },
      { value: 'qwen3-0.6b/tp1', label: 'Qwen3-0.6B', overrides: {}, extra: {} },
      { value: 'gpt-oss-120b', label: 'GPT-OSS-120B', overrides: {}, extra: {} },
    ]

    expect(adapter.orderFieldOptions!({ key: 'model' } as UiField, options).map((option) => option.value)).toEqual([
      'qwen3-0.6b/tp1',
      'gpt-oss-120b',
      'zeta-model',
      '__custom_model__',
    ])
  })

  it('maps custom workload concurrency input to Forge rates', () => {
    const overrides: Record<string, string> = {}
    adapter.augmentSubmission({
      values: {
        engine: 'vllm',
        workload: ['__custom_workload__'],
        custom_workload_data: 'prompt_tokens=1000,output_tokens=1000',
        custom_workload_concurrencies: '1,32,64',
      },
      derived: { gpuType: 'h200', selectedModelTp: 1, tpSize: 1, gpuCount: 1 },
      overrides,
    })

    expect(overrides['workloads.custom.rates']).toEqual([1, 32, 64])
    expect(overrides).not.toHaveProperty('workloads.custom.concurrencies')
  })

  it('writes selected and CPT workloads as arrays', () => {
    const overrides: Record<string, unknown> = {}
    adapter.augmentSubmission({
      values: { workload: ['ci-quick', '__custom_workload__'] },
      derived: { gpuType: 'h200', selectedModelTp: 1, tpSize: 1, gpuCount: 1 },
      overrides,
    })
    expect(overrides['tests.rhaiis.workload_keys']).toEqual(['ci-quick', 'custom'])
    expect(adapter.applyMatrixWorkloads?.(overrides, ['profile1', 'profile4'])).toEqual({
      'tests.rhaiis.workload_keys': ['profile1', 'profile4'],
    })
  })

  it.each([
    ['vllm', true, 'rhaiis.engines.vllm.args.enable-prefix-caching', true],
    ['vllm', false, 'rhaiis.engines.vllm.args.no-enable-prefix-caching', true],
    ['sglang', true, 'rhaiis.engines.sglang.args.disable-radix-cache', false],
    ['sglang', false, 'rhaiis.engines.sglang.args.disable-radix-cache', true],
    ['trtllm', true, 'rhaiis.engines.trtllm.trtllm_config.kv_cache_config.enable_block_reuse', true],
    ['trtllm', false, 'rhaiis.engines.trtllm.trtllm_config.kv_cache_config.enable_block_reuse', false],
  ])('writes a boolean cache override for %s (enabled=%s)', (engine, enabled, key, expected) => {
    const overrides: Record<string, unknown> = {}
    adapter.augmentSubmission({
      values: { engine, prefix_caching: enabled },
      derived: { gpuType: 'h200', selectedModelTp: 1, tpSize: 1, gpuCount: 1 },
      overrides,
    })
    expect(overrides).toEqual({ [key]: expected })
  })

  it('preserves typed advanced values and explicitly quoted text', () => {
    const overrides: Record<string, unknown> = {}
    adapter.augmentSubmission({
      values: {
        advanced_overrides: [
          'tests.rhaiis.warmup: false',
          'workloads.custom.max_seconds: 45',
          'workloads.custom.rates: [1, 4]',
          'rhaiis.env_vars.MY_FLAG: "false"',
          'tests.rhaiis.version: "123"',
        ].join('\n'),
      },
      derived: { gpuType: 'h200', selectedModelTp: 1, tpSize: 1, gpuCount: 1 },
      overrides,
    })
    expect(overrides).toEqual({
      'tests.rhaiis.warmup': false,
      'workloads.custom.max_seconds': 45,
      'workloads.custom.rates': [1, 4],
      'rhaiis.env_vars.MY_FLAG': 'false',
      'tests.rhaiis.version': '123',
    })
  })

  it('normalizes legacy workload overrides from advanced settings', () => {
    const overrides: Record<string, unknown> = {}
    adapter.augmentSubmission({
      values: { advanced_overrides: 'tests.rhaiis.workload_key: ["ci-quick"]' },
      derived: { gpuType: 'h200', selectedModelTp: 1, tpSize: 1, gpuCount: 1 },
      overrides,
    })
    expect(overrides).toEqual({ 'tests.rhaiis.workload_keys': ['ci-quick'] })
  })

  it('requires a canonical GPU type before submission', () => {
    expect(
      adapter.validate(
        {} as never,
        { workload: [] },
        { gpuType: '', selectedModelTp: 1, tpSize: 1, gpuCount: 1 },
      ),
    ).toBe(false)
  })
})

describe('matrix override precedence', () => {
  it('previews the Forge preset, selected image, and tensor parallel size for a CPT variant', () => {
    const adapter = getProjectSubmitAdapter('rhaiis')!
    const imageKey = 'rhaiis.engines.vllm.images.amd'
    const tpKey = 'rhaiis.engines.vllm.args.tensor-parallel-size'
    const preview = adapter.buildMatrixLaunchPreview!(
      { key: 'gpt-oss-120b/tp4', label: 'GPT OSS 120B', tp: 4, overrides: {} },
      'mi355x',
      { accelerator: 'amd', engine: 'vllm', engine_version: 'vllm:test', version: 'release' },
      { [imageKey]: 'catalog', 'tests.rhaiis.version': 'catalog', 'tests.rhaiis.workload_keys': ['profile6'] },
    )

    expect(preview.forgeArgs).toEqual(['amd', 'vllm', 'mi355x', 'gpt-oss-120b'])
    expect(preview.overrides).toMatchObject({
      [imageKey]: 'vllm:test',
      [tpKey]: 4,
      'tests.rhaiis.version': 'release',
      'tests.rhaiis.workload_keys': ['profile6'],
    })
  })

  it('applies explicit form and advanced overrides after pipeline defaults', () => {
    expect(
      mergeMatrixConfigOverrides(
        { shared: 'pipeline', pipelineOnly: true },
        { shared: 'user', userOnly: 'value' },
      ),
    ).toEqual({
      shared: 'user',
      pipelineOnly: 'true',
      userOnly: 'value',
    })
  })
})
