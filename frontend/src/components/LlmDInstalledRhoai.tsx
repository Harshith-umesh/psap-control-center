import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { fournosApi } from '../services/api'

export default function LlmDInstalledRhoai({ cluster, signedIn }: { cluster: string; signedIn: boolean }) {
  const [settledCluster, setSettledCluster] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setSettledCluster(cluster), 350)
    return () => clearTimeout(timer)
  }, [cluster])

  const validCluster = cluster.length <= 63 && /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/.test(cluster)
  const enabled = signedIn && validCluster && settledCluster === cluster
  const query = useQuery({
    queryKey: ['llm-d-installed-rhoai', cluster],
    queryFn: ({ signal }) => fournosApi.getInstalledRhoai(cluster, signal),
    enabled,
    staleTime: 60_000,
    retry: false,
  })
  const result = enabled && !query.isError ? query.data : undefined

  let description = 'Checking installed operators…'
  if (!signedIn) description = 'Sign in to check the selected cluster.'
  else if (!validCluster) description = 'Enter a valid cluster name to check its version.'
  else if (query.isError) description = 'Could not check the installed version.'
  else if (result?.state === 'installed' && result.version) description = result.version
  else if (result?.state === 'not_detected') description = 'No RHOAI operator detected in redhat-ods-operator.'
  else if (result?.state === 'unavailable') description = result.message || 'Could not verify the installed version.'

  return (
    <div className="mt-2 flex items-start justify-between gap-3 rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs">
      <div>
        <p className="font-medium text-gray-800">Installed RHOAI operator</p>
        <div role="status" className="mt-0.5 text-gray-700">
          <p className={result?.state === 'installed' ? 'font-semibold' : undefined}>{description}</p>
          {result && (
            <p className="mt-0.5 text-gray-500">
              Checked <time dateTime={result.checked_at}>{new Date(result.checked_at).toLocaleString()}</time>
            </p>
          )}
        </div>
      </div>
      {enabled && (
        <button
          type="button"
          aria-label="Refresh installed RHOAI version"
          onClick={() => { void query.refetch() }}
          disabled={query.isFetching}
          className="shrink-0 font-medium text-indigo-700 hover:underline disabled:opacity-50"
        >
          Refresh
        </button>
      )}
    </div>
  )
}
