import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { fournosApi } from '../services/api'
import { getPreferenceAccount, getViewerCacheKey } from '../stores/authStore'
import type {
  FournosJobListResponse,
  FournosLiveJobSummaryResponse,
  FournosJobDetailResponse,
  FournosJobEvent,
  RecurringJob,
  ScheduleChildJob,
  ClusterLock,
  ClusterOverview,
  ScheduleCalendarWindow,
  CreateClusterLockRequest,
  ForgeProject,
  GitHubPR,
  GitHubRelease,
  GithubSyncStatus,
  SlotHold,
  SubmitJobRequest,
  SubmitJobResponse,
  SubmitMatrixRequest,
  SubmitMatrixResponse,
  ProjectUiSchemaResponse,
  HistoryPreferenceResponse,
  HistoryFilterOptionsResponse,
  HistoryViewState,
  WorkItemConfig,
  WorkItemReference,
  RunGroupCreate,
  RunGroupReference,
  CptRunGroup,
  CptRunListResponse,
  StopCptRunGroupResponse,
  UpdateCptRunVersionResponse,
} from '../types'

// ─── Jobs ──────────────────────────────────────────────────────────────

export function useFournosJobs(params: {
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
} = {}, enabled = true) {
  return useQuery<FournosJobListResponse>({
    queryKey: ['fournos-jobs', params, getViewerCacheKey()],
    queryFn: () => fournosApi.listJobs(params),
    enabled,
    refetchInterval: params.tab === 'live' ? 5000 : false,
    retry: 1,
  })
}

export function useFournosLiveJobSummary(enabled = true) {
  return useQuery<FournosLiveJobSummaryResponse>({
    queryKey: ['fournos-live-job-summary'],
    queryFn: () => fournosApi.getLiveJobSummary(),
    enabled,
    staleTime: 10_000,
    refetchInterval: 30_000,
    retry: 1,
  })
}

const historyPreferenceKey = (account = getPreferenceAccount()) => ['fournos-history-preference', account] as const

export function useHistoryPreference(enabled: boolean) {
  return useQuery<HistoryPreferenceResponse>({
    queryKey: historyPreferenceKey(),
    queryFn: () => fournosApi.getHistoryPreference(),
    enabled,
    retry: 1,
  })
}

export function useHistoryFilterOptions(enabled: boolean) {
  return useQuery<HistoryFilterOptionsResponse>({
    queryKey: ['fournos-history-filter-options', getViewerCacheKey()],
    queryFn: () => fournosApi.getHistoryFilterOptions(),
    enabled,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  })
}

export function useSaveHistoryPreference() {
  const qc = useQueryClient()
  return useMutation({
    scope: { id: `history-preference-${getPreferenceAccount()}` },
    mutationFn: ({ account, state }: { account: string; state: HistoryViewState }) => {
      if (account !== getPreferenceAccount()) throw new Error('The signed-in account changed before saving the History view')
      return fournosApi.saveHistoryPreference(state)
    },
    onSuccess: (data, { account }) => qc.setQueryData(historyPreferenceKey(account), data),
    onError: (error) => toast.error(error.message || 'Failed to save History view'),
  })
}

export function useResetHistoryPreference() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => fournosApi.resetHistoryPreference(),
    onMutate: () => historyPreferenceKey(),
    onSuccess: (_data, _variables, key) => {
      if (key) qc.removeQueries({ queryKey: key })
    },
    onError: (error) => toast.error(error.message || 'Failed to reset History view'),
  })
}

export function useFournosJob(name: string | undefined, skipNotFoundRetry = false) {
  const isNotFound = (error: Error | null) =>
    (error as { response?: { status?: number } } | null)?.response?.status === 404
  return useQuery<FournosJobDetailResponse>({
    queryKey: ['fournos-job', name, getViewerCacheKey()],
    queryFn: () => fournosApi.getJob(name!),
    enabled: !!name,
    ...(skipNotFoundRetry && {
      retry: (failureCount: number, error: Error) => !isNotFound(error) && failureCount < 3,
    }),
    refetchInterval: (query) =>
      skipNotFoundRetry && !query.state.data && isNotFound(query.state.error) ? false : 5000,
  })
}

export function useInferenceLogsAvailability(name: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['fournos-inference-logs-availability', name],
    queryFn: () => fournosApi.getInferenceLogsAvailability(name!),
    enabled: !!name && enabled,
    refetchInterval: 10_000,
    retry: false,
  })
}

export function useInferenceServerLogs(name: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['fournos-inference-logs', name],
    queryFn: () => fournosApi.getInferenceServerLogs(name!),
    enabled: !!name && enabled,
    refetchInterval: 10_000,
    retry: false,
  })
}

export function useWorkItemConfig() {
  return useQuery<WorkItemConfig>({
    queryKey: ['fournos-work-item-config'],
    queryFn: () => fournosApi.getWorkItemConfig(),
    staleTime: Infinity,
    retry: 1,
  })
}

export function useUpdateJobWorkItems(name: string | undefined) {
  const qc = useQueryClient()
  return useMutation<WorkItemReference[], Error, WorkItemReference[]>({
    mutationFn: (workItems) => fournosApi.updateJobWorkItems(name!, workItems),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['fournos-job', name] })
      qc.invalidateQueries({ queryKey: ['fournos-jobs'] })
      qc.invalidateQueries({ queryKey: ['fournos-history-filter-options'] })
      toast.success('Work-item associations updated')
    },
    onError: (error) => toast.error(error.message || 'Failed to update work items'),
  })
}

export function useRunGroups(includeArchived = false) {
  return useQuery<RunGroupReference[]>({
    queryKey: ['fournos-run-groups', includeArchived],
    queryFn: () => fournosApi.listRunGroups(includeArchived),
    staleTime: 60_000,
    retry: 1,
  })
}

export function useCreateRunGroup() {
  const qc = useQueryClient()
  return useMutation<RunGroupReference, Error, RunGroupCreate>({
    mutationFn: (group) => fournosApi.createRunGroup(group),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['fournos-run-groups'] })
      toast.success('Run group created')
    },
    onError: (error) => toast.error(error.message || 'Failed to create run group'),
  })
}

export function useUpdateJobRunGroups(name: string | undefined) {
  const qc = useQueryClient()
  return useMutation<RunGroupReference[], Error, string[]>({
    mutationFn: (groupIds) => fournosApi.updateJobRunGroups(name!, groupIds),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['fournos-job', name] })
      qc.invalidateQueries({ queryKey: ['fournos-jobs'] })
      toast.success('Run grouping updated')
    },
    onError: (error) => toast.error(error.message || 'Failed to update run grouping'),
  })
}

export function useFournosJobEvents(name: string | undefined) {
  return useQuery<FournosJobEvent[]>({
    queryKey: ['fournos-job-events', name],
    queryFn: () => fournosApi.getJobEvents(name!),
    enabled: !!name,
  })
}

export function useCancelJob() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (name: string) => fournosApi.cancelJob(name),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['fournos-jobs'] })
      qc.invalidateQueries({ queryKey: ['fournos-job'] })
    },
  })
}

export function useRerunJob() {
  const qc = useQueryClient()
  return useMutation<SubmitJobResponse, Error, string>({
    mutationFn: (name: string) => fournosApi.rerunJob(name),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['fournos-jobs'] })
    },
  })
}

export function useEditSubmitJob(name: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (spec: Record<string, unknown>) => fournosApi.editSubmitJob(name, spec),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['fournos-jobs'] })
      toast.success('Edited job submitted')
    },
    onError: (error: Error) => toast.error(error.message || 'Failed to submit edited job'),
  })
}

export function useDeleteHistoryJob() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (name: string) => fournosApi.deleteHistoryJob(name),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['fournos-jobs'] })
    },
  })
}

export function useSubmitJob() {
  const qc = useQueryClient()
  return useMutation<SubmitJobResponse, Error, SubmitJobRequest>({
    mutationFn: (req) => fournosApi.submitJob(req),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['fournos-jobs'] })
    },
  })
}

// ─── Projects & Pipelines ──────────────────────────────────────────────

export function useForgeProjects() {
  return useQuery<ForgeProject[]>({
    queryKey: ['forge-projects'],
    queryFn: () => fournosApi.listProjects(),
    staleTime: 5 * 60 * 1000,
  })
}

export function useProjectUiSchema(name: string | undefined) {
  return useQuery<ProjectUiSchemaResponse>({
    queryKey: ['project-ui-schema', name],
    queryFn: () => fournosApi.getProjectUiSchema(name!),
    enabled: !!name,
    staleTime: 5 * 60 * 1000,
    retry: false,
  })
}

export function useLlmDDeploymentCatalog(revision: string) {
  const [settledRevision, setSettledRevision] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setSettledRevision(revision), 350)
    return () => clearTimeout(timer)
  }, [revision])

  const hasRevision = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/.test(revision)
  const enabled = hasRevision && settledRevision === revision
  const query = useQuery({
    queryKey: ['llm-d-deployment-catalog', settledRevision],
    queryFn: ({signal}) => fournosApi.getLlmDDeploymentCatalog(settledRevision, signal),
    enabled,
    staleTime: 5 * 60 * 1000,
    retry: false,
  })
  return {
    catalog: enabled ? query.data : undefined,
    checking: hasRevision && (!enabled || query.isPending || (query.isFetching && !query.data)),
    unavailable: Boolean(revision && !hasRevision) || (enabled && query.isError),
    retry: enabled ? () => { void query.refetch() } : undefined,
  }
}

export function useRefreshProjectUiSchema() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (name: string) => fournosApi.refreshProjectUiSchema(name),
    onSuccess: (_data, name) => {
      qc.invalidateQueries({ queryKey: ['project-ui-schema', name] })
    },
  })
}

export function usePipelines() {
  return useQuery<string[]>({
    queryKey: ['fournos-pipelines'],
    queryFn: () => fournosApi.listPipelines(),
    staleTime: 30 * 60 * 1000,
  })
}

// ─── Recurring jobs (native FournosJob spec.schedule) ──────────────────

export function useRecurringJobs(cluster?: string) {
  return useQuery<RecurringJob[]>({
    queryKey: ['fournos-recurring-jobs', cluster, getViewerCacheKey()],
    queryFn: () => fournosApi.listRecurringJobs(cluster),
    refetchInterval: 30000,
  })
}

export function useRecurringJobChildren(name: string | undefined) {
  return useQuery<ScheduleChildJob[]>({
    queryKey: ['fournos-recurring-job-children', name, getViewerCacheKey()],
    queryFn: () => fournosApi.getRecurringJobChildren(name!),
    enabled: !!name,
    refetchInterval: 10000,
  })
}

export function useTriggerRecurringJob() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (name: string) => fournosApi.triggerRecurringJob(name),
    onSuccess: (_data, name) => {
      qc.invalidateQueries({ queryKey: ['fournos-recurring-jobs'] })
      qc.invalidateQueries({ queryKey: ['fournos-recurring-job-children', name] })
      qc.invalidateQueries({ queryKey: ['fournos-jobs'] })
    },
  })
}

export function useDeleteRecurringJob() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (name: string) => fournosApi.deleteRecurringJob(name),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['fournos-recurring-jobs'] })
      qc.invalidateQueries({ queryKey: ['fournos-jobs'] })
    },
  })
}

// ─── Cluster locks (native FournosJob spec.lockOnly) ────────────────────

export function useClusterLocks(cluster?: string) {
  return useQuery<ClusterLock[]>({
    queryKey: ['fournos-cluster-locks', cluster, getViewerCacheKey()],
    queryFn: () => fournosApi.listClusterLocks(cluster),
    refetchInterval: 30000,
  })
}

export function useCreateClusterLock() {
  const qc = useQueryClient()
  return useMutation<ClusterLock, Error, CreateClusterLockRequest>({
    mutationFn: (req) => fournosApi.createClusterLock(req),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['fournos-cluster-locks'] })
      qc.invalidateQueries({ queryKey: ['fournos-cluster-overview'] })
      qc.invalidateQueries({ queryKey: ['fournos-jobs'] })
    },
  })
}

export function useDeleteClusterLock() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (name: string) => fournosApi.deleteClusterLock(name),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['fournos-cluster-locks'] })
      qc.invalidateQueries({ queryKey: ['fournos-cluster-overview'] })
      qc.invalidateQueries({ queryKey: ['fournos-jobs'] })
    },
  })
}

export function useClusterOverview(cluster: string | undefined, calendar?: ScheduleCalendarWindow) {
  return useQuery<ClusterOverview>({
    queryKey: ['fournos-cluster-overview', cluster, getViewerCacheKey(), calendar],
    queryFn: () => fournosApi.getClusterOverview(cluster!, calendar),
    staleTime: 0,
    enabled: !!cluster,
    refetchInterval: 15000,
  })
}

// ─── Calendar slot holds (ephemeral, UX-only anti-race claim) ──────────

export function useSlotHolds(cluster: string | undefined, enabled = true) {
  return useQuery<SlotHold[]>({
    queryKey: ['fournos-slot-holds', cluster],
    queryFn: () => fournosApi.listSlotHolds(cluster!),
    enabled: !!cluster && enabled,
    refetchInterval: 8000,
  })
}

export function useHoldSlot() {
  const qc = useQueryClient()
  return useMutation<SlotHold, Error, { cluster: string; startTime: string }>({
    mutationFn: ({ cluster, startTime }) => fournosApi.holdSlot(cluster, startTime),
    onSuccess: (_data, { cluster }) => {
      qc.invalidateQueries({ queryKey: ['fournos-slot-holds', cluster] })
    },
  })
}

export function useReleaseSlot() {
  const qc = useQueryClient()
  return useMutation<unknown, Error, { cluster: string; startTime: string }>({
    mutationFn: ({ cluster, startTime }) => fournosApi.releaseSlot(cluster, startTime),
    onSuccess: (_data, { cluster }) => {
      qc.invalidateQueries({ queryKey: ['fournos-slot-holds', cluster] })
    },
  })
}

// ─── GitHub PRs ────────────────────────────────────────────────────────

export function useGithubPRs() {
  return useQuery<GitHubPR[]>({
    queryKey: ['github-prs'],
    queryFn: () => fournosApi.getGithubPRs(),
    // Server caches this indefinitely (fetched from GitHub once, reused for
    // everyone) — mirror that here so we don't refetch on every mount/focus.
    // Use useRefreshGithubPRs() to force a real refresh from GitHub.
    staleTime: Infinity,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  })
}

export function useGithubReleases(enabled = true) {
  return useQuery<GitHubRelease[]>({
    queryKey: ['github-releases'],
    queryFn: () => fournosApi.getGithubReleases(),
    enabled,
    staleTime: 30 * 60 * 1000,
    refetchOnWindowFocus: false,
  })
}

export function useRefreshGithubPRs() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => fournosApi.refreshGithubPRs(),
    onSuccess: (data) => {
      queryClient.setQueryData(['github-prs'], data)
    },
    onError: (error: Error) => {
      toast.error(`Failed to refresh PRs from GitHub: ${error.message}`)
    },
  })
}

// ─── GitHub sync status/refresh ────────────────────────────────────────
//
// Everything sourced from the Forge GitHub repo (projects, ui/submit.yaml
// schemas, pipeline definitions, open PRs) is refreshed on one shared
// shared server-side schedule (github_sync_service.py) rather than on every
// page load. This just surfaces that status + a manual "Refresh now" button.

export function useGithubSyncStatus() {
  return useQuery<GithubSyncStatus>({
    queryKey: ['github-sync-status'],
    queryFn: () => fournosApi.getGithubSyncStatus(),
    refetchInterval: 30000,
  })
}

export function useRefreshGithubSync() {
  const qc = useQueryClient()
  return useMutation<GithubSyncStatus, Error>({
    mutationFn: () => fournosApi.refreshGithubSync(),
    onSuccess: (data) => {
      qc.setQueryData(['github-sync-status'], data)
      // Every GitHub-sourced cache may have changed — let the relevant
      // views pick up fresh data on next read.
      qc.invalidateQueries({ queryKey: ['forge-projects'] })
      qc.invalidateQueries({ queryKey: ['project-ui-schema'] })
      qc.invalidateQueries({ queryKey: ['github-prs'] })
    },
    onError: (error: Error) => {
      toast.error(`GitHub sync failed: ${error.message}`)
    },
  })
}

// ─── Matrix (pipeline/CPT-style) submission ────────────────────────────
// Generic across every project — driven entirely by a `kind: matrix` mode
// in that project's ui/submit.yaml, no project-specific code.

export function useSubmitMatrix() {
  const qc = useQueryClient()
  return useMutation<SubmitMatrixResponse, Error, SubmitMatrixRequest>({
    mutationFn: (req) => fournosApi.submitMatrix(req),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['fournos-jobs'] })
      qc.invalidateQueries({ queryKey: ['fournos-cpt-runs'] })
    },
  })
}

export function useCptRuns(params: {
  project?: string
  version?: string
  accelerator?: string
  cluster?: string
  owner?: string
  show_stopped?: boolean
  page?: number
  per_page?: number
} = {}) {
  return useQuery<CptRunListResponse>({
    queryKey: ['fournos-cpt-runs', params, getViewerCacheKey()],
    queryFn: () => fournosApi.getCptRuns(params),
    refetchInterval: 30_000,
    retry: 1,
  })
}

export function useCptRunGroup(groupId: string) {
  return useQuery<CptRunGroup>({
    queryKey: ['fournos-cpt-run-group', groupId, getViewerCacheKey()],
    queryFn: () => fournosApi.getCptRunGroup(groupId),
    enabled: !!groupId,
    refetchInterval: 10_000,
    retry: 1,
  })
}

export function useStopCptRunGroup() {
  const qc = useQueryClient()
  return useMutation<StopCptRunGroupResponse, Error, string>({
    mutationFn: (groupId: string) => fournosApi.stopCptRunGroup(groupId),
    onSuccess: (result) => {
      qc.invalidateQueries({ queryKey: ['fournos-cpt-runs'] })
      qc.invalidateQueries({ queryKey: ['fournos-jobs'] })
      if (result.failed > 0) {
        toast.error(`Stop requested for ${result.requested} job(s); ${result.failed} could not be stopped`)
      } else {
        toast.success(`Stop requested for ${result.requested} active CPT job(s)`)
      }
    },
    onError: (error: Error) => toast.error(error.message || 'Failed to stop CPT jobs'),
  })
}

export function useUpdateCptRunVersion() {
  const qc = useQueryClient()
  return useMutation<UpdateCptRunVersionResponse, Error, { runId: string; versionLabel: string }>({
    mutationFn: ({ runId, versionLabel }: { runId: string; versionLabel: string }) =>
      fournosApi.updateCptRunVersion(runId, versionLabel),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['fournos-cpt-runs'] })
      toast.success('CPT version label updated')
    },
    onError: (error: Error) => toast.error(error.message || 'Failed to update CPT version label'),
  })
}
