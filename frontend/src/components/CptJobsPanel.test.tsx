import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { describe, expect, it, vi } from 'vitest'
import CptJobsPanel from './CptJobsPanel'
import { useCptRunGroup } from '../hooks/useFournos'
import type { CptRunGroup } from '../types'

vi.mock('../hooks/useFournos', () => ({
  useCptRuns: () => ({}),
  useCptRunGroup: vi.fn(),
  useStopCptRunGroup: () => ({}),
  useUpdateCptRunVersion: () => ({}),
}))

describe('CPT submission history', () => {
  it('opens the selected attempt with only its profiles and job links', () => {
    const timestamp = '2026-11-30T10:00:00Z'
    const group: CptRunGroup = {
      id: 'example-group',
      project: 'rhaiis',
      pipeline_key: 'cpt-rhaiis-3.6-mi355x',
      version_label: 'vLLM-0.26.0',
      cluster: 'mi355x',
      accelerator: 'amd',
      engine: 'vllm',
      engine_version: 'vllm:test',
      fournos_pipeline: 'forge-full',
      status: 'Partially failed',
      attempt_count: 2,
      models: [],
      profiles: ['profile1', 'profile6'],
      configured_model_count: 10,
      submitted_model_count: 1,
      not_submitted_model_count: 1,
      passed_profile_count: 1,
      failed_profile_count: 1,
      stopped_profile_count: 0,
      active_profile_count: 0,
      total_profile_count: 2,
      sources: ['main'],
      source_label: 'main',
      owners: ['runner'],
      owner_label: 'runner',
      latest_created_at: timestamp,
      active_jobs: [],
      attempts: [
        {
          id: 'retry',
          status: 'Succeeded',
          created_at: timestamp,
          job_count: 1,
          succeeded_jobs: 1,
          failed_jobs: 0,
          stopped_jobs: 0,
          model_names: ['gpt-oss-120b/tp1'],
          owner: 'runner',
          source: 'main',
          profiles: ['profile6'],
          jobs: [{
            name: 'retry-job',
            model: 'gpt-oss-120b/tp1',
            status: 'Succeeded',
            workloads: ['profile6'],
            message: '',
          }],
        },
        {
          id: 'original',
          status: 'Failed',
          created_at: timestamp,
          job_count: 1,
          succeeded_jobs: 0,
          failed_jobs: 1,
          stopped_jobs: 0,
          model_names: ['gpt-oss-120b/tp1'],
          owner: 'runner',
          source: 'main',
          profiles: ['profile1'],
          jobs: [{
            name: null,
            model: 'gpt-oss-120b/tp1',
            status: 'Not submitted',
            workloads: ['profile1'],
            message: 'Job creation failed',
          }],
        },
      ],
    }
    vi.mocked(useCptRunGroup).mockReturnValue({ data: group } as ReturnType<typeof useCptRunGroup>)

    render(
      <MemoryRouter initialEntries={['/testing?tab=cpt&group=example-group']}>
        <CptJobsPanel />
      </MemoryRouter>,
    )

    fireEvent.click(screen.getAllByRole('link', { name: 'View submission' })[0])
    const retry = within(screen.getByRole('table'))
    expect(retry.getByRole('columnheader', { name: 'profile6' })).toBeVisible()
    expect(retry.queryByRole('columnheader', { name: 'profile1' })).toBeNull()
    expect(retry.getByRole('link', { name: 'retry-job' })).toHaveAttribute('href', '/testing/jobs/retry-job')

    fireEvent.click(screen.getByRole('link', { name: /CPT group/ }))
    fireEvent.click(screen.getAllByRole('link', { name: 'View submission' })[1])
    const original = within(screen.getByRole('table'))
    expect(original.getByRole('columnheader', { name: 'profile1' })).toBeVisible()
    expect(original.getByText('Not submitted')).toBeVisible()
    expect(original.getByText('Job creation failed')).toBeVisible()
  })
})
