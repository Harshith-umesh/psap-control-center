import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { load } from 'js-yaml'
import { afterEach, expect, it, vi } from 'vitest'
import { fournosApi } from '../services/api'
import EditFournosJobForm from './EditFournosJobForm'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

function editClient(project: string) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  client.setQueryData(['fournos-pipelines'], ['forge-full', 'forge-test-only'])
  client.setQueryData(['forge-projects'], [])
  client.setQueryData(['github-releases'], [])
  client.setQueryData(['project-ui-schema', project], { found: false })
  return client
}

it('offers canonical clusters for a legacy display name and submits the selected settings', async () => {
  const cache = editClient('rhaiis')
  cache.setQueryData(['hearthClusters'], {
    available: true,
    clusters: [{ name: 'hera' }, { name: 'b200' }, { name: 'mi355x' }],
  })
  const submit = vi.spyOn(fournosApi, 'editSubmitJob').mockResolvedValue({
    status: 'ok', job_name: 'new-run', redirect: '/testing/jobs/new-run',
  })
  const onSubmitted = vi.fn()
  render(
    <QueryClientProvider client={cache}>
      <EditFournosJobForm name="failed-run" onClose={vi.fn()} onSubmitted={onSubmitted} sourceSpec={{
        cluster: 'Hera - 8xH200 - RHAIIS',
        pipeline: 'forge-full',
        priority: 'manual',
        schedule: '*/5 * * * *',
        env: { PULL_PULL_SHA: 'abc1234' },
        executionEngine: { forge: {
          project: 'rhaiis', args: ['nvidia', 'vllm', 'Hera - 8xH200 - RHAIIS', 'model'],
          configOverrides: { 'tests.rhaiis.version': 'v1', 'tests.rhaiis.workload_keys': '["ci-quick"]' },
        } },
      }} />
    </QueryClientProvider>,
  )
  const submitButton = screen.getByRole('button', { name: 'Submit as new job' })
  expect(submitButton).toBeDisabled()
  fireEvent.focus(screen.getByLabelText('Cluster'))
  fireEvent.click(screen.getByRole('button', { name: 'hera (Hearth)' }))
  const pipeline = screen.getByRole('combobox', { name: 'Pipeline' })
  for (const option of ['forge-full', 'forge-test-only']) {
    fireEvent.change(pipeline, { target: { value: option } })
    expect(pipeline).toHaveValue(option)
  }
  const priority = screen.getByRole('combobox', { name: 'Priority' })
  for (const option of within(priority).getAllByRole<HTMLOptionElement>('option')) {
    fireEvent.change(priority, { target: { value: option.value } })
    expect(priority).toHaveValue(option.value)
  }
  fireEvent.change(priority, { target: { value: 'nightly' } })
  fireEvent.click(submitButton)
  await waitFor(() => expect(submit).toHaveBeenCalledWith('failed-run', expect.objectContaining({
    cluster: 'hera', pipeline: 'forge-test-only', priority: 'nightly',
    executionEngine: { forge: {
      project: 'rhaiis', args: ['nvidia', 'vllm', 'hera', 'model'],
      configOverrides: { 'tests.rhaiis.version': 'v1', 'tests.rhaiis.workload_keys': ['ci-quick'] },
    } },
  })))
  expect(submit.mock.calls[0][1]).not.toHaveProperty('schedule')
  expect(onSubmitted).toHaveBeenCalledWith('/testing/jobs/new-run')
})

it.each(['new-sha', 'main', 'original-sha'])('preserves job settings and records the selected build %s without Hearth for a regular Forge job', async (revision) => {
  const cache = editClient('benchmark')
  cache.setQueryData(['hearthClusters'], { available: false, clusters: [] })
  cache.setQueryData(['clusters', { activeOnly: false }], { clusters: [] })
  const submit = vi.spyOn(fournosApi, 'editSubmitJob').mockResolvedValue({ status: 'ok', job_name: 'copy', redirect: '/testing/jobs/copy' })
  const snapshot = {
    REPO_OWNER: 'team', REPO_NAME: 'repo', PULL_NUMBER: '42', PULL_TITLE: 'Original',
    PULL_HEAD_REF: 'old-branch', CONTROL_CENTER_PR_URL: 'https://github.com/team/repo/pull/42',
    CONTROL_CENTER_REQUESTED_SHA: 'original-sha',
  }
  render(<QueryClientProvider client={cache}>
    <EditFournosJobForm name="original" onClose={() => {}} onSubmitted={() => {}} sourceSpec={{
      cluster: 'manual-cluster', pipeline: 'forge-full', executionEngine: { forge: { project: 'benchmark', args: [] } },
      env: { PULL_PULL_SHA: 'original-sha', ...snapshot, RUN_LABEL: 'old' },
    }} />
  </QueryClientProvider>)
  if (revision === 'main') fireEvent.click(screen.getByLabelText('Use latest main'))
  else fireEvent.change(screen.getByLabelText('Commit SHA or release tag'), { target: { value: revision } })
  fireEvent.click(screen.getByRole('button', { name: 'Add argument' }))
  fireEvent.change(screen.getByLabelText('Forge argument 1'), { target: { value: 'quick' } })
  fireEvent.change(screen.getByLabelText('Job environment (JSON)'), { target: { value: '{"RUN_LABEL":"new"}' } })
  fireEvent.click(screen.getByRole('button', { name: 'Submit as new job' }))
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
  const spec = submit.mock.calls[0][1]
  expect(spec.cluster).toBe('manual-cluster')
  expect(spec.executionEngine).toMatchObject({ forge: { args: ['quick'] } })
  expect(spec.env).toEqual({
    ...(revision === 'original-sha' ? snapshot : {}), PULL_PULL_SHA: revision, RUN_LABEL: 'new',
  })
})

it.each([true, false])('uses project pickers for a RHAIIS clone (legacy arguments: %s)', async (legacy) => {
  const client = editClient('rhaiis')
  client.setQueryData(['hearthClusters'], { available: true, clusters: [{
    name: 'hera', hardware: { gpus: [{ short_name: 'h200', model: 'H200', vendor: 'nvidia' }] },
  }] })
  client.setQueryData(['github-releases'], [{ tag_name: 'forge-rhaiis-v0.0.8', name: 'Forge RHAIIS 0.0.8' }])
  client.setQueryData(['project-ui-schema', 'rhaiis'], { found: true, ui_schema: { modes: [{
    id: 'single', kind: 'form', sections: [{ fields: [
      { key: 'accelerator', label: 'Accelerator', type: 'radio', required: true, maps_to: 'rhaiis.accelerator',
        options: [{ value: 'nvidia', label: 'NVIDIA', overrides: {} }, { value: 'amd', label: 'AMD', overrides: {} }] },
      { key: 'engine', label: 'Engine', type: 'radio', required: true, maps_to: 'rhaiis.engine',
        options: [{ value: 'vllm', label: 'vLLM', overrides: {} }, { value: 'sglang', label: 'SGLang', overrides: {} }] },
      { key: 'model', label: 'Model', type: 'select', required: true, maps_to: 'tests.rhaiis.model_key',
        options: [
          { value: 'qwen3-0.6b', label: 'Qwen3 0.6B', overrides: { 'tests.rhaiis.model_key': 'qwen3-0_6b' } },
          { value: 'gpt-oss-120b', label: 'GPT OSS 120B', overrides: {}, extra: { tp: 4 } },
        ] },
      { key: 'workload', label: 'Workload Profiles', type: 'multiselect', maps_to: 'tests.rhaiis.workload_key',
        options: [
          { value: 'profile1', label: 'Profile 1', overrides: {} },
          { value: 'profile4', label: 'Profile 4', overrides: {} },
        ] },
    ] }],
  }] } })
  const submit = vi.spyOn(fournosApi, 'editSubmitJob').mockResolvedValue({
    status: 'ok', job_name: 'new-run', redirect: '/testing/jobs/new-run',
  })
  render(<QueryClientProvider client={client}>
    <EditFournosJobForm name="source" onClose={vi.fn()} onSubmitted={vi.fn()} sourceSpec={{
      cluster: 'hera', pipeline: 'forge-full', hardware: { gpuType: 'h200', gpuCount: 1 },
      env: { PULL_PULL_SHA: 'abc1234', EXTRA_ENV: 'keep' }, secretRefs: ['job-secret'],
      executionEngine: { forge: {
        project: 'rhaiis',
        args: legacy ? ['nvidia', 'vllm', 'hera', 'qwen3-0.6b', 'custom-preset'] : ['hera', 'custom-preset'],
        configOverrides: {
          ...(!legacy ? { 'rhaiis.accelerator': 'nvidia', 'rhaiis.engine': 'vllm', 'tests.rhaiis.model_key': 'qwen3-0_6b' } : {}),
          'tests.rhaiis.workload_keys': '["profile1","retired-profile"]',
          'tests.rhaiis.version': 'source-version',
        },
      } },
    }} />
  </QueryClientProvider>)

  const projectOptions = within(screen.getByRole('group', { name: 'Project options' }))
  expect(projectOptions.getByRole('button', { name: 'NVIDIA' })).toHaveAttribute('aria-pressed', 'true')
  expect(projectOptions.getByRole('button', { name: 'vLLM' })).toHaveAttribute('aria-pressed', 'true')
  expect(projectOptions.getByRole('combobox', { name: 'Model' })).toHaveValue('qwen3-0.6b')
  expect(projectOptions.getByRole('checkbox', { name: 'Profile 1' })).toBeChecked()
  expect(projectOptions.getByRole('checkbox', { name: 'retired-profile (from source job)' })).toBeChecked()

  fireEvent.click(projectOptions.getByRole('button', { name: 'SGLang' }))
  fireEvent.change(projectOptions.getByRole('combobox', { name: 'Model' }), { target: { value: 'gpt-oss-120b' } })
  fireEvent.click(projectOptions.getByRole('checkbox', { name: 'Profile 1' }))
  fireEvent.click(projectOptions.getByRole('checkbox', { name: 'Profile 4' }))
  fireEvent.change(screen.getByRole('combobox', { name: 'Published Forge releases' }), { target: { value: 'forge-rhaiis-v0.0.8' } })
  fireEvent.click(screen.getByRole('button', { name: /yaml preview/i }))
  const preview = load(screen.getByText(/apiVersion: fournos.dev/).textContent || '')
  fireEvent.click(screen.getByRole('button', { name: 'Submit as new job' }))

  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
  const spec = submit.mock.calls[0][1]
  expect(preview).toHaveProperty('spec', spec)
  expect(spec).toMatchObject({
    hardware: { gpuType: 'h200', gpuCount: 4 }, secretRefs: ['job-secret'],
    env: { PULL_PULL_SHA: 'forge-rhaiis-v0.0.8', EXTRA_ENV: 'keep' },
    executionEngine: { forge: {
      args: legacy ? ['nvidia', 'sglang', 'hera', 'gpt-oss-120b', 'custom-preset'] : ['hera', 'custom-preset'],
      configOverrides: {
        'rhaiis.engine': 'sglang', 'tests.rhaiis.model_key': 'gpt-oss-120b',
        'tests.rhaiis.workload_keys': ['retired-profile', 'profile4'],
        'rhaiis.engines.sglang.args.tp-size': 4, 'tests.rhaiis.version': 'source-version',
      },
    } },
  })
})

it('uses the project preset list for a job without a form schema and retains extra arguments', async () => {
  const client = editClient('benchmark')
  client.setQueryData(['forge-projects'], [{ name: 'benchmark', presets: ['smoke', 'baseline'] }])
  client.setQueryData(['clusters', { activeOnly: false }], { clusters: [] })
  const submit = vi.spyOn(fournosApi, 'editSubmitJob').mockResolvedValue({
    status: 'ok', job_name: 'new-run', redirect: '/testing/jobs/new-run',
  })
  render(<QueryClientProvider client={client}>
    <EditFournosJobForm name="source" onClose={vi.fn()} onSubmitted={vi.fn()} sourceSpec={{
      cluster: 'manual-cluster', pipeline: 'forge-full',
      executionEngine: { forge: { project: 'benchmark', args: ['smoke', 'additional-argument'] } },
    }} />
  </QueryClientProvider>)
  const preset = screen.getByRole('combobox', { name: 'Preset' })
  expect(preset).toHaveValue('smoke')
  fireEvent.change(preset, { target: { value: 'baseline' } })
  fireEvent.click(screen.getByRole('button', { name: 'Submit as new job' }))
  await waitFor(() => expect(submit).toHaveBeenCalledWith('source', expect.objectContaining({
    executionEngine: { forge: { project: 'benchmark', args: ['baseline', 'additional-argument'], configOverrides: {} } },
  })))
})

it('separates saved run settings from advanced overrides and allows both to be edited', async () => {
  const client = editClient('rhaiis')
  client.setQueryData(['hearthClusters'], { available: true, clusters: [{ name: 'hera' }] })
  client.setQueryData(['project-ui-schema', 'rhaiis'], { found: true, ui_schema: { modes: [{
    id: 'single', kind: 'form', sections: [
      { id: 'infra', label: 'Infrastructure', fields: [
        { key: 'engine', type: 'radio', label: 'Engine', maps_to: 'rhaiis.engine',
          options: [{ value: 'vllm', label: 'vLLM', overrides: {} }] },
        { key: 'accelerator', type: 'radio', label: 'Accelerator', maps_to: 'rhaiis.accelerator',
          options: [{ value: 'nvidia', label: 'NVIDIA', overrides: {} }] },
        { key: 'engine_version', type: 'text', label: 'Engine Version',
          maps_to: 'rhaiis.engines.{engine}.images.{accelerator}', options: [] },
      ] },
      { id: 'run_settings', label: 'Run Settings', fields: [
        { key: 'warmup', type: 'boolean', label: 'Warmup', maps_to: 'tests.rhaiis.warmup', options: [] },
        { key: 'profiler', type: 'boolean', label: 'Profiler', maps_to: 'rhaiis.profiler.enabled', options: [] },
        { key: 'prefix_caching', type: 'boolean', label: 'Prefix Caching', options: [] },
        { key: 'slack_member_id', type: 'text', label: 'Slack Member ID', maps_to: 'tests.rhaiis.slack_member_id', options: [] },
        { key: 'version', type: 'text', label: 'Version Label', maps_to: 'tests.rhaiis.version', options: [] },
        { key: 'compare_versions', type: 'boolean', label: 'Compare Versions', maps_to: 'rhaiis.compare_versions.enabled', options: [] },
        { key: 'compare_version', type: 'text', label: 'Compare Version', maps_to: 'tests.rhaiis.compare_version',
          visible_if: { field: 'compare_versions', equals: true }, options: [] },
      ] },
    ],
  }] } })
  const submit = vi.spyOn(fournosApi, 'editSubmitJob').mockResolvedValue({
    status: 'ok', job_name: 'new-run', redirect: '/testing/jobs/new-run',
  })
  render(<QueryClientProvider client={client}>
    <EditFournosJobForm name="source" onClose={vi.fn()} onSubmitted={vi.fn()} sourceSpec={{
      cluster: 'hera', pipeline: 'forge-full', env: { PULL_PULL_SHA: 'abc1234' },
      executionEngine: { forge: {
        project: 'rhaiis', args: ['nvidia', 'vllm', 'hera', 'custom-preset'],
        configOverrides: {
          'tests.rhaiis.warmup': 'false', 'rhaiis.profiler.enabled': true,
          'tests.rhaiis.slack_user': 'U0123', 'tests.rhaiis.version': 'test-v1',
          'tests.rhaiis.compare_version': 'baseline',
          'rhaiis.engines.vllm.args.no-enable-prefix-caching': true,
          'rhaiis.engines.vllm.images.nvidia': 'quay.io/example/vllm:old',
          'rhaiis.env_vars.FLAG': 'false', 'extra.delete_me': 7, 'extra.object': { a: [1, false] },
        },
      } },
    }} />
  </QueryClientProvider>)

  const settings = within(screen.getByRole('group', { name: 'Run Settings' }))
  expect(settings.getByRole('checkbox', { name: /^Warmup / })).not.toBeChecked()
  expect(settings.getByRole('checkbox', { name: /^Profiler / })).toBeChecked()
  expect(settings.getByRole('checkbox', { name: /^Prefix Caching / })).not.toBeChecked()
  expect(settings.getByRole('textbox', { name: 'Version Label' })).toHaveValue('test-v1')
  expect(settings.getByRole('textbox', { name: 'Slack Member ID' })).toHaveValue('U0123')
  expect(settings.getByRole('textbox', { name: 'Compare Version' })).toHaveValue('baseline')
  expect(screen.getByRole('textbox', { name: 'Engine Version' })).toHaveValue('quay.io/example/vllm:old')
  const advanced = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Advanced Config Overrides' })
  expect(advanced.value.split('\n')).toEqual([
    'rhaiis.env_vars.FLAG: "false"', 'extra.delete_me: 7', 'extra.object: {"a":[1,false]}',
  ])
  expect(screen.getByText('Show override examples', { exact: false })).toBeInTheDocument()

  fireEvent.click(settings.getByRole('checkbox', { name: /^Warmup / }))
  fireEvent.click(settings.getByRole('checkbox', { name: /^Profiler / }))
  fireEvent.click(settings.getByRole('checkbox', { name: /^Prefix Caching / }))
  fireEvent.click(settings.getByRole('checkbox', { name: /^Compare Versions / }))
  expect(settings.queryByRole('textbox', { name: 'Compare Version' })).not.toBeInTheDocument()
  fireEvent.change(settings.getByRole('textbox', { name: 'Version Label' }), { target: { value: 'test-v2' } })
  fireEvent.change(screen.getByRole('textbox', { name: 'Engine Version' }), { target: { value: 'quay.io/example/vllm:new' } })
  fireEvent.change(advanced, { target: { value: advanced.value.replace('extra.delete_me: 7\n', '') + '\nextra.new: [1, 2]' } })

  fireEvent.click(screen.getByRole('button', { name: /yaml preview/i }))
  const preview = load(screen.getByText(/apiVersion: fournos.dev/).textContent || '')
  fireEvent.click(screen.getByRole('button', { name: 'Submit as new job' }))
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
  const spec = submit.mock.calls[0][1]
  expect(preview).toHaveProperty('spec', spec)
  expect(spec.executionEngine).toEqual({ forge: {
    project: 'rhaiis', args: ['nvidia', 'vllm', 'hera', 'custom-preset'],
    configOverrides: {
      'tests.rhaiis.warmup': true, 'rhaiis.profiler.enabled': false,
      'tests.rhaiis.slack_user': 'U0123', 'tests.rhaiis.version': 'test-v2',
      'rhaiis.engines.vllm.args.enable-prefix-caching': true,
      'rhaiis.engines.vllm.images.nvidia': 'quay.io/example/vllm:new',
      'rhaiis.env_vars.FLAG': 'false', 'extra.object': { a: [1, false] }, 'extra.new': [1, 2],
    },
  } })
})
