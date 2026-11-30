import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { fournosApi } from '../services/api'
import EditFournosJobForm from './EditFournosJobForm'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

it('offers canonical clusters for a legacy display name and submits the selected settings', async () => {
  const cache = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  cache.setQueryData(['hearthClusters'], {
    available: true,
    clusters: [{ name: 'hera' }, { name: 'b200' }, { name: 'mi355x' }],
  })
  cache.setQueryData(['fournos-pipelines'], ['forge-full', 'forge-test-only'])
  cache.setQueryData(['project-ui-schema', 'rhaiis'], { found: false })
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
  const cache = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  cache.setQueryData(['hearthClusters'], { available: false, clusters: [] })
  cache.setQueryData(['clusters', { activeOnly: false }], { clusters: [] })
  cache.setQueryData(['fournos-pipelines'], ['forge-full'])
  cache.setQueryData(['project-ui-schema', 'benchmark'], { found: false })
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
