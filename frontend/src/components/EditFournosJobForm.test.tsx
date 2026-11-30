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
