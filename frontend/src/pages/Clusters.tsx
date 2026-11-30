import { useState, useEffect, useRef, useCallback, Fragment } from 'react'
import { Dialog, Transition, Tab } from '@headlessui/react'
import {
  PlusIcon,
  ServerStackIcon,
  ArrowPathIcon,
  EyeIcon,
  CloudArrowUpIcon,
  KeyIcon,
  EyeSlashIcon,
  CheckCircleIcon,
  ExclamationTriangleIcon,
} from '@heroicons/react/24/outline'
import { useDropzone } from 'react-dropzone'
import { useQuery } from '@tanstack/react-query'
import {
  useClusterRefreshDisplayPreference,
  useCreateCluster,
  useDeleteCluster,
  useSaveClusterRefreshDisplayPreference,
} from '../hooks/useClusters'
import { clusterApi } from '../services/api'
import toast from 'react-hot-toast'
import clsx from 'clsx'
import ClusterCard from '../components/ClusterCard'
import ClusterListError from '../components/ClusterListError'
import ClusterRefreshIndicator from '../components/ClusterRefreshIndicator'
import { isAdmin, isAuthenticated } from '../stores/authStore'

type AuthMethod = 'kubeconfig' | 'credentials'

interface RefreshProgress {
  total: number
  completed: number
  currentCluster: string
  errors: string[]
}

export default function Clusters() {
  const [isAddOpen, setIsAddOpen] = useState(false)
  const [removeClusterId, setRemoveClusterId] = useState<string | null>(null)
  const cancelRemoveRef = useRef<HTMLButtonElement>(null)
  const [authMethod, setAuthMethod] = useState<AuthMethod>('kubeconfig')
  const [showPassword, setShowPassword] = useState(false)
  const [newCluster, setNewCluster] = useState({ 
    name: '', 
    description: '', 
    kubeconfig: '',
    apiServer: '',
    username: '',
    password: '',
  })
  const [kubeconfigFile, setKubeconfigFile] = useState<File | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshProgress, setRefreshProgress] = useState<RefreshProgress | null>(null)
  const prevLastRefresh = useRef<string | null>(null)

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['clusters', { activeOnly: true, includeLatestCost: true, includeGpuSummary: true }],
    queryFn: () => clusterApi.list(true, true, true),
  })
  const createCluster = useCreateCluster()
  const deleteCluster = useDeleteCluster()
  const authenticated = isAuthenticated()
  const {
    data: refreshDisplayPreference,
    isLoading: refreshDisplayPreferenceLoading,
  } = useClusterRefreshDisplayPreference(authenticated)
  const saveRefreshDisplayPreference = useSaveClusterRefreshDisplayPreference()
  const refreshDisplayMode = authenticated && refreshDisplayPreferenceLoading
    ? 'last_update'
    : refreshDisplayPreference?.mode ?? 'countdown'

  const { data: schedule } = useQuery({
    queryKey: ['cluster-refresh-schedule'],
    queryFn: clusterApi.getRefreshSchedule,
    refetchInterval: 10_000,
  })

  // Auto-refresh cluster data when the server completes a new refresh cycle
  useEffect(() => {
    if (!schedule?.last_refresh) return
    if (prevLastRefresh.current && prevLastRefresh.current !== schedule.last_refresh) {
      refetch()
    }
    prevLastRefresh.current = schedule.last_refresh
  }, [schedule?.last_refresh, refetch])

  const serverRefreshing = schedule?.in_progress ?? false

  const handleRefreshAll = useCallback(async () => {
    const clusterList = data?.clusters || []
    if (clusterList.length === 0 || refreshing) return

    if (serverRefreshing) {
      toast('Server refresh already in progress — please wait', { icon: '⏳' })
      return
    }

    setRefreshing(true)
    const errors: string[] = []
    let completed = 0
    setRefreshProgress({ total: clusterList.length, completed: 0, currentCluster: '', errors: [] })

    const refreshOne = async (cluster: typeof clusterList[0]) => {
      try {
        await clusterApi.refreshStatus(cluster.id)
      } catch {
        errors.push(cluster.name)
      }

      completed++
      setRefreshProgress(prev => prev ? { ...prev, completed, errors: [...errors] } : prev)
    }

    await Promise.all(clusterList.map(refreshOne))
    await refetch()

    setRefreshProgress({ total: clusterList.length, completed: clusterList.length, currentCluster: '', errors })

    if (errors.length === 0) {
      toast.success(`All ${clusterList.length} clusters refreshed`)
    } else {
      toast.error(`${errors.length} cluster(s) failed to refresh`)
    }

    setTimeout(() => {
      setRefreshing(false)
      setRefreshProgress(null)
    }, 2000)
  }, [data, refreshing, serverRefreshing, refetch])

  const clusters = data?.clusters || []
  const clusterCards = clusters.map(cluster => {
    const saved = data?.gpu_summaries?.[cluster.id]
    const gpuData = saved && {
      ...saved, stale: saved.stale || cluster.status !== 'healthy' || Date.now() > Date.parse(saved.fresh_until),
    }
    const activityRank = gpuData && !gpuData.stale ? (gpuData.allocated_gpus > 0 ? 0 : 1) : 2
    return { cluster, gpuData, activityRank }
  }).sort((a, b) => a.activityRank - b.activityRank)

  const clusterToRemove = clusters.find(cluster => cluster.id === removeClusterId)

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    accept: { 'application/x-yaml': ['.yaml', '.yml'], 'text/plain': ['.kubeconfig'] },
    multiple: false,
    onDrop: async (files) => {
      if (files[0]) {
        setKubeconfigFile(files[0])
        const content = await files[0].text()
        setNewCluster((prev) => ({ ...prev, kubeconfig: content }))
      }
    },
  })

  const resetForm = () => {
    setNewCluster({ 
      name: '', 
      description: '', 
      kubeconfig: '',
      apiServer: '',
      username: '',
      password: '',
    })
    setKubeconfigFile(null)
    setAuthMethod('kubeconfig')
    setShowPassword(false)
  }

  const handleCreate = async () => {
    if (!newCluster.name) {
      toast.error('Cluster name is required')
      return
    }

    if (authMethod === 'kubeconfig' && !newCluster.kubeconfig) {
      toast.error('Please upload a kubeconfig file')
      return
    }

    if (authMethod === 'credentials') {
      if (!newCluster.apiServer || !newCluster.username || !newCluster.password) {
        toast.error('API Server URL, username, and password are required')
        return
      }
    }

    try {
      if (authMethod === 'kubeconfig') {
        await createCluster.mutateAsync({
          name: newCluster.name,
          description: newCluster.description,
          kubeconfig_content: newCluster.kubeconfig,
        })
      } else {
        await createCluster.mutateAsync({
          name: newCluster.name,
          description: newCluster.description,
          api_server_url: newCluster.apiServer,
          username: newCluster.username,
          password: newCluster.password,
        })
      }

      setIsAddOpen(false)
      resetForm()
    } catch (error) {
      // Error is handled by the mutation
    }
  }

  const confirmRemove = () => {
    if (!clusterToRemove || !isAdmin() || deleteCluster.isPending) return
    deleteCluster.mutate(clusterToRemove.id)
    setRemoveClusterId(null)
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 font-display">Clusters</h1>
          <div className="mt-1 flex items-center gap-4 text-sm text-gray-500">
            <span>Manage your OCP clusters and their kubeconfigs</span>
            {schedule && (
              <ClusterRefreshIndicator
                schedule={schedule}
                mode={refreshDisplayMode}
                canSavePreference={authenticated && !refreshDisplayPreferenceLoading}
                saving={saveRefreshDisplayPreference.isPending}
                onModeChange={(mode) => {
                  if (mode !== refreshDisplayMode) {
                    saveRefreshDisplayPreference.mutate(mode)
                  }
                }}
              />
            )}
          </div>
        </div>
        <div className="flex gap-3">
          <button
            onClick={handleRefreshAll}
            disabled={refreshing || serverRefreshing}
            className="btn-secondary disabled:opacity-60 disabled:cursor-not-allowed"
          >
            <ArrowPathIcon className={clsx('h-4 w-4 mr-2', (refreshing || serverRefreshing) && 'animate-spin')} />
            {refreshing ? 'Refreshing...' : serverRefreshing ? 'Auto-refreshing...' : 'Refresh'}
          </button>
          {isAdmin() && (
            <button onClick={() => setIsAddOpen(true)} className="btn-primary">
              <PlusIcon className="h-4 w-4 mr-2" />
              Add Cluster
            </button>
          )}
        </div>
      </div>

      {serverRefreshing && !refreshProgress && schedule && schedule.total > 0 && (
        <div className="card p-4">
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2 text-sm font-medium text-gray-700">
              <ArrowPathIcon className="h-4 w-4 animate-spin text-primary-600" />
              <span>
                Auto-refreshing clusters... {schedule.completed} of {schedule.total} complete
              </span>
            </div>
            <span className="text-xs text-gray-500">
              {schedule.completed} / {schedule.total}
            </span>
          </div>
          <div className="w-full bg-gray-200 rounded-full h-2 overflow-hidden">
            <div
              className="h-2 rounded-full transition-all duration-500 bg-primary-500"
              style={{ width: `${schedule.total > 0 ? (schedule.completed / schedule.total) * 100 : 0}%` }}
            />
          </div>
        </div>
      )}

      {refreshProgress && (
        <div className="card p-4">
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2 text-sm font-medium text-gray-700">
              {refreshProgress.completed < refreshProgress.total ? (
                <>
                  <ArrowPathIcon className="h-4 w-4 animate-spin text-primary-600" />
                  <span>
                    Refreshing clusters... {refreshProgress.completed} of {refreshProgress.total} complete
                  </span>
                </>
              ) : refreshProgress.errors.length === 0 ? (
                <>
                  <CheckCircleIcon className="h-4 w-4 text-green-600" />
                  <span className="text-green-700">All clusters refreshed successfully</span>
                </>
              ) : (
                <>
                  <ExclamationTriangleIcon className="h-4 w-4 text-amber-600" />
                  <span className="text-amber-700">
                    Refreshed with {refreshProgress.errors.length} error(s): {refreshProgress.errors.join(', ')}
                  </span>
                </>
              )}
            </div>
            <span className="text-xs text-gray-500">
              {refreshProgress.completed} / {refreshProgress.total}
            </span>
          </div>
          <div className="w-full bg-gray-200 rounded-full h-2 overflow-hidden">
            <div
              className={clsx(
                'h-2 rounded-full transition-all duration-300',
                refreshProgress.completed < refreshProgress.total
                  ? 'bg-primary-500'
                  : refreshProgress.errors.length === 0
                  ? 'bg-green-500'
                  : 'bg-amber-500'
              )}
              style={{ width: `${(refreshProgress.completed / refreshProgress.total) * 100}%` }}
            />
          </div>
        </div>
      )}

      {isError && <ClusterListError retry={() => { void refetch() }} />}
      {isLoading ? (
        <div className="card p-12 text-center">
          <ArrowPathIcon className="h-8 w-8 animate-spin mx-auto text-gray-400" />
          <p className="mt-2 text-gray-500">Loading clusters...</p>
        </div>
      ) : clusters.length === 0 && !isError ? (
        <div className="card p-12 text-center">
          <ServerStackIcon className="h-16 w-16 mx-auto text-gray-300" />
          <h3 className="mt-4 text-lg font-medium text-gray-900">No clusters configured</h3>
          <p className="mt-2 text-gray-500">
            {isAdmin()
              ? 'Get started by adding your first cluster with its kubeconfig or credentials.'
              : 'No clusters have been configured yet. Contact an admin to add clusters.'}
          </p>
          {isAdmin() && (
            <button onClick={() => setIsAddOpen(true)} className="mt-6 btn-primary">
              <PlusIcon className="h-4 w-4 mr-2" />
              Add Cluster
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-2 xl:grid-cols-3">
          {clusterCards.map(({ cluster, gpuData }) => (
            <ClusterCard
              key={cluster.id}
              cluster={cluster}
              gpuData={gpuData}
              latestCost={data?.latest_costs ? data.latest_costs[cluster.id] ?? null : undefined}
              onRemove={isAdmin() ? () => setRemoveClusterId(cluster.id) : undefined}
              removing={deleteCluster.isPending}
            />
          ))}
        </div>
      )}

      {clusterToRemove && isAdmin() && (
        <Dialog open onClose={() => setRemoveClusterId(null)} initialFocus={cancelRemoveRef} className="fixed inset-0 z-[70] overflow-y-auto">
          <div className="fixed inset-0 bg-black/40" aria-hidden="true" />
          <div className="relative flex min-h-full items-center justify-center p-4">
            <Dialog.Panel className="w-full max-w-md rounded-xl bg-white p-6 shadow-xl">
              <Dialog.Title className="break-words text-lg font-semibold text-gray-900">
                Remove {clusterToRemove.name}?
              </Dialog.Title>
              <Dialog.Description className="mt-2 text-sm text-gray-600">
                Are you sure you want to remove this cluster from Control Center? This cancels active and scheduled reservations and cleans up namespaces used for reservation enforcement.
              </Dialog.Description>
              <div className="mt-6 flex justify-end gap-3">
                <button type="button" className="btn-secondary" ref={cancelRemoveRef} onClick={() => setRemoveClusterId(null)}>Cancel</button>
                <button type="button" className="btn-danger" onClick={confirmRemove}>Remove cluster</button>
              </div>
            </Dialog.Panel>
          </div>
        </Dialog>
      )}

      <Transition appear show={isAddOpen} as={Fragment}>
        <Dialog as="div" className="relative z-50" onClose={() => setIsAddOpen(false)}>
          <Transition.Child
            as={Fragment}
            enter="ease-out duration-300"
            enterFrom="opacity-0"
            enterTo="opacity-100"
            leave="ease-in duration-200"
            leaveFrom="opacity-100"
            leaveTo="opacity-0"
          >
            <div className="fixed inset-0 bg-black/30 backdrop-blur-sm" />
          </Transition.Child>

          <div className="fixed inset-0 overflow-y-auto">
            <div className="flex min-h-full items-center justify-center p-4">
              <Transition.Child
                as={Fragment}
                enter="ease-out duration-300"
                enterFrom="opacity-0 scale-95"
                enterTo="opacity-100 scale-100"
                leave="ease-in duration-200"
                leaveFrom="opacity-100 scale-100"
                leaveTo="opacity-0 scale-95"
              >
                <Dialog.Panel className="w-full max-w-lg transform overflow-hidden rounded-2xl bg-white p-6 shadow-xl transition-all">
                  <Dialog.Title as="h3" className="text-lg font-semibold text-gray-900">
                    Add New Cluster
                  </Dialog.Title>

                  <div className="mt-6 space-y-4">
                    <div>
                      <label className="block text-sm font-medium text-gray-700">
                        Cluster Name *
                      </label>
                      <input
                        type="text"
                        value={newCluster.name}
                        onChange={(e) => setNewCluster((prev) => ({ ...prev, name: e.target.value }))}
                        className="mt-1 block w-full rounded-lg border-gray-300 shadow-sm focus:border-primary-500 focus:ring-primary-500"
                        placeholder="e.g., production-gpu-cluster"
                      />
                    </div>

                    <div>
                      <label className="block text-sm font-medium text-gray-700">
                        Description
                      </label>
                      <textarea
                        value={newCluster.description}
                        onChange={(e) =>
                          setNewCluster((prev) => ({ ...prev, description: e.target.value }))
                        }
                        rows={2}
                        className="mt-1 block w-full rounded-lg border-gray-300 shadow-sm focus:border-primary-500 focus:ring-primary-500"
                        placeholder="Optional description for this cluster"
                      />
                    </div>

                    <Tab.Group onChange={(index) => setAuthMethod(index === 0 ? 'kubeconfig' : 'credentials')}>
                      <Tab.List className="flex space-x-1 rounded-xl bg-gray-100 p-1">
                        <Tab
                          className={({ selected }) =>
                            clsx(
                              'w-full rounded-lg py-2.5 text-sm font-medium leading-5 transition-colors',
                              'focus:outline-none',
                              selected
                                ? 'bg-white text-primary-700 shadow'
                                : 'text-gray-600 hover:bg-white/50 hover:text-gray-800'
                            )
                          }
                        >
                          <div className="flex items-center justify-center gap-2">
                            <CloudArrowUpIcon className="h-4 w-4" />
                            Kubeconfig File
                          </div>
                        </Tab>
                        <Tab
                          className={({ selected }) =>
                            clsx(
                              'w-full rounded-lg py-2.5 text-sm font-medium leading-5 transition-colors',
                              'focus:outline-none',
                              selected
                                ? 'bg-white text-primary-700 shadow'
                                : 'text-gray-600 hover:bg-white/50 hover:text-gray-800'
                            )
                          }
                        >
                          <div className="flex items-center justify-center gap-2">
                            <KeyIcon className="h-4 w-4" />
                            Kubeadmin Login
                          </div>
                        </Tab>
                      </Tab.List>
                      <Tab.Panels className="mt-4">
                        <Tab.Panel>
                          <div
                            {...getRootProps()}
                            className={`border-2 border-dashed rounded-xl p-8 text-center cursor-pointer transition-colors ${
                              isDragActive
                                ? 'border-primary-500 bg-primary-50'
                                : kubeconfigFile
                                ? 'border-green-500 bg-green-50'
                                : 'border-gray-300 hover:border-gray-400'
                            }`}
                          >
                            <input {...getInputProps()} />
                            <CloudArrowUpIcon
                              className={`h-10 w-10 mx-auto ${
                                kubeconfigFile ? 'text-green-500' : 'text-gray-400'
                              }`}
                            />
                            {kubeconfigFile ? (
                              <p className="mt-2 text-sm text-green-700 font-medium">
                                {kubeconfigFile.name}
                              </p>
                            ) : (
                              <>
                                <p className="mt-2 text-sm text-gray-600">
                                  Drop your kubeconfig file here, or click to browse
                                </p>
                                <p className="mt-1 text-xs text-gray-500">
                                  Supports .yaml, .yml, and .kubeconfig files
                                </p>
                              </>
                            )}
                          </div>
                        </Tab.Panel>
                        <Tab.Panel className="space-y-4">
                          <div>
                            <label className="block text-sm font-medium text-gray-700">
                              API Server URL *
                            </label>
                            <input
                              type="text"
                              value={newCluster.apiServer}
                              onChange={(e) =>
                                setNewCluster((prev) => ({ ...prev, apiServer: e.target.value }))
                              }
                              className="mt-1 block w-full rounded-lg border-gray-300 shadow-sm focus:border-primary-500 focus:ring-primary-500"
                              placeholder="https://api.cluster.example.com:6443"
                            />
                          </div>
                          <div>
                            <label className="block text-sm font-medium text-gray-700">
                              Username *
                            </label>
                            <input
                              type="text"
                              value={newCluster.username}
                              onChange={(e) =>
                                setNewCluster((prev) => ({ ...prev, username: e.target.value }))
                              }
                              className="mt-1 block w-full rounded-lg border-gray-300 shadow-sm focus:border-primary-500 focus:ring-primary-500"
                              placeholder="kubeadmin"
                            />
                          </div>
                          <div>
                            <label className="block text-sm font-medium text-gray-700">
                              Password *
                            </label>
                            <div className="relative mt-1">
                              <input
                                type={showPassword ? 'text' : 'password'}
                                value={newCluster.password}
                                onChange={(e) =>
                                  setNewCluster((prev) => ({ ...prev, password: e.target.value }))
                                }
                                className="block w-full rounded-lg border-gray-300 shadow-sm focus:border-primary-500 focus:ring-primary-500 pr-10"
                                placeholder="Enter kubeadmin password"
                              />
                              <button
                                type="button"
                                onClick={() => setShowPassword(!showPassword)}
                                className="absolute inset-y-0 right-0 flex items-center pr-3 text-gray-400 hover:text-gray-600"
                              >
                                {showPassword ? (
                                  <EyeSlashIcon className="h-5 w-5" />
                                ) : (
                                  <EyeIcon className="h-5 w-5" />
                                )}
                              </button>
                            </div>
                          </div>
                          <p className="text-xs text-gray-500">
                            Credentials are used to authenticate with the OpenShift OAuth server
                            and generate an access token. The password is not stored.
                          </p>
                        </Tab.Panel>
                      </Tab.Panels>
                    </Tab.Group>
                  </div>

                  <div className="mt-6 flex justify-end gap-3">
                    <button
                      onClick={() => {
                        setIsAddOpen(false)
                        resetForm()
                      }}
                      className="btn-secondary"
                    >
                      Cancel
                    </button>
                    <button
                      onClick={handleCreate}
                      disabled={createCluster.isPending}
                      className="btn-primary"
                    >
                      {createCluster.isPending ? 'Creating...' : 'Add Cluster'}
                    </button>
                  </div>
                </Dialog.Panel>
              </Transition.Child>
            </div>
          </div>
        </Dialog>
      </Transition>
    </div>
  )
}
