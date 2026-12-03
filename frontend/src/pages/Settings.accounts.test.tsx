import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import Settings from './Settings'
import { accountConnectionsApi } from '../services/api'
import { useSlackSettings } from '../hooks/useSettings'
import { clearSession, setSession } from '../stores/authStore'

vi.mock('../services/api', () => ({ accountConnectionsApi: { list: vi.fn(), connect: vi.fn(), disconnect: vi.fn() } }))
vi.mock('../hooks/useSettings', () => ({
  useSlackSettings: vi.fn(), useUpdateSlackSettings: vi.fn(), useTestSlack: vi.fn(),
  useManagedUsers: vi.fn(), useUpdateUserRole: vi.fn(),
}))

beforeEach(() => {
  vi.resetAllMocks()
  setSession({ username: 'test-user', role: 'user' })
  vi.mocked(accountConnectionsApi.list).mockResolvedValue({ connections: [], available: { github: true, slack: true } })
})
afterEach(() => clearSession())

function settings(url = '/settings') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[url]}><Settings /></MemoryRouter></QueryClientProvider>)
}

it('gives a normal user OAuth link buttons without manual identity fields or admin settings', async () => {
  settings()
  expect(await screen.findByRole('button', { name: 'Link GitHub' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Link Slack' })).toBeEnabled()
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  expect(screen.queryByText('Administration')).not.toBeInTheDocument()
  expect(useSlackSettings).not.toHaveBeenCalled()
  vi.mocked(accountConnectionsApi.connect).mockRejectedValue(new Error('network'))
  fireEvent.click(screen.getByRole('button', { name: 'Link GitHub' }))
  await waitFor(() => expect(accountConnectionsApi.connect).toHaveBeenCalledWith('github'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Please try again')
})

it('shows identities returned by OAuth and supports disconnect', async () => {
  vi.mocked(accountConnectionsApi.list).mockResolvedValue({
    available: { github: true, slack: true },
    connections: [
      { provider: 'github', username: 'octocat', name: 'Octocat', workspace_id: '', connected_at: '2026-12-03' },
      { provider: 'slack', username: 'U123ABC', name: 'Slack User', workspace_id: 'T123ABC', connected_at: '2026-12-03' },
    ],
  })
  settings('/settings?connection=connected')
  expect(await screen.findByText('@octocat')).toBeInTheDocument()
  expect(screen.getByText('Slack User')).toBeInTheDocument()
  expect(screen.getByText('U123ABC')).toBeInTheDocument()
  expect(screen.getByText('Account linked successfully.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Disconnect GitHub' }))
  await waitFor(() => expect(accountConnectionsApi.disconnect).toHaveBeenCalledWith('github'))
})

it('explains missing provider setup and does not pretend authorization is available', async () => {
  vi.mocked(accountConnectionsApi.list).mockResolvedValue({ connections: [], available: { github: false, slack: false } })
  settings()
  expect(await screen.findByRole('button', { name: 'Link GitHub' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Link Slack' })).toBeDisabled()
  expect(screen.getByText(/configure GitHub OAuth/)).toBeInTheDocument()
})

it('does not load user or admin settings for anonymous visitors', () => {
  clearSession()
  settings()
  expect(screen.getByText('Sign in to manage your settings.')).toBeInTheDocument()
  expect(accountConnectionsApi.list).not.toHaveBeenCalled()
  expect(useSlackSettings).not.toHaveBeenCalled()
})
