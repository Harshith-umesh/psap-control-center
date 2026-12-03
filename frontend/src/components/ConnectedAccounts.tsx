import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { CheckCircleIcon, CodeBracketIcon, HashtagIcon, ArrowTopRightOnSquareIcon } from '@heroicons/react/24/outline'
import { accountConnectionsApi, type AccountConnection, type AccountProvider } from '../services/api'
import { getDisplayName, getViewerCacheKey } from '../stores/authStore'

function ConnectionCard({ provider, connection, available, onChange }: {
  provider: AccountProvider; connection?: AccountConnection; available: boolean; onChange: () => void
}) {
  const name = provider === 'github' ? 'GitHub' : 'Slack'
  const Icon = provider === 'github' ? CodeBracketIcon : HashtagIcon
  const action = useMutation({
    mutationFn: async (kind: 'link' | 'disconnect') => {
      if (kind === 'disconnect') await accountConnectionsApi.disconnect(provider)
      else {
        const { url } = await accountConnectionsApi.connect(provider)
        window.location.assign(url)
      }
    },
    onSuccess: onChange,
  })
  return <section className="flex flex-col rounded-xl border border-gray-200 bg-white p-6 shadow-sm" aria-label={`${name} account`}>
    <div className="flex items-center justify-between gap-4">
      <div className="flex items-center gap-3">
        <div className={`flex h-11 w-11 items-center justify-center rounded-xl text-white ${provider === 'github' ? 'bg-gray-900' : 'bg-[#4A154B]'}`}><Icon className="h-6 w-6" /></div>
        <h3 className="text-lg font-semibold text-gray-900">{name}</h3>
      </div>
      {connection ? <span className="inline-flex items-center gap-1 rounded-full bg-green-50 px-2.5 py-1 text-xs font-medium text-green-800"><CheckCircleIcon className="h-4 w-4" />Linked</span> :
        <span className="rounded-full bg-gray-100 px-2.5 py-1 text-xs font-medium text-gray-500">Not linked</span>}
    </div>
    <div className="my-5 flex-1 text-sm">
      {connection ? <dl className="space-y-3">
        <div><dt className="text-gray-500">{provider === 'github' ? 'GitHub username' : 'Slack name'}</dt><dd className="mt-1 font-semibold text-gray-900">{provider === 'github' ? `@${connection.username}` : connection.name}</dd></div>
        {provider === 'slack' && <div className="flex flex-wrap gap-x-6 gap-y-2 text-xs text-gray-600"><span>Member: <code>{connection.username}</code></span><span>Workspace: <code>{connection.workspace_id}</code></span></div>}
        <p className="text-gray-500">Associated with your Control Center account.</p>
      </dl> : <p className="leading-6 text-gray-600">Link your {name} account to associate its identity with your Control Center user. You’ll authorize the connection through {name}.</p>}
    </div>
    <div className="flex flex-wrap items-center gap-3">
      <button onClick={() => action.mutate('link')} disabled={!available || action.isPending}
        className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50">
        {action.isPending ? 'Please wait…' : `${connection ? 'Reconnect' : 'Link'} ${name}`}<ArrowTopRightOnSquareIcon className="h-4 w-4" />
      </button>
      {connection && <button onClick={() => action.mutate('disconnect')} disabled={action.isPending}
        className="rounded-lg px-3 py-2.5 text-sm font-medium text-gray-600 hover:bg-gray-100 disabled:opacity-50">Disconnect {name}</button>}
    </div>
    {!available && <p className="mt-3 text-xs text-amber-800">An administrator needs to configure {name} OAuth to enable linking.</p>}
    {action.isError && <p role="alert" className="mt-3 text-sm text-red-700">Unable to update this connection. Please try again.</p>}
  </section>
}

export default function ConnectedAccounts() {
  const viewer = getViewerCacheKey()
  const queryClient = useQueryClient()
  const [params, setParams] = useSearchParams()
  const [outcome] = useState(params.get('connection'))
  useEffect(() => {
    if (params.has('connection')) {
      const next = new URLSearchParams(params)
      next.delete('connection')
      setParams(next, { replace: true })
    }
  }, [params, setParams])
  const query = useQuery({ queryKey: ['account-connections', viewer], queryFn: accountConnectionsApi.list })
  const displayName = query.data?.user_display_name || getDisplayName()
  return <section className="space-y-5" aria-labelledby="connected-accounts-heading">
    <div className="flex items-center gap-3 rounded-xl border border-gray-200 bg-white px-5 py-4">
      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-primary-50 font-semibold text-primary-700">{(displayName || 'U').slice(0, 1).toUpperCase()}</div>
      <div><p className="font-semibold text-gray-900">{displayName}</p><p className="text-xs text-gray-500">Your Control Center account</p></div>
    </div>
    <div><h2 id="connected-accounts-heading" className="text-lg font-semibold text-gray-900">Connected accounts</h2>
      <p className="mt-1 text-sm text-gray-600">Link GitHub, Slack, or both to your Control Center account. Matching jobs will display your Google SSO full name. Unmatched jobs keep the name supplied by Forge.</p></div>
    {outcome && <p role="status" className={`rounded-lg px-4 py-3 text-sm ${outcome === 'connected' ? 'bg-green-50 text-green-800' : 'bg-amber-50 text-amber-900'}`}>
      {outcome === 'connected' ? 'Account linked successfully.' : outcome === 'cancelled' ? 'Linking was cancelled. Your existing connections are unchanged.' : outcome === 'conflict' ? 'This provider account is already linked to another Control Center user.' : 'Linking failed or expired. Please try again.'}
    </p>}
    {query.isPending ? <p role="status">Loading connected accounts…</p> : query.isError ? <p role="alert">Unable to load your accounts. <button className="underline" onClick={() => query.refetch()}>Try again</button></p> :
      <div className="grid gap-5 md:grid-cols-2">{(['github', 'slack'] as const).map(provider => <ConnectionCard
        key={`${viewer}:${provider}`} provider={provider} connection={query.data.connections.find(item => item.provider === provider)}
        available={query.data.available[provider]} onChange={() => { queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === 'account-connections' || String(query.queryKey[0]).startsWith('fournos-') }) }} />)}</div>}
    <p className="text-xs leading-5 text-gray-500">Connections identify your account. They do not grant additional Control Center permissions, and provider access tokens are not stored.</p>
  </section>
}
