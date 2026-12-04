import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import RhaiisReports from './RhaiisReports'
import { consumeReportLoginDestination, rhaiisReportsApi, type RhaiisReportEntry } from '../services/api'

const report: RhaiisReportEntry = {
  id: 'a'.repeat(64), model: 'GLM', job: 'rhaiis-analysis-1', has_job: true,
  candidate: '3.6.1', baseline: '3.6.0', status: 'ready', cluster: 'zeus',
  accelerator: 'H200', filename: 'rhaiis-analysis-1_analysis.html',
  timestamp: '2026-12-01T00:00:00Z', timestamp_kind: 'generated',
}

function Address() {
  return <output aria-label="Current query">{useLocation().search}</output>
}

function renderReports(authenticated: boolean, query = '') {
  return render(
    <MemoryRouter initialEntries={[`/results/rhaiis-analysis-reports${query}`]}>
      <QueryClientProvider client={new QueryClient()}>
        <RhaiisReports authenticated={authenticated} />
        <Address />
      </QueryClientProvider>
    </MemoryRouter>,
  )
}

class ReportStream extends EventTarget {
  static instances: ReportStream[] = []
  close = vi.fn()
  constructor(readonly url: string) {
    super()
    ReportStream.instances.push(this)
  }
}

beforeEach(() => {
  ReportStream.instances = []
  vi.stubGlobal('EventSource', ReportStream)
  vi.spyOn(rhaiisReportsApi, 'notes').mockResolvedValue({ notes: [], focused_note: null, has_more: false })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('keeps combined filters in the URL and opens HTML in a sandboxed frame', async () => {
  const list = vi.spyOn(rhaiisReportsApi, 'list').mockResolvedValue({
    reports: [report], total: 1, facets: { model: ['GLM'], baseline: ['3.6.0'], cluster: ['zeus'], accelerator: ['H200'] },
    last_synced: null, sync_delayed: false,
  })
  vi.spyOn(rhaiisReportsApi, 'get').mockResolvedValue(report)
  renderReports(true)
  expect(screen.queryByLabelText('Model')).not.toBeInTheDocument()
  expect(await screen.findByRole('link', { name: 'rhaiis-analysis-1' })).toHaveAttribute('href', '/testing/jobs/rhaiis-analysis-1')
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
  await screen.findByRole('option', { name: 'GLM' })
  expect(screen.getByRole('columnheader', { name: 'Cluster' })).toBeVisible()
  expect(screen.getByRole('combobox', { name: 'Cluster' })).toBeVisible()
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'GLM' } })
  await screen.findByRole('option', { name: '3.6.0' })
  fireEvent.change(screen.getByLabelText('Baseline'), { target: { value: '3.6.0' } })
  fireEvent.change(screen.getByLabelText('Search reports'), { target: { value: 'analysis-1' } })
  await waitFor(() => expect(list).toHaveBeenLastCalledWith(expect.objectContaining({
    model: 'GLM', baseline: '3.6.0', q: 'analysis-1', page: 1,
  }), expect.anything()))
  fireEvent.click(screen.getByRole('button', { name: 'Filters 2' }))
  expect(screen.queryByLabelText('Model')).not.toBeInTheDocument()
  fireEvent.click(await screen.findByRole('link', { name: 'Open report for rhaiis-analysis-1' }))
  const frame = await screen.findByTitle('RHAIIS analysis report')
  expect(ReportStream.instances[0].close).toHaveBeenCalledOnce()
  expect(frame).toHaveAttribute('sandbox', '')
  expect(frame).toHaveAttribute('src', rhaiisReportsApi.htmlUrl(report.id))
  fireEvent.click(screen.getByRole('link', { name: 'Back to reports' }))
  expect(screen.getByLabelText('Current query')).toHaveTextContent('report_model=GLM')
  expect(screen.getByLabelText('Current query')).not.toHaveTextContent('report=')
  fireEvent.click(screen.getByRole('button', { name: 'Filters 2' }))
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
  expect(screen.getByLabelText('Current query')).toHaveTextContent('report_q=analysis-1')
  expect(screen.getByLabelText('Current query')).not.toHaveTextContent('report_model=')
})

it('hides the cluster column and filter when the catalog has no cluster values', async () => {
  vi.spyOn(rhaiisReportsApi, 'list').mockResolvedValue({
    reports: [{ ...report, cluster: '' }], total: 1, facets: { cluster: [], accelerator: ['H200'] },
    last_synced: null, sync_delayed: false,
  })
  renderReports(true)
  expect(await screen.findByRole('columnheader', { name: 'Accelerator' })).toBeVisible()
  expect(screen.queryByRole('columnheader', { name: 'Cluster' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
  expect(screen.queryByRole('combobox', { name: 'Cluster' })).not.toBeInTheDocument()
  expect(screen.getByRole('combobox', { name: 'Accelerator' })).toBeVisible()
})

it('shows unpublished runs only on request and keeps the visibility in the URL', async () => {
  const queued = { ...report, id: 'job:rhaiis-queued', job: 'rhaiis-queued', status: 'queued' } as const
  const unpublished = { ...report, id: 'job:rhaiis-unpublished', job: 'rhaiis-unpublished', status: 'no-report' } as const
  const list = vi.spyOn(rhaiisReportsApi, 'list').mockImplementation(async ({ include_no_report, status }) => {
    const reports = status === 'no-report' ? [unpublished] : [report, queued]
    if (include_no_report && !status) reports.push(unpublished)
    return { reports, total: reports.length, facets: {}, last_synced: null, sync_delayed: false }
  })
  renderReports(true, '?report_q=rhaiis')
  expect(await screen.findByText('Queued')).toBeVisible()
  expect(screen.queryByText('No report published')).not.toBeInTheDocument()
  expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ include_no_report: 0, q: 'rhaiis' }), expect.anything())

  fireEvent.click(screen.getByRole('button', { name: 'Show unpublished runs' }))
  expect(await screen.findByRole('link', { name: 'rhaiis-unpublished' })).toBeVisible()
  expect(screen.getByLabelText('Current query')).toHaveTextContent('report_unpublished=1')
  expect(screen.getByLabelText('Current query')).toHaveTextContent('report_q=rhaiis')
  expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ include_no_report: 1, page: 1 }), expect.anything())

  fireEvent.click(screen.getByRole('button', { name: 'Hide unpublished runs' }))
  expect(screen.queryByRole('link', { name: 'rhaiis-unpublished' })).not.toBeInTheDocument()
  expect(screen.getByLabelText('Current query')).not.toHaveTextContent('report_unpublished=')

  fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
  fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'no-report' } })
  expect(await screen.findByRole('link', { name: 'rhaiis-unpublished' })).toBeVisible()
  expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'no-report', include_no_report: 1 }), expect.anything())
  fireEvent.click(screen.getByRole('button', { name: 'Hide unpublished runs' }))
  expect(screen.getByLabelText('Current query')).not.toHaveTextContent('report_status=')
})

it('links to the internal job page from the catalog and viewer when history is missing', async () => {
  const archived = { ...report, has_job: false }
  vi.spyOn(rhaiisReportsApi, 'list').mockResolvedValue({
    reports: [archived], total: 1, facets: {}, last_synced: null, sync_delayed: false,
  })
  vi.spyOn(rhaiisReportsApi, 'get').mockResolvedValue(archived)
  renderReports(true)
  const expected = `/testing/jobs/rhaiis-analysis-1?report=${report.id}`
  expect(await screen.findByRole('link', { name: 'rhaiis-analysis-1' })).toHaveAttribute('href', expected)
  fireEvent.click(screen.getByRole('link', { name: 'Open report for rhaiis-analysis-1' }))
  expect(await screen.findByRole('link', { name: 'rhaiis-analysis-1' })).toHaveAttribute('href', expected)
})

it('keeps the report and its HTML behind sign-in even for a direct link', () => {
  const get = vi.spyOn(rhaiisReportsApi, 'get')
  renderReports(false, `?report=${report.id}`)
  expect(screen.getByText('Sign in to view reports.')).toBeVisible()
  expect(ReportStream.instances).toHaveLength(0)
  expect(get).not.toHaveBeenCalled()
  expect(rhaiisReportsApi.notes).not.toHaveBeenCalled()
  expect(screen.queryByTitle('RHAIIS analysis report')).not.toBeInTheDocument()
})

it('restores a filtered Reports destination after Google sign-in', () => {
  const key = 'rhaiis-report-after-login'
  window.sessionStorage.setItem(key, `tab=reports&report=${report.id}&report_model=example%2Fmodel&report_baseline=3.6.0&report_page=2`)
  expect(consumeReportLoginDestination()).toBe(`/results/rhaiis-analysis-reports?report=${report.id}&report_model=example%2Fmodel&report_baseline=3.6.0&report_page=2`)
  expect(consumeReportLoginDestination()).toBeUndefined()
  window.sessionStorage.setItem(key, '')
  expect(consumeReportLoginDestination()).toBe('/results/rhaiis-analysis-reports')
  window.sessionStorage.setItem(key, 'tab=reports&report=invalid')
  expect(consumeReportLoginDestination()).toBeUndefined()
  window.sessionStorage.setItem(key, 'tab=reports&report_status=ready')
  expect(consumeReportLoginDestination()).toBe('/results/rhaiis-analysis-reports?report_status=ready')
})


it('shows a linked note on an archived report, links to other reports, and posts notes', async () => {
  const noteId = 'a050d9a7-54c3-426c-921a-5887ffff163a'
  const otherReportId = 'b'.repeat(64)
  const referenced = `/results/rhaiis-analysis-reports?report=${otherReportId}`
  const noteReference = `${referenced}&note=56b3ec7c-ece9-4cb2-8d87-693c2d591ce0`
  vi.spyOn(rhaiisReportsApi, 'list').mockResolvedValue({
    reports: [], total: 0, facets: {}, last_synced: null, sync_delayed: false,
  })
  vi.spyOn(rhaiisReportsApi, 'get').mockResolvedValue({ ...report, has_job: false })
  const note = {
    id: noteId, author: 'A teammate', body: `Compare /testing?tab=reports&report=${otherReportId} with ${noteReference}. <b>Literal text</b>`,
    section: 'Throughput chart', created_at: report.timestamp, updated_at: null,
    can_edit: false, can_delete: false,
  }
  vi.mocked(rhaiisReportsApi.notes).mockResolvedValue({ notes: [], focused_note: note, has_more: false })
  const add = vi.spyOn(rhaiisReportsApi, 'addNote').mockResolvedValue(note)
  renderReports(true, `?report=${report.id}&note=${noteId}`)

  const article = within(await screen.findByRole('article', { name: 'Linked note by A teammate' }))
  expect(rhaiisReportsApi.notes).toHaveBeenCalledWith(report.id, 1, noteId, expect.anything())
  expect(article.getByText('Throughput chart')).toBeVisible()
  expect(article.getByText(/<b>Literal text<\/b>/)).toBeVisible()
  expect(article.getByRole('link', { name: 'Linked report' })).toHaveAttribute('href', referenced)
  expect(article.getByRole('link', { name: 'Linked note' })).toHaveAttribute('href', noteReference)
  expect(article.queryByRole('button', { name: 'Edit' })).toBeNull()
  expect(article.queryByRole('button', { name: 'Delete' })).toBeNull()
  fireEvent.click(article.getByRole('button', { name: 'Copy link' }))
  expect(await screen.findByLabelText('Copy this note link')).toHaveValue(
    `${window.location.origin}/results/rhaiis-analysis-reports?report=${report.id}&note=${noteId}`,
  )

  fireEvent.change(screen.getByLabelText('Section or chart (optional)'), { target: { value: 'Throughput' } })
  fireEvent.change(screen.getByLabelText('Add a note'), { target: { value: 'Compare this result with the baseline.' } })
  fireEvent.click(screen.getByRole('button', { name: 'Post note' }))
  await waitFor(() => expect(add).toHaveBeenCalledWith(report.id, {
    body: 'Compare this result with the baseline.', section: 'Throughput',
  }))
  await waitFor(() => expect(screen.getByLabelText('Add a note')).toHaveValue(''))
  fireEvent.click(screen.getByRole('link', { name: 'Back to reports' }))
  expect(screen.getByLabelText('Current query')).not.toHaveTextContent('note=')
})

it('restores a valid note link after Google sign-in', () => {
  const noteId = 'a050d9a7-54c3-426c-921a-5887ffff163a'
  const key = 'rhaiis-report-after-login'
  const query = `tab=reports&report=${report.id}`
  window.sessionStorage.setItem(key, `${query}&note=${noteId}`)
  expect(consumeReportLoginDestination()).toBe(`/results/rhaiis-analysis-reports?report=${report.id}&note=${noteId}`)
  window.sessionStorage.setItem(key, `${query}&note=invalid`)
  expect(consumeReportLoginDestination()).toBe(`/results/rhaiis-analysis-reports?report=${report.id}`)
})

it('refreshes the same catalog page on a batch and reconnect, and stops listening on exit', async () => {
  const page = { reports: [report], total: 26, facets: {}, last_synced: null, sync_delayed: false }
  const list = vi.spyOn(rhaiisReportsApi, 'list').mockResolvedValue(page)
  const view = renderReports(true, '?report_page=2&report_model=GLM')
  await screen.findByText('Page 2 of 2')
  const [stream] = ReportStream.instances
  expect(stream.url).toBe('/api/v1/rhaiis/reports/events')
  expect(list).toHaveBeenCalledTimes(1)
  vi.useFakeTimers()
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(65_000) })
    expect(list).toHaveBeenCalledTimes(1)
    // The server sends the same invalidation on every subscription, including reconnects.
    for (const count of [2, 3]) {
      stream.dispatchEvent(new Event('catalog'))
      stream.dispatchEvent(new Event('catalog'))
      await act(async () => { await vi.advanceTimersByTimeAsync(200) })
      expect(list).toHaveBeenCalledTimes(count)
      expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'GLM', page: 2 }), expect.anything())
    }
    view.unmount()
    expect(stream.close).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it('closes the catalog subscription when the viewer signs out', async () => {
  vi.spyOn(rhaiisReportsApi, 'list').mockResolvedValue({
    reports: [report], total: 1, facets: {}, last_synced: null, sync_delayed: false,
  })
  const client = new QueryClient()
  const page = (authenticated: boolean) => <MemoryRouter>
    <QueryClientProvider client={client}><RhaiisReports authenticated={authenticated} /></QueryClientProvider>
  </MemoryRouter>
  const view = render(page(true))
  await screen.findByText('Ready')
  view.rerender(page(false))
  expect(screen.getByText('Sign in to view reports.')).toBeVisible()
  expect(ReportStream.instances).toHaveLength(1)
  expect(ReportStream.instances[0].close).toHaveBeenCalledOnce()
})
