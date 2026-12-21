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
  vi.spyOn(fournosApi, 'getInstalledRhoai').mockResolvedValue({
    state: 'not_detected', checked_at: '2026-12-21T14:00:00Z',
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  client.setQueryData(['clusters', { activeOnly: false }], { clusters: [], total: 0 })
  client.setQueryData(['forge-projects'], [])
  client.setQueryData(['fournos-pipelines'], ['forge-test-only'])
  client.setQueryData(['github-prs'], [])
  client.setQueryData(['github-releases'], [])
  client.setQueryData(['github-sync-status'], {})
  client.setQueryData(['fournos-work-item-config'], { enabled: false })
  client.setQueryData(['fournos-run-groups', false], [])
  return client
}

it.each([
  { schema: true, cluster: 'janus', gpuType: 'h200', gpuCount: 8 },
  { schema: true, cluster: 'b200', gpuType: 'b200', gpuCount: 4 },
  { schema: true, cluster: 'dodo', gpuType: '', gpuCount: 0 },
  { schema: false, cluster: 'janus', gpuType: 'h200', gpuCount: 2 },
])('previews and submits the llm-d reservation for $cluster (schema $schema)', async ({ schema, cluster, gpuType, gpuCount }) => {
  const client = submitClient()
  const lookup = vi.mocked(fournosApi.getInstalledRhoai).mockImplementation(async (name) => ({
    state: 'installed', version: name === 'b200' ? '3.5.4' : '3.6.0', checked_at: '2026-12-21T14:00:00Z',
  }))
  client.setQueryData(['forge-projects'], [{ name: 'llm_d' }])
  client.setQueryData(['clusters', { activeOnly: false }], { clusters: [
    { id: 'dodo', name: 'dodo', gpu_type: 'NVIDIA H100 80GB HBM3' },
  ], total: 1 })
  client.setQueryData(['hearthClusters'], { available: true, clusters: [
    { name: 'janus', hardware: { gpus: [{ short_name: 'h200', model: 'NVIDIA-H200', vendor: 'nvidia', count: 16 }] } },
    { name: 'b200', hardware: { gpus: [
      { short_name: 'a100', model: 'NVIDIA-A100', vendor: 'nvidia', count: 55 },
      { short_name: 'b200', model: 'NVIDIA-B200', vendor: 'nvidia', count: 16 },
    ] } },
    { name: 'dodo' },
  ] })
  client.setQueryData(['project-ui-schema', 'llm_d'], schema ? {
    found: true,
    ui_schema: {
      project: 'llm_d', modes: [{ id: 'single', label: 'Single', kind: 'form', quick_presets: [], pipelines: [], sections: [] }],
    },
  } : { found: false })
  vi.spyOn(fournosApi, 'getClusterOverview').mockImplementation(async name => ({
    cluster: name, locks: [], current_jobs: [], recurring_jobs: [],
  }))
  const submit = vi.spyOn(fournosApi, 'submitJob').mockResolvedValue({
    status: 'ok', job_name: 'llm-d-test', redirect: '/testing/jobs/llm-d-test',
  })
  render(<QueryClientProvider client={client}>
    <MemoryRouter initialEntries={['/testing?tab=submit&submit_type=forge&submit_step=2']}>
      <Testing />
    </MemoryRouter>
  </QueryClientProvider>)

  const project = screen.getByRole<HTMLOptionElement>('option', { name: 'llm-d' }).parentElement!
  fireEvent.change(project, { target: { value: 'llm_d' } })
  fireEvent.focus(screen.getByPlaceholderText('Search or type a cluster name...'))
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${cluster}\\s`) }))
  expect(await screen.findByText(cluster === 'b200' ? '3.5.4' : '3.6.0')).toBeVisible()
  expect(lookup).toHaveBeenLastCalledWith(cluster, expect.any(AbortSignal))
  if (cluster === 'janus' && schema) {
    const clusterInput = screen.getByPlaceholderText('Search or type a cluster name...')
    fireEvent.focus(clusterInput)
    fireEvent.click(await screen.findByRole('button', { name: /^b200\s/ }))
    expect(screen.queryByText('3.6.0')).toBeNull()
    expect(await screen.findByText('3.5.4')).toBeVisible()
    fireEvent.focus(clusterInput)
    fireEvent.click(await screen.findByRole('button', { name: /^janus\s/ }))
  }
  const type = screen.getByRole('combobox', { name: 'GPU type' })
  const next = screen.getByRole('button', { name: schema ? 'Submit Job' : 'Next: Project Details' })
  expect(next).toBeDisabled()
  fireEvent.click(screen.getByRole('radio', { name: 'Use latest main' }))
  expect(next).toBeEnabled()
  if (gpuType) {
    if (cluster === 'b200') expect(type).toHaveTextContent('NVIDIA-A100 (a100)')
    fireEvent.change(type, { target: { value: gpuType } })
    const count = screen.getByRole('spinbutton', { name: 'GPU count' })
    fireEvent.change(count, { target: { value: '17' } })
    expect(next).toBeDisabled()
    fireEvent.change(count, { target: { value: String(gpuCount) } })
  } else {
    expect(type).toHaveValue('')
    expect(type).not.toHaveTextContent('H100')
    expect(screen.queryByRole('spinbutton', { name: 'GPU count' })).toBeNull()
  }

  if (schema) {
    fireEvent.click(screen.getByRole('button', { name: 'FournosJob YAML Preview' }))
  } else {
    fireEvent.click(next)
    fireEvent.click(await screen.findByRole('button', { name: 'Next: Review' }))
  }
  const preview = load(screen.getByText(/apiVersion: fournos.dev/).textContent || '')
  expect(preview).toHaveProperty(['spec', 'cluster'], cluster)
  if (gpuType) expect(preview).toHaveProperty(['spec', 'hardware'], { gpuType, gpuCount })
  else expect(preview).not.toHaveProperty(['spec', 'hardware'])

  fireEvent.click(screen.getByRole('button', { name: 'Submit Job' }))
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
  const request = submit.mock.calls[0][0]
  expect(request.cluster).toBe(cluster)
  if (gpuType) expect(request).toMatchObject({
    gpu_type: gpuType, gpu_count: gpuCount, verify_hearth_target: true,
  })
  else expect(request).not.toHaveProperty('gpu_type')
})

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
  fireEvent.click(await screen.findByRole('radio', { name: 'Use latest main' }))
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

it.each([
  { shortNames: ['mi355x', 'a100'], expected: 'mi355x' },
  { shortNames: ['amd'], expected: 'amd' },
  { shortNames: ['amd', 'a100'], expected: 'amd' },
])('previews and submits the MI355X CPT hardware with Hearth short names $shortNames', async ({ shortNames, expected }) => {
  const client = submitClient()
  const pipelineKey = 'cpt-rhaiis-3.6-mi355x'
  client.setQueryData(['forge-projects'], [{ name: 'rhaiis' }])
  client.setQueryData(['hearthClusters'], {
    available: true,
    clusters: [{ name: 'mi355x', hardware: {
      gpus: shortNames.map(shortName => shortName === 'a100'
        ? { short_name: shortName, model: 'NVIDIA-A100', vendor: 'nvidia' }
        : { short_name: shortName, model: 'AMD Instinct MI355X', vendor: 'amd' }),
    } }],
  })
  client.setQueryData(['project-ui-schema', 'rhaiis'], {
    found: true,
    ui_schema: { project: 'rhaiis', modes: [{
      id: 'cpt', label: 'CPT Pipeline', kind: 'matrix', quick_presets: [], sections: [],
      pipelines: [{
        key: pipelineKey, accelerator: 'amd', engine: 'vllm', gpu_type: 'mi355x', clusters: ['mi355x'],
        models: [{ key: 'gpt-oss-120b', tp: 2, overrides: {} }], workloads: ['profile1'], overrides: {},
      }],
    }] },
  })
  vi.spyOn(fournosApi, 'getClusterOverview').mockImplementation(async cluster => ({
    cluster, locks: [], current_jobs: [], recurring_jobs: [],
  }))
  const submit = vi.spyOn(fournosApi, 'submitMatrix').mockResolvedValue({ status: 'ok', jobs: [], total: 0 })
  render(<QueryClientProvider client={client}>
    <MemoryRouter initialEntries={['/testing?tab=submit&submit_type=forge&submit_step=2']}>
      <Testing />
    </MemoryRouter>
  </QueryClientProvider>)

  const project = screen.getByRole<HTMLOptionElement>('option', { name: 'rhaiis' }).parentElement!
  fireEvent.change(project, { target: { value: 'rhaiis' } })
  const pipeline = await screen.findByRole<HTMLOptionElement>('option', { name: pipelineKey })
  fireEvent.change(pipeline.parentElement!, { target: { value: pipelineKey } })
  fireEvent.focus(screen.getByPlaceholderText('Search or type a cluster name...'))
  fireEvent.click(await screen.findByRole('button', { name: /^mi355x\s/ }))
  fireEvent.click(screen.getByRole('radio', { name: 'Use latest main' }))

  const submitButton = screen.getByRole('button', { name: 'Submit CPT Pipeline' })
  expect(submitButton).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: 'FournosJob YAML Preview' }))
  const preview = load(screen.getByText(/apiVersion: fournos.dev/).textContent || '')
  expect(preview).toHaveProperty(['spec', 'hardware'], { gpuType: expected, gpuCount: 2 })

  fireEvent.click(submitButton)
  await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({
    cluster: 'mi355x',
    gpu_type: expected,
    selected_pipeline_key: pipelineKey,
    verify_hearth_target: true,
  })))
})

it('keeps llm-d release presets, workload order, and typed overrides identical in the preview and submit request', async () => {
  const client = submitClient()
  client.setQueryData(['forge-projects'], [{ name: 'llm_d', cluster: 'janus' }])
  client.setQueryData(['github-prs'], [{
    number: 42, title: 'P/D profile', author: 'contributor', branch: 'pd-profile',
    repository: 'openshift-psap/forge', url: 'https://github.com/openshift-psap/forge/pull/42',
    head_sha: 'a'.repeat(40),
  }])
  client.setQueryData(['github-releases'], [{ tag_name: 'v0.24.0', name: 'Forge v0.24.0' }])
  client.setQueryData(['hearthClusters'], { available: true, clusters: [{ name: 'janus' }] })
  client.setQueryData(['project-ui-schema', 'llm_d'], {
    found: true, namespace: 'psap-automation', ttl: '12h',
    ui_schema: {
      project: 'llm_d', typed_overrides: true, defaults: { llm_d_experiment_form: true }, modes: [{
        id: 'experiment', kind: 'form', quick_presets: [], pipelines: [],
        sections: [{ id: 'experiment', fields: [
          { key: 'llm_d_run_kind', label: 'Run type', type: 'select', default: 'release', options: [
            { value: 'release', label: 'Release regression', description: 'Run a predefined release suite.', overrides: {} },
            { value: 'smoke', label: 'Smoke', description: 'Check that the model responds.', overrides: {} },
          ] },
          { key: 'release_recipe', label: 'Release recipe', type: 'select', required: true, options: [
            { value: 'cpt-release-testing-gemma-4-26b-fp8', label: 'Gemma', overrides: {} },
          ] },
          { key: 'workloads', label: 'Workloads', type: 'multiselect', maps_to: 'runtime.benchmark_key', options: [
            { value: 'multi-turn', label: 'Multi-turn', overrides: {} },
            { value: 'concurrent-8k-1k', label: '8k/1k', overrides: {} },
          ] },
          { key: 'additional_presets', label: 'Additional presets', type: 'multiselect', ordered: true, options: [
            { value: 'cluster_janus', label: 'Janus profile', overrides: {} },
            { value: 'tracing', label: 'Tracing', overrides: {} },
          ] },
          { key: 'llm_d_yaml', label: 'Forge config overrides', type: 'textarea', options: [] },
        ] }],
      }],
    },
  })
  vi.spyOn(fournosApi, 'getClusterOverview').mockResolvedValue({
    cluster: 'janus', locks: [], current_jobs: [], recurring_jobs: [],
  })
  const submit = vi.spyOn(fournosApi, 'submitJob').mockResolvedValue({
    status: 'ok', job_name: 'llm-d-test', redirect: '/testing/jobs/llm-d-test',
  })
  render(<QueryClientProvider client={client}>
    <MemoryRouter initialEntries={['/testing?tab=submit&submit_type=forge&submit_step=2']}>
      <Testing />
    </MemoryRouter>
  </QueryClientProvider>)

  const project = screen.getByRole<HTMLOptionElement>('option', { name: 'llm-d' }).parentElement!
  fireEvent.change(project, { target: { value: 'llm_d' } })
  const runType = screen.getByRole('combobox', { name: 'Run type' })
  expect(runType).toHaveAccessibleDescription('Run a predefined release suite.')
  fireEvent.change(runType, { target: { value: 'smoke' } })
  expect(runType).toHaveAccessibleDescription('Check that the model responds.')
  fireEvent.change(runType, { target: { value: 'release' } })
  expect(screen.getByText(/Choose a pull request, a pinned commit or release, or latest main/)).toBeVisible()
  expect(screen.queryByLabelText('Search Forge pull requests')).toBeNull()
  expect(screen.queryByRole('textbox', { name: 'Forge revision' })).toBeNull()

  fireEvent.click(screen.getByRole('radio', { name: 'Pull request' }))
  fireEvent.change(screen.getByLabelText('Search Forge pull requests'), { target: { value: '42' } })
  fireEvent.click(screen.getByRole('button', { name: /#42.*P\/D profile/ }))
  expect(load(screen.getByText(/apiVersion: fournos.dev/).textContent || ''))
    .toHaveProperty(['spec', 'env', 'PULL_NUMBER'], '42')

  fireEvent.click(screen.getByRole('radio', { name: 'Commit SHA or release tag' }))
  expect(screen.getByRole('radio', { name: 'Commit SHA or release tag' }))
    .toHaveAccessibleDescription('Run a specific Forge revision so you can repeat the same build.')
  expect(screen.queryByLabelText('Search Forge pull requests')).toBeNull()
  const buildRef = screen.getByRole('textbox', { name: 'Forge revision' })
  fireEvent.change(buildRef, { target: { value: 'b'.repeat(40) } })
  expect(load(screen.getByText(/apiVersion: fournos.dev/).textContent || ''))
    .toHaveProperty(['spec', 'env'], { PULL_PULL_SHA: 'b'.repeat(40) })

  fireEvent.change(screen.getByLabelText('Or pick a published Forge release'), { target: { value: 'v0.24.0' } })
  expect(buildRef).toHaveValue('v0.24.0')
  expect(load(screen.getByText(/apiVersion: fournos.dev/).textContent || ''))
    .toHaveProperty(['spec', 'env', 'PULL_PULL_SHA'], 'v0.24.0')
  fireEvent.click(screen.getByRole('radio', { name: 'Use latest main' }))
  expect(screen.queryByRole('textbox', { name: 'Forge revision' })).toBeNull()
  fireEvent.change(screen.getByLabelText('Release recipe', { exact: false }), {
    target: { value: 'cpt-release-testing-gemma-4-26b-fp8' },
  })
  fireEvent.click(screen.getByRole('checkbox', { name: 'Multi-turn' }))
  fireEvent.click(screen.getByRole('checkbox', { name: '8k/1k' }))
  fireEvent.click(screen.getByRole('checkbox', { name: 'Janus profile' }))
  fireEvent.click(screen.getByRole('checkbox', { name: 'Tracing' }))
  fireEvent.click(screen.getByRole('button', { name: 'Move tracing up' }))

  const editor = screen.getByLabelText('Forge config overrides')
  fireEvent.change(editor, { target: { value: 'burnin.enabled: [' } })
  expect(screen.getByRole('button', { name: 'Submit Job' })).toBeDisabled()
  expect(screen.getByText('Forge config overrides contain invalid YAML.')).toBeVisible()
  fireEvent.change(editor, { target: { value: 'burnin.enabled: true' } })

  const args = ['cpt-release-testing-gemma-4-26b-fp8', 'tracing', 'cluster_janus']
  const configOverrides = { 'runtime.benchmark_key': ['multi-turn', 'concurrent-8k-1k'], 'burnin.enabled': true }
  const preview = load(screen.getByText(/apiVersion: fournos.dev/).textContent || '')
  expect(preview).toMatchObject({
    metadata: { namespace: 'psap-automation' },
    spec: { ttl: '12h', env: { PULL_PULL_SHA: 'main' }, executionEngine: { forge: { project: 'llm_d', args, configOverrides } } },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Submit Job' }))
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
  expect(submit.mock.calls[0][0]).toMatchObject({
    project: 'llm_d', args, config_overrides: configOverrides, use_latest_main: true, pull_sha: '',
  })
})
