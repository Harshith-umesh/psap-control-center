import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterAll, expect, it, vi } from 'vitest'
import Layout from './Layout'
import App from '../App'
import Results from '../pages/Results'
import { clearSession, setSession } from '../stores/authStore'
import { authApi } from '../services/api'

vi.hoisted(() => {
  vi.stubEnv('VITE_PERFORMANCE_DASHBOARD_PRODUCTION_URL', 'https://inference.example.test')
  vi.stubEnv('VITE_PERFORMANCE_DASHBOARD_STAGING_URL', 'https://staging.example.test')
})
afterAll(() => vi.unstubAllEnvs())

function CurrentLocation() {
  const { pathname, search, hash } = useLocation()
  return <output aria-label="Current location">{pathname}{search}{hash}</output>
}

function renderLayout(entry: string, client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })) {
  client.setQueryData(['auth-config'], { google_enabled: true, local_login_enabled: false })
  client.setQueryData(['hearthStatus'], { configured: false, available: false })
  return render(<QueryClientProvider client={client}>
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/results" element={<Results />} />
          <Route path="*" element={null} />
        </Route>
      </Routes>
      <CurrentLocation />
    </MemoryRouter>
  </QueryClientProvider>)
}

it('toggles Testing from its label without leaving the current view, and navigates from Jobs', () => {
  renderLayout('/testing?tab=queued')
  const location = screen.getByLabelText('Current location')

  fireEvent.click(screen.getByText('Testing', { exact: true }))
  expect(location).toHaveTextContent('/testing?tab=queued')
  const toggle = screen.getByRole('button', { name: 'Expand Testing' })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByRole('link', { name: 'Jobs' })).toBeNull()

  fireEvent.click(toggle)
  expect(toggle).toHaveAccessibleName('Collapse Testing')
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  expect(screen.queryByRole('link', { name: 'Testing' })).toBeNull()
  const jobs = screen.getByRole('link', { name: 'Jobs' })
  expect(jobs).toHaveAttribute('aria-current', 'page')
  fireEvent.click(jobs)
  expect(location).toHaveTextContent('/testing?tab=live')
})

it('opens Coming Soon and toggles the saved dashboard choice on each Results activation', () => {
  const setItem = vi.fn()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => key === 'psap-sidebar-guest' ? '{"performance":false}' : null,
    setItem,
  })
  try {
    renderLayout('/calendar')
    const section = screen.getByRole('link', { name: /^Results/ }).closest('li')!
    const results = within(section)
    expect(screen.queryByRole('button', { name: /Performance Dashboard/ })).toBeNull()
    expect(results.queryByRole('link', { name: /^Inference Dashboard/ })).toBeNull()
    const link = results.getByRole('link', { name: /^Results/ })
    expect(link).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(link)
    expect(screen.getByRole('heading', { name: 'Coming Soon' })).toBeVisible()
    expect(link).toHaveAttribute('aria-expanded', 'true')
    expect(results.getByRole('link', { name: 'RHAIIS analysis reports' })).toHaveAttribute('href', '/results/rhaiis-analysis-reports')
    const dashboards = results.getAllByRole('link', { name: /^Inference Dashboard/ })
    expect(dashboards.map(link => link.textContent)).toEqual(['Inference Dashboard', 'Inference Dashboard (Staging)'])
    expect(dashboards.map(link => link.getAttribute('href'))).toEqual(['https://inference.example.test', 'https://staging.example.test'])
    expect(dashboards.every(link => link.getAttribute('target') === '_blank')).toBe(true)
    expect(screen.getByLabelText('Current location')).toHaveTextContent('/results')
    expect(setItem).toHaveBeenCalledWith('psap-sidebar-guest', JSON.stringify({ performance: true }))
    fireEvent.click(link)
    expect(screen.getByRole('heading', { name: 'Coming Soon' })).toBeVisible()
    expect(link).toHaveAttribute('aria-expanded', 'false')
    expect(results.queryByRole('link', { name: /^Inference Dashboard/ })).toBeNull()
    expect(setItem).toHaveBeenLastCalledWith('psap-sidebar-guest', JSON.stringify({ performance: false }))
    expect(screen.queryByRole('link', { name: 'Calendar' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Expand Tools' }))
    fireEvent.click(screen.getByRole('link', { name: 'Calendar' }))
    fireEvent.click(results.getByRole('button', { name: 'Expand Results' }))
    expect(screen.getByLabelText('Current location')).toHaveTextContent('/calendar')
    expect(link).toHaveAttribute('aria-expanded', 'true')
  } finally {
    vi.unstubAllGlobals()
  }
})

it('redirects a legacy report link to Results and preserves the note, filters and fragment', async () => {
  clearSession()
  const me = vi.spyOn(authApi, 'me').mockRejectedValue(new Error('Signed out'))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  client.setQueryData(['auth-config'], { google_enabled: true, local_login_enabled: false })
  client.setQueryData(['hearthStatus'], { configured: false, available: false })
  const query = `report=${'a'.repeat(64)}&note=56b3ec7c-ece9-4cb2-8d87-693c2d591ce0&report_page=2`
  try {
    render(<QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/testing?tab=reports&${query}#chart`]}>
        <App />
        <CurrentLocation />
      </MemoryRouter>
    </QueryClientProvider>)
    expect(await screen.findByText('Sign in to view reports.')).toBeVisible()
    expect(screen.getByLabelText('Current location')).toHaveTextContent(`/results/rhaiis-analysis-reports?${query}#chart`)
  } finally {
    me.mockRestore()
  }
})

it('remembers both signed-in Results clicks when the first save is still pending', async () => {
  setSession({ username: 'viewer', role: 'user' })
  let finishFirstSave!: () => void
  const firstSave = new Promise<void>(resolve => { finishFirstSave = resolve })
  const save = vi.spyOn(authApi, 'saveSidebarChoice').mockResolvedValue(undefined).mockReturnValueOnce(firstSave)
  const client = new QueryClient()
  const key = ['sidebar-preferences', 'local:viewer']
  client.setQueryData(key, { performance: false })
  const view = renderLayout('/calendar', client)
  try {
    const link = screen.getByRole('link', { name: /^Results/ })
    fireEvent.click(link)
    expect(screen.getByRole('heading', { name: 'Coming Soon' })).toBeVisible()
    await waitFor(() => expect(save).toHaveBeenCalledWith('performance', true))
    fireEvent.click(link)
    finishFirstSave()
    await waitFor(() => expect(save.mock.calls).toEqual([['performance', true], ['performance', false]]))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Expand Results' })).toBeEnabled())
    expect(client.getQueryData(key)).toEqual({ performance: false })
  } finally {
    finishFirstSave()
    view.unmount()
    save.mockRestore()
    clearSession()
  }
})

it('keeps Reservations, its admin pending count, and Calendar inside Tools', () => {
  setSession({ username: 'test-admin', role: 'admin' })
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  client.setQueryData(['sidebar-preferences', 'local:test-admin'], { tools: true })
  client.setQueryData(['reservations', { status: 'pending' }], { total: 2 })
  const view = renderLayout('/clusters', client)
  try {
    const tools = within(screen.getByRole('button', { name: 'Collapse Tools' }).closest('li')!)
    fireEvent.click(tools.getByRole('link', { name: 'Reservations 2 pending' }))
    expect(screen.getByLabelText('Current location')).toHaveTextContent('/reservations')
    fireEvent.click(tools.getByRole('link', { name: 'Calendar' }))
    expect(tools.getByRole('link', { name: 'Calendar' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByLabelText('Current location')).toHaveTextContent('/calendar')
    expect(screen.getAllByRole('link', { name: /^Reservations/ })).toHaveLength(1)
  } finally {
    view.unmount()
    clearSession()
  }
})

it('starts Tools closed for a signed-in user with no Tools preference and saves the first expansion', async () => {
  setSession({ username: 'viewer', role: 'user' })
  const client = new QueryClient()
  const key = ['sidebar-preferences', 'local:viewer']
  client.setQueryData(key, { testing: true })
  const save = vi.spyOn(authApi, 'saveSidebarChoice').mockResolvedValue(undefined)
  const view = renderLayout('/clusters', client)
  try {
    const tools = screen.getByRole('button', { name: 'Expand Tools' })
    expect(tools).toHaveAttribute('aria-expanded', 'false')
    expect(save).not.toHaveBeenCalled()
    fireEvent.click(tools)
    expect(await screen.findByRole('link', { name: 'Calendar' })).toBeVisible()
    expect(save).toHaveBeenCalledWith('tools', true)
    expect(client.getQueryData(key)).toEqual({ testing: true, tools: true })
  } finally {
    view.unmount()
    save.mockRestore()
    clearSession()
  }
})
