import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { clusterApi } from '../services/api'
import { clearSession, setSession } from '../stores/authStore'
import type { Cluster, ClusterListResponse } from '../types'
import Clusters from './Clusters'

afterEach(() => { cleanup(); clearSession(); vi.restoreAllMocks() })

function renderClusters(admin = false) {
  if (admin) setSession({ username: 'operator', role: 'admin' })
  const clusters: Cluster[] = ['alpha', 'beta'].map(name => ({
    id: name, name, status: 'healthy', is_active: true, color: '', provider: 'ibm',
    created_at: '', updated_at: '',
  }))
  const summary = {
    observed_at: new Date().toISOString(), fresh_until: new Date(Date.now() + 360_000).toISOString(), stale: false, total_gpus: 8, allocated_gpus: 4, gpu_nodes: 1,
    namespaces: [
      { namespace: 'bench', gpu_count: 3, pods: [
        { name: 'training-a', namespace: 'bench', gpu_count: 2 },
        { name: 'training-b', namespace: 'bench', gpu_count: 1 },
      ] },
      { namespace: 'inference', gpu_count: 1, pods: [{ name: 'serving', namespace: 'inference', gpu_count: 1 }] },
    ],
  }
  vi.spyOn(clusterApi, 'list').mockResolvedValue({
    clusters, total: 2, gpu_summaries: { alpha: summary, beta: summary },
    latest_costs: { alpha: { billing_month: '2026-10', total_cost: 0, currency: 'USD' } },
  })
  vi.spyOn(clusterApi, 'getRefreshSchedule').mockResolvedValue({
    server_time: '', last_refresh: null, next_refresh: null, in_progress: false, total: 2, completed: 2,
  })
  vi.spyOn(clusterApi, 'getRefreshDisplayPreference').mockResolvedValue({ mode: 'countdown' })
  vi.spyOn(clusterApi, 'getGpuStatus')
  const history = vi.spyOn(clusterApi, 'getGpuPodHistory').mockResolvedValue({ total: 0, pods: [] })
  const cost = vi.spyOn(clusterApi, 'getCost').mockResolvedValue([
    { billing_month: '2026-10', total_cost: 0, currency: 'USD' },
  ])
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><MemoryRouter><Clusters /></MemoryRouter></QueryClientProvider>)
  return { client, history, cost }
}

it('groups active pods by namespace and only fetches each history while its panel is open', async () => {
  const { client, history, cost } = renderClusters()
  const card = within(await screen.findByRole('article', { name: 'alpha' }))
  const other = within(screen.getByRole('article', { name: 'beta' }))
  const bench = await card.findByRole('button', { name: /bench.*2 pods · 3 GPUs/ })
  expect(card.getByRole('button', { name: /inference.*1 pod · 1 GPU/ })).toBeVisible()
  expect(card.queryByText('training-a')).toBeNull()
  fireEvent.click(bench)
  expect(card.getByText('training-a')).toBeVisible()
  expect(card.getByText('training-b')).toBeVisible()
  expect(other.queryByText('training-a')).toBeNull()
  const past = card.getByRole('button', { name: /Past GPU workloads/ })
  const billing = card.getByRole('button', { name: /Cost history.*Oct 2026.*\$0\.00/ })
  expect(other.getByRole('button', { name: /Cost history.*No billing data/ })).toBeVisible()
  expect(history).not.toHaveBeenCalled()
  expect(cost).not.toHaveBeenCalled()

  fireEvent.click(past)
  await card.findByText('No past GPU workloads recorded.')
  expect(history.mock.calls).toEqual([['alpha']])
  expect(cost).not.toHaveBeenCalled()
  fireEvent.click(billing)
  await card.findByText('$0.00', { selector: 'dd' })
  expect(cost.mock.calls).toEqual([['alpha']])
  await act(async () => { await client.invalidateQueries({ queryKey: ['clusters'] }) })
  expect(past).toHaveAttribute('aria-expanded', 'true')
  expect(billing).toHaveAttribute('aria-expanded', 'true')
  expect(other.getByRole('button', { name: /Past GPU workloads/ })).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(past)
  expect(client.getQueryCache().find({ queryKey: ['gpu-pod-history', 'alpha'] })?.getObserversCount()).toBe(0)
  expect(billing).toHaveAttribute('aria-expanded', 'true')
  fireEvent.click(past)
  expect(history).toHaveBeenCalledTimes(1)
})

it('lists active clusters and offers signed-out users cluster details in the actions menu', async () => {
  renderClusters()
  const card = within(await screen.findByRole('article', { name: 'beta' }))
  expect(clusterApi.list).toHaveBeenCalledWith(true, true, true)
  expect(card.getByRole('heading', { name: 'beta' })).toBeVisible()
  expect(card.queryByRole('link', { name: 'beta' })).toBeNull()
  fireEvent.click(card.getByRole('button', { name: 'Actions for beta' }))
  expect(await card.findByRole('menuitem', { name: 'View cluster' })).toHaveAttribute('href', '/clusters/beta')
  expect(card.queryByRole('menuitem', { name: 'Remove cluster' })).toBeNull()
})

it('shows a retry for a failed request and displays archived pods on recovery', async () => {
  const { history } = renderClusters()
  history.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce({ total: 1, pods: [
    { name: 'finished', namespace: 'bench', gpu_count: 2, first_seen: '', last_seen: '', finished_at: '2026-09-01T15:00:00' },
  ] })
  const card = within(await screen.findByRole('article', { name: 'alpha' }))
  fireEvent.click(card.getByRole('button', { name: /Past GPU workloads/ }))
  fireEvent.click(await card.findByRole('button', { name: 'Retry' }))
  expect(await card.findByText('bench/finished')).toBeVisible()
  expect(card.getByText(/ago$/, { selector: 'time' })).toHaveAttribute('datetime', '2026-09-01T15:00:00Z')
})

it('only removes the selected cluster after an admin explicitly confirms', async () => {
  const remove = vi.spyOn(clusterApi, 'delete').mockResolvedValue(undefined)
  renderClusters(true)
  const card = within(await screen.findByRole('article', { name: 'alpha' }))
  fireEvent.click(card.getByRole('button', { name: 'Actions for alpha' }))
  fireEvent.click(await card.findByRole('menuitem', { name: 'Remove cluster' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Remove alpha?' }))
  const cancel = dialog.getByRole('button', { name: 'Cancel' })
  await waitFor(() => expect(cancel).toHaveFocus())
  fireEvent.click(cancel)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(remove).not.toHaveBeenCalled()

  const other = within(screen.getByRole('article', { name: 'beta' }))
  fireEvent.click(other.getByRole('button', { name: 'Actions for beta' }))
  fireEvent.click(await other.findByRole('menuitem', { name: 'Remove cluster' }))
  const nextDialog = within(await screen.findByRole('dialog', { name: 'Remove beta?' }))
  expect(remove).not.toHaveBeenCalled()
  fireEvent.click(nextDialog.getByRole('button', { name: 'Remove cluster' }))
  await waitFor(() => expect(remove.mock.calls.map(([id]) => id)).toEqual(['beta']))
})

it('moves a cluster ahead of idle peers as its allocated count changes', async () => {
  const { client } = renderClusters()
  await screen.findAllByRole('button', { name: /bench.*2 pods/ })
  const order = () => screen.getAllByRole('article').map(card => card.getAttribute('aria-label'))
  const list = await vi.mocked(clusterApi.list).mock.results[0].value as ClusterListResponse
  const summaries = { ...list.gpu_summaries! }
  const change = (name: string) => {
    summaries[name] = { ...summaries[name], allocated_gpus: 0 }
    client.setQueriesData({ queryKey: ['clusters'] }, { ...list, gpu_summaries: { ...summaries } })
  }
  expect(order()).toEqual(['alpha', 'beta'])
  act(() => change('alpha'))
  await waitFor(() => expect(order()).toEqual(['beta', 'alpha']))
  act(() => change('beta'))
  await waitFor(() => expect(order()).toEqual(['alpha', 'beta']))
  expect(clusterApi.getGpuStatus).not.toHaveBeenCalled()
})
