import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Popover } from '@headlessui/react'
import { AdjustmentsHorizontalIcon, ArrowLeftIcon, ArrowPathIcon, ChevronDownIcon } from '@heroicons/react/24/outline'
import RhaiisReportNotes from './RhaiisReportNotes'
import { isReportNoteId, reportCatalogPath } from '../utils/rhaiisReportLinks'
import { getPreferenceAccount } from '../stores/authStore'
import { rhaiisReportsApi, type RhaiisReportEntry, type RhaiisReportStatus } from '../services/api'

const facets = [
  ['model', 'Model'],
  ['candidate', 'Candidate'],
  ['baseline', 'Baseline'],
  ['cluster', 'Cluster'],
  ['accelerator', 'Accelerator'],
] as const
const statuses: Record<RhaiisReportStatus, string> = {
  ready: 'Ready',
  queued: 'Queued',
  generating: 'Generating',
  'no-report': 'No report published',
}
const timestampLabels = { generated: 'Generated', uploaded: 'S3 last modified', requested: 'Requested' }
const fieldClass = 'w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900'
const buttonClass = 'rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50'

function dateBoundary(raw: string, nextDay = false) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return ''
  const date = new Date(`${raw}T00:00:00`)
  if (Number.isNaN(date.getTime())) return ''
  if (nextDay) date.setDate(date.getDate() + 1)
  return date.toISOString()
}

function SourceJob({ report }: { report: RhaiisReportEntry }) {
  if (report.has_job || /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(report.job)) {
    const pathname = `/testing/jobs/${encodeURIComponent(report.job)}`
    const search = !report.has_job && report.status === 'ready' ? `?report=${encodeURIComponent(report.id)}` : ''
    return (
      <Link className="break-all text-indigo-600 hover:underline" to={{ pathname, search }}>{report.job}</Link>
    )
  }
  return <span className="break-all text-gray-500">{report.job || report.filename}</span>
}

export default function RhaiisReports({ authenticated }: { authenticated: boolean }) {
  const [params, setParams] = useSearchParams()
  const get = (key: string) => params.get(`report_${key}`) || ''
  const reportId = params.get('report') || ''
  const noteId = params.get('note')
  const viewer = getPreferenceAccount()
  const text = get('q')
  const [query, setQuery] = useState(text)
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(text), 250)
    return () => window.clearTimeout(timer)
  }, [text])

  const pageValue = Number(get('page'))
  const page = Number.isInteger(pageValue) && pageValue > 0 && pageValue <= 100_000 ? pageValue : 1
  const pageSize = ['25', '50', '100'].includes(get('size')) ? Number(get('size')) : 25
  const start = dateBoundary(get('from'))
  const end = dateBoundary(get('through'), true)
  const invalidRange = Boolean(start && end && start >= end)
  const status = get('status')
  const showUnpublished = get('unpublished') === '1' || status === 'no-report'
  const searchFilters: Record<string, string | number> = {
    ...Object.fromEntries(facets.map(([key]) => [key, get(key)]).filter(([, value]) => value)),
    ...(query ? { q: query } : {}),
    ...(Object.keys(statuses).includes(status) ? { status } : {}),
    include_no_report: Number(showUnpublished),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    sort: get('sort') === 'oldest' ? 'oldest' : 'newest',
    page,
    per_page: pageSize,
  }
  const client = useQueryClient()
  const watching = authenticated && !reportId && !invalidRange
  useEffect(() => {
    if (!watching) return
    const source = new EventSource('/api/v1/rhaiis/reports/events')
    const filters = { queryKey: ['rhaiis-reports', viewer] }
    let closed = false
    let timer: number | undefined
    function onCatalog() {
      if (timer !== undefined) return
      timer = window.setTimeout(async () => {
        timer = undefined
        // Cancel an older snapshot, including an initial request still in flight.
        await client.cancelQueries(filters)
        if (!closed) void client.invalidateQueries(filters)
      }, 150)
    }
    source.addEventListener('catalog', onCatalog)
    return () => {
      closed = true
      window.clearTimeout(timer)
      source.removeEventListener('catalog', onCatalog)
      source.close()
    }
  }, [client, viewer, watching])

  const list = useQuery({
    queryKey: ['rhaiis-reports', viewer, searchFilters],
    queryFn: ({ signal }) => rhaiisReportsApi.list(searchFilters, signal),
    enabled: watching,
    retry: false,
  })
  const detail = useQuery({
    queryKey: ['rhaiis-report', viewer, reportId],
    queryFn: ({ signal }) => rhaiisReportsApi.get(reportId, signal),
    enabled: authenticated && Boolean(reportId),
    retry: false,
  })

  function update(key: string, value: string, replace = false) {
    const next = new URLSearchParams(params)
    if (value) next.set(`report_${key}`, value)
    else next.delete(`report_${key}`)
    if (key === 'unpublished' && !value && status === 'no-report') next.delete('report_status')
    if (key !== 'page') next.delete('report_page')
    setParams(next, { replace })
  }

  function reportLink(id: string) {
    const next = new URLSearchParams(params)
    if (id) next.set('report', id)
    else next.delete('report')
    next.delete('note')
    return reportCatalogPath(next)
  }

  function clearFilters() {
    const next = new URLSearchParams(params)
    const filterKeys = [...facets.map(([key]) => key), 'status', 'from', 'through', 'sort', 'page']
    for (const key of filterKeys) next.delete(`report_${key}`)
    setParams(next)
  }

  if (!authenticated) {
    return <section className="card p-6"><h1 className="text-2xl font-bold text-gray-900 font-display">RHAIIS analysis reports</h1><p className="mt-2 text-sm text-gray-600">Sign in to view reports.</p></section>
  }

  if (reportId) {
    return (
      <section className="space-y-4" aria-label="RHAIIS report viewer">
        <Link to={reportLink('')} className="inline-flex items-center gap-2 text-sm font-medium text-indigo-600 hover:underline">
          <ArrowLeftIcon className="h-4 w-4" /> Back to reports
        </Link>
        {detail.isPending && <p role="status" className="text-sm text-gray-500">Loading report…</p>}
        {detail.isError && (
          <div className="space-y-2">
            <p role="alert" className="text-sm text-red-700">{detail.error.message}</p>
            <button type="button" disabled={detail.isFetching} onClick={() => { void detail.refetch() }} className={buttonClass}>Retry</button>
          </div>
        )}
        {detail.data && (
          <>
            <header className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h1 className="text-2xl font-bold text-gray-900 font-display">{detail.data.model || 'RHAIIS analysis report'}</h1>
                {detail.data.candidate && detail.data.baseline && (
                  <p className="text-sm text-gray-600">{detail.data.candidate} vs baseline {detail.data.baseline}</p>
                )}
              </div>
              <div className="text-sm"><SourceJob report={detail.data} /></div>
            </header>
            <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
              <iframe
                className="h-[75vh] min-h-[30rem] w-full rounded-xl border border-gray-200 bg-white"
                title="RHAIIS analysis report"
                sandbox=""
                referrerPolicy="no-referrer"
                src={rhaiisReportsApi.htmlUrl(reportId)}
              />
              <RhaiisReportNotes key={`${viewer}:${reportId}`} reportId={reportId}
                viewer={viewer} focus={isReportNoteId(noteId) ? noteId : undefined} />
            </div>
          </>
        )}
      </section>
    )
  }

  const data = list.data
  const showCluster = Boolean(data?.facets.cluster?.length)
  const showAccelerator = Boolean(data?.facets.accelerator?.length)
  const locationColumn = showCluster ? ['Cluster'] : showAccelerator ? ['Accelerator'] : []
  const total = data?.total ?? 0
  const pages = Math.max(1, Math.ceil(total / pageSize))
  const activeFilters = facets.filter(([key]) => get(key)).length
    + Number(Boolean(get('status'))) + Number(Boolean(start || end))
  const hasFilters = Boolean(text || activeFilters)

  return (
    <section className="space-y-4" aria-label="RHAIIS analysis reports">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 font-display">RHAIIS analysis reports</h1>
        {data?.last_synced && <p className="text-xs text-gray-500">Last synced {new Date(data.last_synced).toLocaleString()}</p>}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative flex w-full max-w-2xl items-center gap-2 sm:w-auto sm:min-w-0 sm:flex-1">
          <label className="min-w-0 flex-1">
            <span className="sr-only">Search reports</span>
            <input type="search" maxLength={512} value={text} onChange={event => update('q', event.target.value, true)} placeholder="Model, versions, or Forge job" className={fieldClass} />
          </label>
          <Popover as="div" className="shrink-0">
            <Popover.Button className={`inline-flex items-center gap-1.5 py-2 ${buttonClass}`}>
              <AdjustmentsHorizontalIcon className="h-4 w-4" aria-hidden="true" />
              Filters
              {activeFilters > 0 && <span className="rounded-full bg-indigo-100 px-1.5 text-xs text-indigo-700">{activeFilters}</span>}
              <ChevronDownIcon className="h-3.5 w-3.5" aria-hidden="true" />
            </Popover.Button>
            <Popover.Panel className="absolute right-0 top-full z-20 mt-2 max-h-[65vh] w-full max-w-md overflow-y-auto rounded-xl border border-gray-200 bg-white p-4 shadow-lg">
              <div className="grid gap-3 sm:grid-cols-2">
                {facets.map(([key, label]) => {
                  const options = new Set([...(data?.facets[key] ?? []), get(key)].filter(Boolean))
                  if (data && (key === 'cluster' || key === 'accelerator') && options.size === 0) return null
                  return (
                    <label key={key} className="min-w-0 text-sm font-medium text-gray-700">
                      <span className="mb-1 block">{label}</span>
                      <select aria-label={label} className={fieldClass} value={get(key)} onChange={event => update(key, event.target.value)}>
                        <option value="">Any</option>
                        {[...options].map(value => <option key={value} value={value}>{value}</option>)}
                      </select>
                    </label>
                  )
                })}
                <label className="text-sm font-medium text-gray-700">
                  <span className="mb-1 block">Status</span>
                  <select aria-label="Status" className={fieldClass} value={status} onChange={event => update('status', event.target.value)}>
                    <option value="">All statuses</option>
                    {Object.entries(statuses).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                  </select>
                </label>
                {([['from', 'From date'], ['through', 'Through date']] as const).map(([key, label]) => (
                  <label key={key} className="text-sm font-medium text-gray-700">
                    <span className="mb-1 block">{label}</span>
                    <input type="date" className={fieldClass} value={get(key)} onChange={event => update(key, event.target.value)} />
                  </label>
                ))}
                <label className="text-sm font-medium text-gray-700">
                  <span className="mb-1 block">Sort</span>
                  <select aria-label="Sort" className={fieldClass} value={searchFilters.sort} onChange={event => update('sort', event.target.value)}>
                    <option value="newest">Newest first</option><option value="oldest">Oldest first</option>
                  </select>
                </label>
                <label className="text-sm font-medium text-gray-700">
                  <span className="mb-1 block">Rows per page</span>
                  <select aria-label="Rows per page" className={fieldClass} value={pageSize} onChange={event => update('size', event.target.value)}>
                    {[25, 50, 100].map(size => <option key={size}>{size}</option>)}
                  </select>
                </label>
              </div>
              <div className="mt-4 flex flex-wrap justify-between gap-2 border-t border-gray-100 pt-3">
                <button type="button" disabled={!activeFilters && searchFilters.sort === 'newest'} onClick={clearFilters} className={buttonClass}>Clear filters</button>
                <button type="button" disabled={list.isFetching || invalidRange} onClick={() => { void list.refetch() }} className={`inline-flex items-center gap-1.5 ${buttonClass}`}>
                  <ArrowPathIcon className="h-4 w-4" aria-hidden="true" /> Refresh reports
                </button>
              </div>
            </Popover.Panel>
          </Popover>
        </div>
        <button type="button" onClick={() => update('unpublished', showUnpublished ? '' : '1')} className={`ml-auto shrink-0 py-2 ${buttonClass}`}>
          {showUnpublished ? 'Hide unpublished runs' : 'Show unpublished runs'}
        </button>
      </div>
      {invalidRange && <p role="alert" className="text-sm text-red-700">Through date must be on or after the from date.</p>}
      {!invalidRange && list.isPending && <p role="status" className="text-sm text-gray-500">Loading reports…</p>}
      {!invalidRange && list.isError && <p role="alert" className="text-sm text-red-700">{list.error.message}</p>}
      {data?.sync_delayed && <p role="status" className="text-sm text-amber-800">The S3 index is delayed. Recently uploaded reports may take longer to appear.</p>}
      {data && (
        <>
          <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
            <table className="w-full text-left text-sm">
              <thead className="bg-gray-50 text-gray-600">
                <tr>{['Model and job', 'Candidate', 'Baseline', ...locationColumn, 'Date', 'Status', 'Report'].map(label => <th key={label} scope="col" className="px-4 py-3 font-medium">{label}</th>)}</tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {data.reports.map(report => (
                  <tr key={report.id}>
                    <td className="px-4 py-3">
                      <p className="font-medium text-gray-900">
                        {report.model || <span title="Model not recorded">—<span className="sr-only">Model not recorded</span></span>}
                      </p>
                      <SourceJob report={report} />
                    </td>
                    <td className="px-4 py-3">{report.candidate || '—'}</td>
                    <td className="px-4 py-3">{report.baseline || '—'}</td>
                    {showCluster ? (
                      <td className="px-4 py-3">{report.cluster || '—'}{report.accelerator && <span className="block text-xs text-gray-500">{report.accelerator}</span>}</td>
                    ) : showAccelerator ? (
                      <td className="px-4 py-3">{report.accelerator || '—'}</td>
                    ) : null}
                    <td className="whitespace-nowrap px-4 py-3"><time dateTime={report.timestamp}>{new Date(report.timestamp).toLocaleString()}</time><span className="block text-xs text-gray-500">{timestampLabels[report.timestamp_kind]}</span></td>
                    <td className="whitespace-nowrap px-4 py-3">{statuses[report.status]}</td>
                    <td className="whitespace-nowrap px-4 py-3">
                      {report.status === 'ready' ? (
                        <Link to={reportLink(report.id)} aria-label={`Open report for ${report.job || report.filename}`} className="font-medium text-indigo-600 hover:underline">Open report</Link>
                      ) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!data.reports.length && <p className="px-4 py-8 text-center text-sm text-gray-500">{hasFilters ? 'No reports match these filters.' : 'No reports to show.'}</p>}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-gray-600">
            <div role="status">{total.toLocaleString()} {total === 1 ? 'report' : 'reports'}</div>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" disabled={page <= 1} onClick={() => update('page', String(page - 1))} className={buttonClass}>Previous</button>
              <span>Page {page} of {pages}</span>
              <button type="button" disabled={page >= pages} onClick={() => update('page', String(page + 1))} className={buttonClass}>Next</button>
            </div>
          </div>
        </>
      )}
    </section>
  )
}
