export const REPORTS_PATH = '/results/rhaiis-analysis-reports'

export function reportCatalogPath(params: URLSearchParams): string {
  const query = new URLSearchParams(params)
  query.delete('tab')
  return query.size ? `${REPORTS_PATH}?${query}` : REPORTS_PATH
}

export function isReportLocation(pathname: string, params: URLSearchParams): boolean {
  const path = pathname.replace(/\/$/, '')
  return path === REPORTS_PATH || (path === '/testing' && params.get('tab') === 'reports')
}

export const isReportId = (value: string | null): value is string => /^[0-9a-f]{64}$/.test(value ?? '')
export const isReportNoteId = (value: string | null): value is string =>
  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value ?? '')

export function reportPath(reportId: string, noteId?: string): string {
  const params = new URLSearchParams({ report: reportId })
  if (noteId) params.set('note', noteId)
  return reportCatalogPath(params)
}

/** Turn a pasted same-site report URL into a validated internal destination. */
export function reportReference(value: string, origin: string): { path: string; note: boolean } | undefined {
  if (!value.startsWith('/') && !/^https?:\/\//i.test(value)) return
  let url: URL
  try {
    url = new URL(value, origin)
  } catch {
    return
  }
  if (url.origin !== origin || !isReportLocation(url.pathname, url.searchParams)) return
  const reportId = url.searchParams.get('report')
  const noteId = url.searchParams.get('note')
  if (!isReportId(reportId) || (noteId !== null && !isReportNoteId(noteId))) return
  return { path: reportPath(reportId, noteId ?? undefined), note: noteId !== null }
}
