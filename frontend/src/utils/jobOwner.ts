import type { JobUserAssociation } from '../types'

/** Provider handles are lookup keys; the displayed name comes from SSO. */
export function jobOwner(job: { owner?: unknown; user_association?: JobUserAssociation | null }, fallback = '-'): string {
  return job.user_association?.display_name || String(job.owner || fallback)
}
