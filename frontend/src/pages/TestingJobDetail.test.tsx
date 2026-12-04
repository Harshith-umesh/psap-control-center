import { act, cleanup, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { fournosApi, rhaiisReportsApi } from '../services/api'
import { clearSession, setSession } from '../stores/authStore'
import TestingJobDetail from './TestingJobDetail'

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); clearSession() })

it.each([
  [{ name: 'demo', namespace: 'original' }, 'original'],
  [{ name: 'demo' }, 'Not recorded'],
] as const)('shows the archived namespace or an explicit missing value', async (metadata, expected) => {
  vi.spyOn(fournosApi, 'getJob').mockResolvedValue({
    job: { metadata, source: 'history', status: { phase: 'Succeeded' }, spec: {} },
    pods: [], stages: [], forge_info: { project: 'demo', args: [], config_overrides: {} },
  })
  render(<QueryClientProvider client={new QueryClient()}>
    <MemoryRouter initialEntries={['/testing/jobs/demo']}>
      <Routes><Route path="/testing/jobs/:name" element={<TestingJobDetail />} /></Routes>
    </MemoryRouter>
  </QueryClientProvider>)
  const label = await screen.findByText('Namespace')
  expect(label.nextElementSibling).toHaveTextContent(expected)
})

it('shows the linked report context on the job page when local history is missing', async () => {
  setSession({ username: 'viewer', role: 'user' })
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const id = 'a'.repeat(64)
  const getJob = vi.spyOn(fournosApi, 'getJob').mockRejectedValue(Object.assign(new Error(), { response: { status: 404 } }))
  vi.spyOn(rhaiisReportsApi, 'get').mockResolvedValue({
    id, job: 'demo', has_job: false, model: 'Example model', candidate: '3.6', baseline: '3.5',
    status: 'ready', cluster: '', accelerator: '', filename: 'demo_analysis.html',
    timestamp: '2026-12-01T00:00:00Z', timestamp_kind: 'generated',
  })
  render(<QueryClientProvider client={new QueryClient()}>
    <MemoryRouter initialEntries={[`/testing/jobs/demo?report=${id}`]}>
      <Routes><Route path="/testing/jobs/:name" element={<TestingJobDetail />} /></Routes>
    </MemoryRouter>
  </QueryClientProvider>)
  expect(await screen.findByRole('heading', { name: 'demo' })).toBeVisible()
  expect(screen.getByText('Job history is unavailable in this Control Center.')).toBeVisible()
  expect(screen.getByRole('link', { name: 'Back to report' })).toHaveAttribute('href', `/results/rhaiis-analysis-reports?report=${id}`)
  await act(async () => { vi.advanceTimersByTime(10_000) })
  expect(getJob).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('link', { name: 'Back to report' })).toBeVisible()
})

it('shows the associated SSO full name in job details', async () => {
  vi.spyOn(fournosApi, 'getJob').mockResolvedValue({
    job: { metadata: { name: 'demo' }, source: 'history', status: { phase: 'Succeeded' }, spec: { owner: 'github-handle' },
      user_association: { display_name: 'Alice Google Fullname', provider: 'github', match_source: 'owner', is_current_user: false } },
    pods: [], stages: [], forge_info: { project: 'demo', args: [], config_overrides: {} },
  })
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={['/testing/jobs/demo']}>
    <Routes><Route path="/testing/jobs/:name" element={<TestingJobDetail />} /></Routes>
  </MemoryRouter></QueryClientProvider>)
  const label = await screen.findByText('Owner')
  expect(label.nextElementSibling).toHaveTextContent('Alice Google Fullname')
})
