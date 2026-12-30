import { JSON_SCHEMA, load } from 'js-yaml'

export const RHAIIS_WORKLOAD_KEYS = 'tests.rhaiis.workload_keys'
const LEGACY_KEY = 'tests.rhaiis.workload_key'

const VLLM_PREFIX_ON = 'rhaiis.engines.vllm.args.enable-prefix-caching'
const VLLM_PREFIX_OFF = 'rhaiis.engines.vllm.args.no-enable-prefix-caching'
const SGLANG_PREFIX_OFF = 'rhaiis.engines.sglang.args.disable-radix-cache'
const TRTLLM_PREFIX_ON = 'rhaiis.engines.trtllm.trtllm_config.kv_cache_config.enable_block_reuse'
export const RHAIIS_PREFIX_CACHE_KEYS = [VLLM_PREFIX_ON, VLLM_PREFIX_OFF, SGLANG_PREFIX_OFF, TRTLLM_PREFIX_ON]

export function readPrefixCaching(overrides: Record<string, unknown>, engine: unknown): boolean {
  if (engine === 'sglang') return overrides[SGLANG_PREFIX_OFF] !== true
  if (engine === 'trtllm') return overrides[TRTLLM_PREFIX_ON] !== false
  return overrides[VLLM_PREFIX_OFF] !== true && overrides[VLLM_PREFIX_ON] !== false
}

export function writePrefixCaching(overrides: Record<string, unknown>, engine: unknown, enabled: boolean): void {
  for (const key of RHAIIS_PREFIX_CACHE_KEYS) delete overrides[key]
  if (engine === 'sglang') overrides[SGLANG_PREFIX_OFF] = !enabled
  else if (engine === 'trtllm') overrides[TRTLLM_PREFIX_ON] = enabled
  else overrides[enabled ? VLLM_PREFIX_ON : VLLM_PREFIX_OFF] = true
}

export function tensorParallelOverrideKey(engine: unknown): string {
  if (engine === 'sglang') return 'rhaiis.engines.sglang.args.tp-size'
  if (engine === 'trtllm') return 'rhaiis.engines.trtllm.args.tp_size'
  return 'rhaiis.engines.vllm.args.tensor-parallel-size'
}

// Keep the types of old saved drafts aligned with the submit API. Text
// overrides (including image tags, version labels and env vars) stay text.
const BOOLEAN_OVERRIDES = [
  'tests.rhaiis.warmup',
  'tests.rhaiis.run_benchmark',
  'tests.rhaiis.slack_notify_always',
  'rhaiis.profiler.enabled',
  'rhaiis.agent_analysis.enabled',
  'caliper.postprocess.csv_dashboard.enabled',
  'rhaiis.engines.vllm.args.enable-prefix-caching',
  'rhaiis.engines.vllm.args.no-enable-prefix-caching',
  'rhaiis.engines.vllm.args.enable-auto-tool-choice',
  'rhaiis.engines.vllm.args.enable-expert-parallel',
  'rhaiis.engines.vllm.args.language-model-only',
  'rhaiis.engines.vllm.args.no-enable-flashinfer-autotune',
  'rhaiis.engines.vllm.args.no-enable-log-requests',
  'rhaiis.engines.vllm.args.trust-remote-code',
  'rhaiis.engines.sglang.args.disable-radix-cache',
  'rhaiis.engines.trtllm.trtllm_config.kv_cache_config.enable_block_reuse',
]

const NUMBER_OVERRIDES = [
  'rhaiis.engines.vllm.args.tensor-parallel-size',
  'rhaiis.engines.sglang.args.tp-size',
  'rhaiis.engines.trtllm.args.tp_size',
  'workloads.custom.max_seconds',
  'workloads.custom.samples',
  'rhaiis.profiler.max_seconds',
]

export function normalizeRhaiisOverrides(overrides: Record<string, unknown>): void {
  for (const key of BOOLEAN_OVERRIDES) {
    const value = overrides[key]
    if (typeof value === 'string' && /^(true|false)$/i.test(value.trim())) {
      overrides[key] = value.trim().toLowerCase() === 'true'
    }
  }
  for (const key of NUMBER_OVERRIDES) {
    const value = overrides[key]
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
      overrides[key] = Number(value)
    }
  }
  const rates = overrides['workloads.custom.rates']
  if (typeof rates === 'string') {
    try {
      const parsed: unknown = JSON.parse(rates)
      if (Array.isArray(parsed)) overrides['workloads.custom.rates'] = parsed
    } catch {
      // The API reports invalid values instead of launching an invalid job.
    }
  }
  normalizeWorkloadOverride(overrides)
}

/** Format saved override values for the same one-line editor used on Submit. */
export function formatForgeOverrideLines(overrides: Record<string, unknown>): string {
  return Object.entries(overrides).map(([key, value]) => `${key}: ${JSON.stringify(value) ?? 'null'}`).join('\n')
}

function normalizeWorkloadOverride(overrides: Record<string, unknown>): void {
  if (!(RHAIIS_WORKLOAD_KEYS in overrides) && !(LEGACY_KEY in overrides)) return
  let value = RHAIIS_WORKLOAD_KEYS in overrides
    ? overrides[RHAIIS_WORKLOAD_KEYS] : overrides[LEGACY_KEY]
  if (typeof value === 'string') {
    value = value.trim()
    if (typeof value === 'string' && (value.startsWith('[') || value.startsWith('"'))) {
      try {
        value = JSON.parse(value)
      } catch {
        // Keep malformed user input so the backend can return a validation error.
      }
    }
  }
  if (typeof value === 'string' && !value.startsWith('[') && !value.startsWith('"')) {
    value = value ? [value] : []
  }
  delete overrides[LEGACY_KEY]
  overrides[RHAIIS_WORKLOAD_KEYS] = value ?? []
}

/** Parse the same key/value format used by FourNos advanced overrides. */
export function parseRhaiisOverrideLines(raw: string): Record<string, unknown> {
  return Object.fromEntries(raw.split('\n').flatMap((line) => {
    const index = line.indexOf(':')
    if (index < 1 || line.trimStart().startsWith('#')) return []
    const key = line.slice(0, index).trim()
    const text = line.slice(index + 1).trim()
    if (!key) return []
    try {
      const value = load(text, { schema: JSON_SCHEMA }) ?? null
      JSON.stringify(value) // Reject recursive YAML aliases before building a job.
      return [[key, value]]
    } catch {
      return [[key, text]]
    }
  }))
}
