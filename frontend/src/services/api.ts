import { isReportId, isReportLocation, isReportNoteId, reportCatalogPath } from '../utils/rhaiisReportLinks'
import axios from 'axios'
import type {
  Cluster,
  ClusterStatus,
  ClusterListResponse,
  ClusterTopology,
  PanelResponse,
  TopologyCheck,
  SidebarOption,
  SidebarPreferences,
  ScheduleCalendarWindow,
  OcpDetails,
  Operator,
  WorkloadsResponse,
  GpuAllocationStatus,
  ClusterCost,
  Reservation,
  ReservationListResponse,
  CalendarEvent,
  ClusterOccupancyResponse,
  HearthCluster,
  HearthClusterListResponse,
  HearthStatus,
  HearthConnectResponse,
  InstalledRhoai,
  BillingReport,
  CostRefreshStatus,
  HistoryPreferenceResponse,
  HistoryFilterOptionsResponse,
  HistoryViewState,
  AuthConfig,
  RefreshDisplayMode,
  RefreshDisplayPreference,
  FournosLiveJobSummaryResponse,
  MlflowDirectory,
} from '../types'
import { createLogger } from '../utils/logger'
import { clearSession } from '../stores/authStore'
import type { AuthSession } from '../stores/authStore'

const logger = createLogger('API')

const api = axios.create({
  baseURL: '/api/v1',
  headers: {
    'Content-Type': 'application/json',
  },
})

api.interceptors.response.use(
  (response) => {
    logger.debug('API response:', response.config.method?.toUpperCase(), response.config.url, response.status)
    return response
  },
  (error) => {
    const detail = error.response?.data?.detail
    if (detail) {
      error.message = detail
    }

    if (error.response?.status === 401 && !error.config?.url?.includes('/auth/')) {
      clearSession()
    }

    logger.error('API error:', error.config?.method?.toUpperCase(), error.config?.url, error.response?.status, error.message)
    return Promise.reject(error)
  }
)

export interface PanelParams {
  signal?: AbortSignal
  saved_only: boolean
  known_changed_at?: string | null
}

export type RhaiisReportStatus = 'ready' | 'queued' | 'generating' | 'no-report'

export interface RhaiisReportEntry {
  id: string
  status: RhaiisReportStatus
  job: string
  has_job: boolean
  model: string
  candidate: string
  baseline: string
  cluster: string
  accelerator: string
  filename: string
  timestamp: string
  timestamp_kind: 'generated' | 'uploaded' | 'requested'
}

export interface RhaiisReportNoteBody {
  body: string
  section: string
}

export interface RhaiisReportNote extends RhaiisReportNoteBody {
  id: string
  author: string
  created_at: string
  updated_at: string | null
  can_edit: boolean
  can_delete: boolean
}

export interface RhaiisReportNotePage {
  notes: RhaiisReportNote[]
  focused_note: RhaiisReportNote | null
  has_more: boolean
}

export interface RhaiisReportList {
  reports: RhaiisReportEntry[]
  total: number
  facets: Record<string, string[]>
  last_synced: string | null
  sync_delayed: boolean
}

const reportNotesUrl = (reportId: string) => `/rhaiis/reports/${encodeURIComponent(reportId)}/notes`
const reportNoteUrl = (reportId: string, noteId: string) => `${reportNotesUrl(reportId)}/${encodeURIComponent(noteId)}`

export const rhaiisReportsApi = {
  list: async (params: Record<string, string | number>, signal?: AbortSignal): Promise<RhaiisReportList> =>
    (await api.get('/rhaiis/reports', { params, signal })).data,
  get: async (id: string, signal?: AbortSignal): Promise<RhaiisReportEntry> =>
    (await api.get(`/rhaiis/reports/${encodeURIComponent(id)}`, { signal })).data,
  htmlUrl: (id: string) => `/api/v1/rhaiis/reports/${encodeURIComponent(id)}/html`,
  notes: async (reportId: string, page: number, focus: string | undefined, signal?: AbortSignal): Promise<RhaiisReportNotePage> =>
    (await api.get(reportNotesUrl(reportId), { params: { page, focus }, signal })).data,
  addNote: async (reportId: string, payload: RhaiisReportNoteBody): Promise<RhaiisReportNote> =>
    (await api.post(reportNotesUrl(reportId), payload)).data,
  editNote: async (reportId: string, noteId: string, payload: RhaiisReportNoteBody): Promise<RhaiisReportNote> =>
    (await api.patch(reportNoteUrl(reportId, noteId), payload)).data,
  deleteNote: async (reportId: string, noteId: string): Promise<void> => {
    await api.delete(reportNoteUrl(reportId, noteId))
  },
}

const reportLoginKey = 'rhaiis-report-after-login'

function reportLoginQuery(query: URLSearchParams): URLSearchParams | undefined {
  const reportId = query.get('report')
  if (reportId !== null && !isReportId(reportId)) return
  const destination = new URLSearchParams()
  if (reportId) {
    destination.set('report', reportId)
    const noteId = query.get('note')
    if (isReportNoteId(noteId)) destination.set('note', noteId)
  }
  for (const [key, value] of query) {
    if (key.startsWith('report_')) destination.set(key, value)
  }
  return destination
}

export function consumeReportLoginDestination(): string | undefined {
  try {
    const storedQuery = window.sessionStorage.getItem(reportLoginKey)
    window.sessionStorage.removeItem(reportLoginKey)
    if (storedQuery === null) return
    const query = reportLoginQuery(new URLSearchParams(storedQuery))
    if (query) return reportCatalogPath(query)
  } catch {
    // Storage availability does not affect the sign-in session.
  }
}

export const clusterApi = {
  list: async (activeOnly = false, includeLatestCost = false, includeGpuSummary = false): Promise<ClusterListResponse> => {
    const { data } = await api.get('/clusters', {
      params: { active_only: activeOnly, include_latest_cost: includeLatestCost || undefined, include_gpu_summary: includeGpuSummary || undefined },
    })
    return data
  },

  get: async (id: string): Promise<Cluster> => {
    const { data } = await api.get(`/clusters/${id}`)
    return data
  },

  create: async (cluster: { 
    name: string; 
    description?: string; 
    kubeconfig_content?: string; 
    api_server_url?: string;
    username?: string;
    password?: string;
    tags?: string[] 
  }): Promise<Cluster> => {
    const { data } = await api.post('/clusters', cluster)
    return data
  },

  update: async (id: string, cluster: Partial<Cluster>): Promise<Cluster> => {
    const { data } = await api.put(`/clusters/${id}`, cluster)
    return data
  },

  delete: async (id: string): Promise<void> => {
    await api.delete(`/clusters/${id}`)
  },

  getStatus: async (id: string): Promise<ClusterStatus> => {
    const { data } = await api.get(`/clusters/${id}/status`)
    return data
  },

  refreshStatus: async (id: string): Promise<ClusterStatus> => {
    const { data } = await api.post(`/clusters/${id}/refresh`)
    return data
  },

  uploadKubeconfig: async (id: string, file: File): Promise<Cluster> => {
    const formData = new FormData()
    formData.append('file', file)
    const { data } = await api.post(`/clusters/${id}/kubeconfig`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
    return data
  },

  validateKubeconfig: async (file: File): Promise<{ valid: boolean; contexts?: string[]; api_server?: string }> => {
    const formData = new FormData()
    formData.append('file', file)
    const { data } = await api.post('/clusters/validate-kubeconfig', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
    return data
  },

  loginWithCredentials: async (id: string, credentials: { api_server_url: string; username: string; password: string }): Promise<Cluster> => {
    const { data } = await api.post(`/clusters/${id}/login`, credentials)
    return data
  },

  testCredentials: async (credentials: { api_server_url: string; username: string; password: string }): Promise<{ valid: boolean; api_server: string; auth_type: string }> => {
    const { data } = await api.post('/clusters/test-credentials', credentials)
    return data
  },

  getTopology: async (id: string, signal?: AbortSignal, knownChangedAt?: string | null): Promise<ClusterTopology | TopologyCheck> => {
    const { data } = await api.get(`/clusters/${id}/topology`, { signal, params: { known_changed_at: knownChangedAt } })
    return data
  },

  checkTopology: async (id: string, signal?: AbortSignal, knownChangedAt?: string | null): Promise<ClusterTopology | TopologyCheck> => {
    const { data } = await api.post(`/clusters/${id}/topology/check`, undefined, { signal, params: { known_changed_at: knownChangedAt } })
    return data
  },

  getOcpDetails: async (id: string, { signal, ...params }: PanelParams): Promise<PanelResponse<OcpDetails>> => {
    const { data } = await api.get(`/clusters/${id}/ocp-details`, { signal, params })
    return data
  },

  getOperators: async (id: string, { signal, ...params }: PanelParams): Promise<PanelResponse<{ operators: Operator[]; total: number }>> => {
    const { data } = await api.get(`/clusters/${id}/operators`, { signal, params })
    return data
  },

  getWorkloads: async (id: string, { signal, ...params }: PanelParams, namespace?: string): Promise<PanelResponse<WorkloadsResponse>> => {
    const { data } = await api.get(`/clusters/${id}/workloads`, { signal, params: { ...params, namespace } })
    return data
  },

  getGpuStatus: async (id: string): Promise<GpuAllocationStatus> => {
    const { data } = await api.get(`/clusters/${id}/gpu-status`)
    return data
  },

  getGpuPodHistory: async (id: string, limit = 25): Promise<{
    pods: Array<{
      name: string
      namespace: string
      gpu_count: number
      node?: string
      first_seen: string
      last_seen: string
      finished_at: string
    }>
    total: number
  }> => {
    const { data } = await api.get(`/clusters/${id}/gpu-pod-history`, { params: { limit } })
    return data
  },

  getCost: async (id: string): Promise<ClusterCost[]> => {
    const { data } = await api.get(`/clusters/${id}/cost`)
    return data.costs
  },

  refreshCost: async (id: string): Promise<ClusterCost[]> => {
    const { data } = await api.post(`/clusters/${id}/cost/refresh`)
    return data.costs
  },

  getRefreshSchedule: async (): Promise<{
    server_time: string
    last_refresh: string | null
    next_refresh: string | null
    in_progress: boolean
    total: number
    completed: number
  }> => {
    const { data } = await api.get('/clusters/refresh-schedule')
    return data
  },

  getRefreshDisplayPreference: async (): Promise<RefreshDisplayPreference> => {
    const { data } = await api.get('/clusters/refresh-display-preference')
    return data
  },

  saveRefreshDisplayPreference: async (
    mode: RefreshDisplayMode,
  ): Promise<RefreshDisplayPreference> => {
    const { data } = await api.put('/clusters/refresh-display-preference', { mode })
    return data
  },
}

export const reservationApi = {
  list: async (params?: {
    cluster_id?: string
    user_name?: string
    start_date?: string
    end_date?: string
    status?: string
  }): Promise<ReservationListResponse> => {
    const { data } = await api.get('/reservations', { params })
    return data
  },

  get: async (id: string): Promise<Reservation> => {
    const { data } = await api.get(`/reservations/${id}`)
    return data
  },

  create: async (reservation: Omit<Reservation, 'id' | 'status' | 'created_at' | 'updated_at' | 'color'>): Promise<Reservation> => {
    const { data } = await api.post('/reservations', reservation)
    return data
  },

  update: async (id: string, reservation: Partial<Reservation>): Promise<Reservation> => {
    const { data } = await api.put(`/reservations/${id}`, reservation)
    return data
  },

  delete: async (id: string): Promise<void> => {
    await api.delete(`/reservations/${id}`)
  },

  cancel: async (id: string): Promise<Reservation> => {
    const { data } = await api.post(`/reservations/${id}/cancel`)
    return data
  },

  approve: async (id: string): Promise<Reservation> => {
    const { data } = await api.post(`/reservations/${id}/approve`)
    return data
  },

  deny: async (id: string, reason?: string): Promise<Reservation> => {
    const { data } = await api.post(`/reservations/${id}/deny`, { reason })
    return data
  },

  requestModification: async (id: string, changes: Record<string, unknown>): Promise<Reservation> => {
    const { data } = await api.post(`/reservations/${id}/request-modification`, changes)
    return data
  },

  approveModification: async (id: string): Promise<Reservation> => {
    const { data } = await api.post(`/reservations/${id}/approve-modification`)
    return data
  },

  denyModification: async (id: string, reason?: string): Promise<Reservation> => {
    const { data } = await api.post(`/reservations/${id}/deny-modification`, { reason })
    return data
  },

  getCalendarEvents: async (startDate: string, endDate: string, clusterId?: string): Promise<CalendarEvent[]> => {
    const { data } = await api.get('/reservations/calendar', {
      params: { start_date: startDate, end_date: endDate, cluster_id: clusterId },
    })
    return data
  },

  getCurrentReservations: async (clusterId: string): Promise<ClusterOccupancyResponse> => {
    const { data } = await api.get(`/reservations/cluster/${clusterId}/current`)
    return data
  },
}

export const hearthApi = {
  getStatus: async (): Promise<HearthStatus> => {
    const { data } = await api.get('/hearth/status')
    return data
  },

  connect: async (file: File): Promise<HearthConnectResponse> => {
    const formData = new FormData()
    formData.append('file', file)
    const { data } = await api.post('/hearth/connect', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
    return data
  },

  connectWithCredentials: async (credentials: {
    api_server_url: string
    username: string
    password: string
  }): Promise<HearthConnectResponse> => {
    const { data } = await api.post('/hearth/connect/credentials', credentials)
    return data
  },

  disconnect: async (): Promise<HearthConnectResponse> => {
    const { data } = await api.post('/hearth/disconnect')
    return data
  },

  listClusters: async (): Promise<HearthClusterListResponse> => {
    const { data } = await api.get('/hearth/clusters')
    return data
  },

  getCluster: async (name: string): Promise<HearthCluster> => {
    const { data } = await api.get(`/hearth/clusters/${name}`, { params: { allow_saved_hardware: true } })
    return data
  },
}

export const authApi = {
  getSidebarPreferences: async (): Promise<SidebarPreferences> => {
    const { data } = await api.get('/auth/me/sidebar')
    return data
  },

  saveSidebarChoice: async (option: SidebarOption, expanded: boolean): Promise<void> => {
    await api.put(`/auth/me/sidebar/${option}`, { expanded })
  },

  config: async (): Promise<AuthConfig> => {
    const { data } = await api.get('/auth/config')
    return data
  },

  login: async (username: string, password: string): Promise<AuthSession> => {
    const { data } = await api.post('/auth/login', { username, password })
    return data
  },

  loginWithGoogle: (): void => {
    const params = new URLSearchParams(window.location.search)
    const query = isReportLocation(window.location.pathname, params) ? reportLoginQuery(params) : undefined
    try {
      if (query) window.sessionStorage.setItem(reportLoginKey, query.toString())
      else window.sessionStorage.removeItem(reportLoginKey)
    } catch {
      // Sign-in works without restoring the report destination.
    }
    window.location.assign('/api/v1/auth/google/login')
  },

  completeGoogleLogin: async (code: string, state: string): Promise<AuthSession> => {
    const { data } = await api.post('/auth/google/callback', { code, state })
    return data
  },

  logout: async (): Promise<void> => {
    await api.post('/auth/logout')
  },

  me: async (): Promise<AuthSession> => {
    const { data } = await api.get('/auth/me')
    return data
  },
}

export type AccountProvider = 'github' | 'slack'
export interface AccountConnection {
  provider: AccountProvider
  username: string
  name: string
  workspace_id: string
  connected_at: string
}

export const accountConnectionsApi = {
  list: async (): Promise<{ user_display_name?: string; connections: AccountConnection[]; available: Record<AccountProvider, boolean> }> => {
    const { data } = await api.get('/auth/connections')
    return data
  },
  connect: async (provider: AccountProvider): Promise<{ url: string }> => {
    const { data } = await api.post(`/auth/connections/${provider}/connect`)
    return data
  },
  disconnect: async (provider: AccountProvider): Promise<void> => { await api.delete(`/auth/connections/${provider}`) },
}

export interface SlackSettings {
  webhook_url_masked: string | null
  enabled: boolean
}

export interface ManagedUser {
  id: string
  username: string
  email: string
  full_name: string | null
  role: 'admin' | 'user'
  is_active: boolean
  created_at: string
  updated_at: string
}

export const settingsApi = {
  getUsers: async (): Promise<ManagedUser[]> => {
    const { data } = await api.get('/settings/users')
    return data
  },

  updateUserRole: async (userId: string, role: 'admin' | 'user'): Promise<ManagedUser> => {
    const { data } = await api.patch(`/settings/users/${userId}/role`, { role })
    return data
  },

  getSlack: async (): Promise<SlackSettings> => {
    const { data } = await api.get('/settings/slack')
    return data
  },

  updateSlack: async (webhook_url: string | null): Promise<SlackSettings> => {
    const { data } = await api.put('/settings/slack', { webhook_url })
    return data
  },

  testSlack: async (): Promise<{ status: string; message: string }> => {
    const { data } = await api.post('/settings/slack/test')
    return data
  },
}

export const billingApi = {
  upload: async (file: File, autoRefresh = true): Promise<BillingReport> => {
    const formData = new FormData()
    formData.append('file', file)
    const { data } = await api.post('/billing/upload', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      params: { auto_refresh: autoRefresh },
    })
    return data
  },

  listReports: async (): Promise<{ reports: BillingReport[] }> => {
    const { data } = await api.get('/billing/reports')
    return data
  },

  deleteReport: async (billingMonth: string): Promise<void> => {
    await api.delete(`/billing/${billingMonth}`)
  },

  getCostRefreshStatus: async (): Promise<CostRefreshStatus> => {
    const { data } = await api.get('/billing/cost-refresh-status')
    return data
  },
}

export const costExplorerApi = {
  getYearSummary: async (year: number) => {
    const { data } = await api.get(`/cost-explorer/year/${year}`)
    return data
  },

  getClusterEstimate: async (clusterId: string, month?: string) => {
    const { data } = await api.get(`/cost-explorer/clusters/${clusterId}/estimate`, {
      params: month ? { month } : undefined,
    })
    return data
  },

  getWorkloads: async (clusterId: string, month?: string) => {
    const { data } = await api.get(`/cost-explorer/clusters/${clusterId}/workloads`, {
      params: month ? { month } : undefined,
    })
    return data
  },

  getRates: async () => {
    const { data } = await api.get('/cost-explorer/rates')
    return data
  },

  refreshRates: async () => {
    const { data } = await api.post('/cost-explorer/rates/refresh')
    return data
  },

  getSnapshots: async (start: string, end: string, granularity: string, clusterId?: string) => {
    const { data } = await api.get('/cost-explorer/snapshots', {
      params: { start, end, granularity, ...(clusterId ? { cluster_id: clusterId } : {}) },
    })
    return data
  },

  recomputeSnapshots: async () => {
    const { data } = await api.post('/cost-explorer/snapshots/recompute')
    return data
  },
}

export const fournosApi = {
  getLiveJobSummary: async (): Promise<FournosLiveJobSummaryResponse> => {
    const { data } = await api.get('/fournos/jobs/live-summary')
    return data
  },

  listJobs: async (params: {
    tab?: string
    project?: string
    cluster?: string
    status?: string
    owner?: string
    requester_scope?: 'all' | 'mine'
    q?: string
    identity?: string
    failure_outcome?: string
    repository?: string
    pr_number?: number
    source_sha?: string
    forge?: string
    work_item_provider?: string
    work_item_key?: string
    tags?: string
    start_time?: string
    end_time?: string
    sort_by?: string
    sort_dir?: 'asc' | 'desc'
    page?: number
    per_page?: number
  } = {}) => {
    // Some managed browser profiles cancel requests containing `/jobs`
    // before they reach the server. `/runs` is a backward-compatible alias
    // for the same list handler; job-specific APIs retain their existing URLs.
    const { data } = await api.get('/fournos/runs', { params })
    return data
  },

  getHistoryPreference: async (): Promise<HistoryPreferenceResponse> => {
    const { data } = await api.get('/fournos/history/preferences')
    return data
  },

  saveHistoryPreference: async (state: HistoryViewState): Promise<HistoryPreferenceResponse> => {
    const { data } = await api.put('/fournos/history/preferences', { state })
    return data
  },

  resetHistoryPreference: async (): Promise<{ status: string; deleted: boolean }> => {
    const { data } = await api.delete('/fournos/history/preferences')
    return data
  },

  getHistoryFilterOptions: async (): Promise<HistoryFilterOptionsResponse> => {
    const { data } = await api.get('/fournos/history/filter-options')
    return data
  },

  getJob: async (name: string) => {
    const { data } = await api.get(`/fournos/jobs/${name}`)
    return data
  },

  getMlflowDirectory: async (job: string, path: string, pageToken: string, signal: AbortSignal): Promise<MlflowDirectory> => {
    const { data } = await api.get(`/fournos/jobs/${encodeURIComponent(job)}/mlflow/artifacts`, {
      params: { path, page_token: pageToken || undefined }, signal,
    })
    return data
  },

  getMlflowPreview: async (job: string, path: string, signal: AbortSignal): Promise<{ text: string }> => {
    const { data } = await api.get(`/fournos/jobs/${encodeURIComponent(job)}/mlflow/preview`, {
      params: { path }, signal,
    })
    return data
  },

  getInferenceLogsAvailability: async (name: string): Promise<{ available: boolean }> => {
    const { data } = await api.get(`/fournos/jobs/${encodeURIComponent(name)}/inference-logs/availability`)
    return data
  },

  getInferenceServerLogs: async (name: string): Promise<import('../types').InferenceServerLogs> => {
    const { data } = await api.get(`/fournos/jobs/${encodeURIComponent(name)}/inference-logs`)
    return data
  },

  searchJobNames: async (query: string): Promise<{ items: Array<{ name: string; status: string; source: string }> }> => {
    const { data } = await api.get('/fournos/jobs/name-search', { params: { q: query } })
    return data
  },

  getJobEvents: async (name: string) => {
    const { data } = await api.get(`/fournos/jobs/${name}/events`)
    return data
  },

  getWorkItemConfig: async (): Promise<import('../types').WorkItemConfig> => {
    const { data } = await api.get('/fournos/work-items/config')
    return data
  },

  updateJobWorkItems: async (
    name: string,
    workItems: import('../types').WorkItemReference[]
  ): Promise<import('../types').WorkItemReference[]> => {
    const { data } = await api.put(`/fournos/jobs/${name}/work-items`, { work_items: workItems })
    return data
  },

  listRunGroups: async (includeArchived = false): Promise<import('../types').RunGroupReference[]> => {
    const { data } = await api.get('/fournos/run-groups', {
      params: includeArchived ? { include_archived: true } : undefined,
    })
    return data
  },

  createRunGroup: async (
    group: import('../types').RunGroupCreate
  ): Promise<import('../types').RunGroupReference> => {
    const { data } = await api.post('/fournos/run-groups', group)
    return data
  },

  updateRunGroup: async (
    id: string,
    update: import('../types').RunGroupUpdate
  ): Promise<import('../types').RunGroupReference> => {
    const { data } = await api.patch(`/fournos/run-groups/${id}`, update)
    return data
  },

  updateJobRunGroups: async (
    name: string,
    groupIds: string[]
  ): Promise<import('../types').RunGroupReference[]> => {
    const { data } = await api.put(`/fournos/jobs/${name}/run-groups`, { group_ids: groupIds })
    return data
  },

  cancelJob: async (name: string) => {
    const { data } = await api.post(`/fournos/jobs/${name}/cancel`)
    return data
  },

  rerunJob: async (name: string) => {
    const { data } = await api.post(`/fournos/jobs/${name}/rerun`)
    return data
  },

  editSubmitJob: async (name: string, spec: Record<string, unknown>) => {
    const { data } = await api.post(`/fournos/jobs/${name}/edit-submit`, { spec })
    return data
  },

  getCptRuns: async (params: {
    project?: string
    version?: string
    accelerator?: string
    cluster?: string
    owner?: string
    show_stopped?: boolean
    page?: number
    per_page?: number
  } = {}): Promise<import('../types').CptRunListResponse> => {
    const { data } = await api.get('/fournos/cpt-runs', { params })
    return data
  },

  getCptRunGroup: async (groupId: string): Promise<import('../types').CptRunGroup> => {
    const { data } = await api.get(`/fournos/cpt-runs/${encodeURIComponent(groupId)}`)
    return data
  },

  stopCptRunGroup: async (groupId: string): Promise<import('../types').StopCptRunGroupResponse> => {
    const { data } = await api.post(`/fournos/cpt-runs/groups/${groupId}/stop`)
    return data
  },

  updateCptRunVersion: async (
    runId: string,
    versionLabel: string,
  ): Promise<import('../types').UpdateCptRunVersionResponse> => {
    const { data } = await api.post(`/fournos/cpt-runs/${runId}/version`, {
      version_label: versionLabel,
    })
    return data
  },

  deleteHistoryJob: async (name: string) => {
    const { data } = await api.delete(`/fournos/history/${name}`)
    return data
  },

  submitJob: async (req: import('../types').SubmitJobRequest) => {
    const { data } = await api.post('/fournos/submit', req)
    return data
  },

  listProjects: async () => {
    const { data } = await api.get('/fournos/projects')
    return data
  },

  getProjectInfo: async (name: string) => {
    const { data } = await api.get(`/fournos/projects/${name}`)
    return data
  },

  getProjectUiSchema: async (name: string) => {
    const { data } = await api.get(`/fournos/projects/${name}/ui-schema`)
    return data
  },

  getLlmDDeploymentCatalog: async (revision: string, signal: AbortSignal) => {
    const { data } = await api.get<import('../utils/llmDFormState').LlmDCatalog>(
      '/fournos/projects/llm_d/deployment-catalog', { params: { revision }, signal },
    )
    return data
  },

  getInstalledRhoai: async (cluster: string, signal: AbortSignal) => {
    const { data } = await api.get<InstalledRhoai>('/fournos/projects/llm_d/installed-rhoai', {
      params: { cluster }, signal,
    })
    return data
  },

  refreshProjectUiSchema: async (name: string) => {
    const { data } = await api.post(`/fournos/projects/${name}/ui-schema/refresh`)
    return data
  },

  listPipelines: async () => {
    const { data } = await api.get('/fournos/pipelines')
    return data
  },

  // ─── Recurring jobs (native FournosJob spec.schedule) ─────────────────

  listRecurringJobs: async (cluster?: string) => {
    const { data } = await api.get('/fournos/recurring-jobs', { params: cluster ? { cluster } : undefined })
    return data
  },

  getRecurringJobChildren: async (name: string) => {
    const { data } = await api.get(`/fournos/recurring-jobs/${name}/children`)
    return data
  },

  triggerRecurringJob: async (name: string) => {
    const { data } = await api.post(`/fournos/recurring-jobs/${name}/trigger`)
    return data
  },

  deleteRecurringJob: async (name: string) => {
    const { data } = await api.delete(`/fournos/recurring-jobs/${name}`)
    return data
  },

  // ─── Cluster locks (native FournosJob spec.lockOnly) ───────────────────

  listClusterLocks: async (cluster?: string) => {
    const { data } = await api.get('/fournos/cluster-locks', { params: cluster ? { cluster } : undefined })
    return data
  },

  createClusterLock: async (req: import('../types').CreateClusterLockRequest) => {
    const { data } = await api.post('/fournos/cluster-locks', req)
    return data
  },

  deleteClusterLock: async (name: string) => {
    const { data } = await api.delete(`/fournos/cluster-locks/${name}`)
    return data
  },

  getClusterOverview: async (cluster: string, calendar?: ScheduleCalendarWindow) => {
    const { data } = await api.get(`/fournos/clusters/${cluster}/overview`, { params: calendar })
    return data
  },

  // ─── Calendar slot holds (ephemeral, UX-only anti-race claim) ─────────

  listSlotHolds: async (cluster: string) => {
    const { data } = await api.get(`/fournos/clusters/${cluster}/slot-holds`)
    return data
  },

  holdSlot: async (cluster: string, startTime: string) => {
    const { data } = await api.post(`/fournos/clusters/${cluster}/slot-holds`, { start_time: startTime })
    return data
  },

  releaseSlot: async (cluster: string, startTime: string) => {
    const { data } = await api.delete(`/fournos/clusters/${cluster}/slot-holds`, { params: { start_time: startTime } })
    return data
  },

  getGithubPRs: async () => {
    const { data } = await api.get('/fournos/github/open-prs')
    return data
  },

  getGithubReleases: async () => {
    const { data } = await api.get('/fournos/github/releases')
    return data
  },

  refreshGithubPRs: async () => {
    const { data } = await api.post('/fournos/github/open-prs/refresh')
    return data
  },

  getGithubSyncStatus: async () => {
    const { data } = await api.get('/fournos/github/sync-status')
    return data
  },

  refreshGithubSync: async () => {
    const { data } = await api.post('/fournos/github/sync')
    return data
  },

  submitMatrix: async (req: import('../types').SubmitMatrixRequest) => {
    const { data } = await api.post('/fournos/submit-matrix', req)
    return data
  },
}

export default api
