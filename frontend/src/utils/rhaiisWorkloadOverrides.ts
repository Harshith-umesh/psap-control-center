export const RHAIIS_WORKLOAD_KEYS = 'tests.rhaiis.workload_keys'
const LEGACY_KEY = 'tests.rhaiis.workload_key'

/** Keep previews and old edit drafts aligned with the RHAIIS submit API. */
export function normalizeRhaiisWorkloadOverride(overrides: Record<string, unknown>): void {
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
