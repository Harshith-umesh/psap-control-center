export const isReportId = (value: string | null): value is string => /^[0-9a-f]{64}$/.test(value ?? '')
export const isReportNoteId = (value: string | null): value is string =>
  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value ?? '')

export function reportNotePath(reportId: string, noteId?: string): string {
  const params = new URLSearchParams({ tab: 'reports', report: reportId })
  if (noteId) params.set('note', noteId)
  return '/testing?' + params.toString()
}

/** Turn a pasted same-site report URL into a validated internal destination. */
export function reportReference(value: string, origin: string): { path: string; note: boolean } | undefined {
  if (!value.startsWith('/testing?') && !/^https?:\/\//i.test(value)) return
  let url: URL
  try {
    url = new URL(value, origin)
  } catch {
    return
  }
  if (url.origin !== origin || url.pathname !== '/testing' || url.searchParams.get('tab') !== 'reports') return
  const reportId = url.searchParams.get('report')
  const noteId = url.searchParams.get('note')
  if (!isReportId(reportId) || (noteId !== null && !isReportNoteId(noteId))) return
  return { path: reportNotePath(reportId, noteId ?? undefined), note: noteId !== null }
}
