import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { load } from 'js-yaml'
import { afterEach, expect, it, vi } from 'vitest'
import { fournosApi } from '../services/api'
import { clearSession, getViewerCacheKey, setSession } from '../stores/authStore'
import Testing from './Testing'

afterEach(() => { cleanup(); clearSession(); vi.restoreAllMocks() })

function submitClient() {
  setSession({ username: 'viewer', role: 'user' })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  client.setQueryData(['clusters', { activeOnly: false }], { clusters: [], total: 0 })
  client.setQueryData(['forge-projects'], [])
  client.setQueryData(['fournos-pipelines'], ['forge-test-only'])
  client.setQueryData(['github-prs'], [])
  client.setQueryData(['github-sync-status'], {})
  client.setQueryData(['fournos-work-item-config'], { enabled: false })
  client.setQueryData(['fournos-run-groups', false], [])
  return client
}

it('keeps project settings when editing Basics and resets them when choosing a different project', async () => {
  const client = submitClient()
  client.setQueryData(['forge-projects'], [{ name: 'first' }, { name: 'second' }])
  for (const project of ['first', 'second']) {
    client.setQueryData(['project-ui-schema', project], {
      found: true, ui_schema: { project, modes: [{
        id: project, label: project === 'second' ? 'Benchmark sweep' : 'Single run',
        kind: project === 'second' ? 'matrix' : 'form', quick_presets: [],
        pipelines: project === 'second' ? [{
          key: 'small', models: [{ key: 'm1', label: 'Small model', overrides: {} }], workloads: ['baseline'],
        }] : [],
        sections: [{ id: 'parameters', fields: [{
          key: 'batch', type: 'text', label: 'Batch size', placeholder: 'Batch size', options: [], maps_to: 'batch',
        }] }],
      }] },
    })
  }
  vi.spyOn(fournosApi, 'getClusterOverview').mockImplementation(async cluster => ({
    cluster, locks: [], current_jobs: [], recurring_jobs: [],
  }))
  render(<QueryClientProvider client={client}>
    <MemoryRouter initialEntries={['/testing?tab=submit&submit_type=forge&submit_step=2']}>
      <Testing />
    </MemoryRouter>
  </QueryClientProvider>)

  const selectProject = (name: string) => {
    const option = screen.getByRole<HTMLOptionElement>('option', { name })
    fireEvent.change(option.parentElement!, { target: { value: name } })
  }
  const next = () => fireEvent.click(screen.getByRole('button', { name: 'Next: Project Details' }))
  const back = () => fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  selectProject('first')
  fireEvent.change(screen.getByPlaceholderText('Search or type a cluster name...'), { target: { value: 'one' } })
  next()
  fireEvent.change(await screen.findByPlaceholderText('Batch size'), { target: { value: '32' } })
  back()
  fireEvent.change(screen.getByPlaceholderText('Search or type a cluster name...'), { target: { value: 'two' } })
  next()
  expect(await screen.findByPlaceholderText('Batch size')).toHaveValue('32')
  back()
  selectProject('second')
  next()
  expect(await screen.findByPlaceholderText('Batch size')).toHaveValue('')
  expect(screen.getByRole('heading', { name: 'Benchmark sweep' })).toBeInTheDocument()
  expect(screen.getByRole('option', { name: 'small' }).parentElement).toHaveValue('small')
  expect(screen.getByRole('checkbox', { name: 'Select model Small model' })).toBeChecked()
})

it('waits for fresh activity and opens the warning if an idle cluster becomes busy', async () => {
  const client = submitClient()
  const idle = { cluster: 'demo', current_jobs: [], locks: [], recurring_jobs: [] }
  const busy = { ...idle, as_of: '2026-11-19T10:00:00Z', recurring_jobs: [{
    name: 'quarter-hour', phase: 'Recurring', schedule: '*/15 * * * *',
    next_scheduled_time: '2026-11-19T10:15:00Z',
  }] }
  const key = ['fournos-cluster-overview', 'demo', getViewerCacheKey(), undefined]
  client.setQueryData(key, busy)
  let finishRead!: (data: typeof idle) => void
  const pending = new Promise<typeof idle>(resolve => { finishRead = resolve })
  const read = vi.spyOn(fournosApi, 'getClusterOverview').mockReturnValueOnce(pending).mockResolvedValue(busy)
  vi.spyOn(fournosApi, 'listSlotHolds').mockResolvedValue([])
  render(<QueryClientProvider client={client}>
    <MemoryRouter initialEntries={['/testing?tab=submit&submit_type=forge&submit_step=2']}>
      <Testing />
    </MemoryRouter>
  </QueryClientProvider>)
  fireEvent.change(screen.getByPlaceholderText('Search or type a cluster name...'), { target: { value: 'demo' } })
  await waitFor(() => expect(read).toHaveBeenCalled())
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => { finishRead(idle); await pending })
  await screen.findByText('No jobs are queued, running, or scheduled on this accelerator.')
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => { await client.invalidateQueries({ queryKey: key, exact: true }) })
  expect(await screen.findByRole('dialog')).toHaveTextContent('Schedule for demo')
})


it.each([
  {
    name: 'hera', displayName: 'Hera - 8xH200 - RHAIIS', gpuType: 'h200',
    gpus: [{ short_name: 'h200', model: 'H200', vendor: 'nvidia' }],
  },
  {
    name: 'mi355x', displayName: 'MI355X - 8xMI355X - RHAIIS', gpuType: 'amd',
    gpus: [{ short_name: 'amd', model: 'AMD Instinct MI355X', vendor: 'amd' }],
  },
  {
    name: 'b200', displayName: 'B200 - RHAIIS', gpuType: 'b200',
    gpus: [
      { short_name: 'a100', model: 'NVIDIA-A100-SXM4-80GB', vendor: 'nvidia' },
      { short_name: 'b200', model: 'NVIDIA-B200', vendor: 'nvidia' },
    ],
  },
])('uses Hearth cluster and GPU IDs in the preview and single job for $name', async ({ name, displayName, gpuType, gpus }) => {
  const client = submitClient()
  client.setQueryData(['forge-projects'], [{ name: 'rhaiis' }])
  client.setQueryData(['clusters', { activeOnly: false }], {
    clusters: [{ id: 'c1', name: displayName }], total: 1,
  })
  client.setQueryData(['hearthClusters'], {
    available: true,
    clusters: [
      { name, hardware: { gpus } },
      { name: 'psap-mgmt' },
    ],
  })
  client.setQueryData(['project-ui-schema', 'rhaiis'], {
    found: true,
    ui_schema: { project: 'rhaiis', defaults: { rhaiis_cluster_names: [name] }, modes: [{
      id: 'single', label: 'Single Job', kind: 'form', quick_presets: [], pipelines: [],
      sections: [{ id: 'workload', label: 'Workload', fields: [{
        key: 'workload', label: 'Workload Profiles', type: 'multiselect', required: true,
        maps_to: 'tests.rhaiis.workload_key',
        options: [{ value: 'ci-quick', label: 'ci-quick', overrides: {} }],
      }] }, { id: 'run', label: 'Run Settings', fields: [
        { key: 'engine', label: 'Engine', type: 'radio', default: 'vllm', maps_to: 'rhaiis.engine',
          options: [{ value: 'vllm', label: 'vLLM', overrides: {} }] },
        { key: 'warmup', label: 'Warmup', type: 'boolean', default: true, placeholder: 'Warmup enabled',
          maps_to: 'tests.rhaiis.warmup', options: [] },
        { key: 'benchmark', label: 'Benchmark', type: 'boolean', default: true,
          maps_to: 'tests.rhaiis.run_benchmark', options: [] },
        { key: 'prefix_caching', label: 'Prefix Caching', type: 'boolean', default: true, options: [] },
      ] }],
    }] },
  })
  vi.spyOn(fournosApi, 'getClusterOverview').mockImplementation(async cluster => ({
    cluster, locks: [], current_jobs: [], recurring_jobs: [],
  }))
  const submit = vi.spyOn(fournosApi, 'submitJob').mockResolvedValue({
    status: 'ok', job_name: 'new-run', redirect: '/testing/jobs/new-run',
  })
  render(<QueryClientProvider client={client}>
    <MemoryRouter initialEntries={['/testing?tab=submit&submit_type=forge&submit_step=2']}>
      <Testing />
    </MemoryRouter>
  </QueryClientProvider>)
  const project = screen.getByRole<HTMLOptionElement>('option', { name: 'rhaiis' }).parentElement!
  fireEvent.change(project, { target: { value: 'rhaiis' } })
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Use latest main' }))
  const cluster = screen.getByPlaceholderText('Search or type a cluster name...')
  fireEvent.focus(cluster)
  expect(screen.queryByRole('button', { name: /psap-mgmt/ })).not.toBeInTheDocument()
  fireEvent.change(cluster, { target: { value: displayName } })
  const submitButton = await screen.findByRole('button', { name: 'Submit Job' })
  expect(submitButton).toBeDisabled()
  fireEvent.change(cluster, { target: { value: name.slice(0, -1) } })
  fireEvent.click(screen.getByRole('button', { name: new RegExp(name) }))
  expect(cluster).toHaveValue(name)
  fireEvent.click(screen.getByRole('checkbox', { name: 'ci-quick' }))
  fireEvent.click(screen.getByRole('checkbox', { name: 'Warmup enabled' }))
  await waitFor(() => expect(submitButton).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: 'FournosJob YAML Preview' }))
  const preview = load(screen.getByText(/tests\.rhaiis\.workload_keys:/).textContent || '')
  const expectedOverrides = expect.objectContaining({
    'tests.rhaiis.workload_keys': ['ci-quick'],
    'tests.rhaiis.warmup': false,
    'tests.rhaiis.run_benchmark': true,
    'rhaiis.engines.vllm.args.enable-prefix-caching': true,
  })
  expect(preview).toHaveProperty(
    ['spec', 'executionEngine', 'forge', 'configOverrides'], expectedOverrides,
  )
  expect(preview).toHaveProperty(['spec', 'hardware', 'gpuType'], gpuType)
  fireEvent.click(submitButton)
  await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({
    cluster: name,
    gpu_type: gpuType,
    config_overrides: expectedOverrides,
  })))
})
