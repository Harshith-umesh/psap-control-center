import {
  Children,
  Fragment,
  useRef,
  useState,
  useEffect,
  useId,
  useCallback,
  type CSSProperties,
  type ReactNode,
  type MouseEventHandler,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom'
import { Dialog, Transition } from '@headlessui/react'
import {
  Bars3Icon,
  HomeIcon,
  ServerStackIcon,
  CalendarDaysIcon,
  ClipboardDocumentListIcon,
  BeakerIcon,
  ChartBarIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ArrowTopRightOnSquareIcon,
  CurrencyDollarIcon,
  Cog6ToothIcon,
  WrenchScrewdriverIcon,
  LockClosedIcon,
  LockOpenIcon,
  FireIcon,
} from '@heroicons/react/24/outline'
import clsx from 'clsx'
import { REPORTS_PATH } from '../utils/rhaiisReportLinks'
import toast from 'react-hot-toast'
import { version as releaseVersion } from '../../package.json'
import LoginModal from './LoginModal'
import { useSidebarPreferences } from '../hooks/useSidebarPreferences'
import { useAuthConfig } from '../hooks/useAuthConfig'
import HearthConnectModal from './HearthConnectModal'
import { isAuthenticated, isAdmin, getDisplayName, clearSession } from '../stores/authStore'
import { authApi } from '../services/api'
import { useHearthStatus, useDisconnectHearth } from '../hooks/useHearth'
import { useReservations } from '../hooks/useReservations'

const testingSubnav = [
  { id: 'jobs', name: 'Jobs', href: '/testing?tab=live' },
  { id: 'submit', name: 'Submit', href: '/testing?tab=submit' },
  { id: 'cpt', name: 'CPT Jobs', href: '/testing?tab=cpt' },
  { id: 'schedules', name: 'Schedules & Locks', href: '/testing?tab=schedules' },
] as const

const inferenceDashboards = [
  { name: 'Inference Dashboard', href: import.meta.env.VITE_PERFORMANCE_DASHBOARD_PRODUCTION_URL as string | undefined },
  { name: 'Inference Dashboard (Staging)', href: import.meta.env.VITE_PERFORMANCE_DASHBOARD_STAGING_URL as string | undefined },
].filter((item): item is { name: string; href: string } => Boolean(item.href?.trim()))

const psapToolsSubnav = [
  { name: 'PSAP Report Hub', href: import.meta.env.VITE_PSAP_REPORT_HUB_URL as string | undefined },
  { name: 'ConfigIQ', href: import.meta.env.VITE_CONFIGIQ_URL as string | undefined },
  { name: 'Servit Studio', href: import.meta.env.VITE_SERVIT_STUDIO_URL as string | undefined },
].filter((item): item is { name: string; href: string } => Boolean(item.href?.trim()))

const SIDEBAR_WIDTH_STORAGE_KEY = 'psap-control-center-sidebar-width'
const DEFAULT_SIDEBAR_WIDTH = 288
const MIN_SIDEBAR_WIDTH = 240
const MAX_SIDEBAR_WIDTH = 480

function clampSidebarWidth(width: number) {
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, width))
}

function SidebarTitle() {
  return (
    <h1 className="font-display text-xl font-bold text-white lg:text-lg">
      PSAP Control{' '}
      <span className="whitespace-nowrap">
        Center <span className="font-sans text-xs font-medium text-gray-300">v{releaseVersion}</span>
      </span>
    </h1>
  )
}

function SidebarPageLink({ name, href, icon: Icon, onNavigate, expanded, controls, children }: {
  name: string
  href: string
  icon: typeof HomeIcon
  onNavigate?: MouseEventHandler<HTMLAnchorElement>
  expanded?: boolean
  controls?: string
  children?: ReactNode
}) {
  return (
    <NavLink to={href} onClick={onNavigate} aria-expanded={expanded} aria-controls={controls} className={({ isActive }) => clsx(
      'group flex min-w-0 flex-1 items-center gap-x-3 border-l-[3px] px-6 py-3 text-sm font-medium transition-colors',
      isActive
        ? 'border-l-[#73BCF7] bg-white/10 text-white lg:[&>svg]:text-[#73BCF7]'
        : 'border-l-transparent text-gray-300 hover:bg-white/5 hover:text-white',
    )}>
      <Icon className="h-5 w-5 shrink-0 lg:text-gray-500 lg:group-hover:text-gray-300" />
      {name}
      {children}
    </NavLink>
  )
}

function subnavClass(active: boolean) {
  return clsx(
    'group ml-9 mr-3 flex items-center gap-2 rounded-md px-3 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#73BCF7]',
    active ? 'bg-white/10 text-white' : 'text-gray-400 hover:bg-white/5 hover:text-white',
  )
}

function ExternalSidebarLink({ name, href, onNavigate }: { name: string; href: string; onNavigate?: () => void }) {
  return (
    <li>
      <a href={href} target="_blank" rel="noopener noreferrer" onClick={onNavigate}
        aria-label={`${name} (opens in a new tab)`} className={subnavClass(false)}>
        {name}
        <ArrowTopRightOnSquareIcon className="ml-auto h-4 w-4 shrink-0 text-gray-500 group-hover:text-gray-300" />
      </a>
    </li>
  )
}

function SidebarSection({ name, icon: Icon, expanded, disabled, onToggle, page, children }: {
  name: string
  icon: typeof HomeIcon
  expanded: boolean
  disabled: boolean
  onToggle: () => void
  page?: { href: string; badge: string; onNavigate?: () => void }
  children: ReactNode
}) {
  const panelId = useId()
  const Chevron = expanded ? ChevronUpIcon : ChevronDownIcon
  const hasLinks = Children.count(children) > 0
  const pageLink = page && (
    <SidebarPageLink name={name} href={page.href} icon={Icon}
      expanded={hasLinks ? expanded : undefined} controls={hasLinks ? panelId : undefined}
      onNavigate={event => {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
        if (hasLinks) onToggle()
        page.onNavigate?.()
      }}>
      <span className="ml-auto rounded-full bg-white/10 px-2 py-0.5 text-xs text-gray-500">{page.badge}</span>
    </SidebarPageLink>
  )
  if (!hasLinks) return <li>{pageLink}</li>

  return (
    <li>
      <div className="flex">
        {pageLink}
        <button
          type="button"
          aria-label={`${expanded ? 'Collapse' : 'Expand'} ${name}`}
          aria-expanded={expanded}
          disabled={disabled}
          aria-controls={panelId}
          onClick={onToggle}
          className={clsx(
            'flex items-center gap-3 py-3 pr-4 text-left text-sm font-medium text-gray-300 hover:bg-white/5 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#73BCF7]',
            pageLink ? 'shrink-0 pl-3' : 'w-full border-l-[3px] border-transparent pl-6',
          )}
        >
          {!pageLink && <><Icon className="h-5 w-5 shrink-0 text-gray-500" />{name}</>}
          <Chevron aria-hidden="true" className="ml-auto h-4 w-4 shrink-0" />
        </button>
      </div>
      <ul id={panelId} hidden={!expanded} className="space-y-0.5 pb-2">
        {children}
      </ul>
    </li>
  )
}

function HearthIndicator({
  onConnectClick,
}: {
  onConnectClick: () => void
}) {
  const { data: hearthStatus } = useHearthStatus()
  const disconnectHearth = useDisconnectHearth()

  const available = hearthStatus?.available ?? false
  const configured = hearthStatus?.configured ?? false

  if (!configured) {
    return (
      <button
        onClick={onConnectClick}
        className="w-full rounded-lg border border-dashed border-gray-600 p-3 hover:border-orange-400 hover:bg-white/5 transition-colors group"
      >
        <div className="flex items-center gap-2.5">
          <div className="h-8 w-8 rounded-lg bg-white/10 group-hover:bg-orange-500/20 flex items-center justify-center transition-colors">
            <FireIcon className="h-4 w-4 text-gray-400 group-hover:text-orange-400 transition-colors" />
          </div>
          <div className="text-left">
            <p className="text-xs font-semibold text-gray-300 group-hover:text-orange-300">Connect Hearth</p>
            <p className="text-[10px] text-gray-500">GPU cluster operator</p>
          </div>
        </div>
      </button>
    )
  }

  return (
    <div className={clsx(
      'rounded-lg p-3 border',
      available
        ? 'bg-white/5 border-green-500/30'
        : 'bg-white/5 border-orange-500/30'
    )}>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <div className={clsx(
            'h-8 w-8 rounded-lg flex items-center justify-center',
            available ? 'bg-green-500/20' : 'bg-orange-500/20'
          )}>
            <FireIcon className={clsx(
              'h-4 w-4',
              available ? 'text-green-400' : 'text-orange-400'
            )} />
          </div>
          <div>
            <div className="flex items-center gap-1.5">
              <p className="text-xs font-semibold text-gray-200">Hearth</p>
              <span className="relative flex h-2 w-2">
                {available && (
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75" />
                )}
                <span className={clsx(
                  'relative inline-flex rounded-full h-2 w-2',
                  available ? 'bg-green-400' : 'bg-orange-400'
                )} />
              </span>
            </div>
            <p className="text-[10px] text-gray-400">
              {available
                ? `${hearthStatus?.cluster_count || 0} clusters · ${hearthStatus?.total_gpus || 0} GPUs`
                : 'Connection error'}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={onConnectClick}
            className="text-[10px] text-gray-400 hover:text-orange-300 transition-colors px-1.5 py-0.5 rounded hover:bg-white/10"
            title="Change Hearth / admin cluster connection"
          >
            Change
          </button>
          <button
            onClick={() => disconnectHearth.mutate()}
            disabled={disconnectHearth.isPending}
            className="text-[10px] text-gray-500 hover:text-orange-400 transition-colors px-1.5 py-0.5 rounded hover:bg-white/10"
            title="Disconnect Hearth"
          >
            {disconnectHearth.isPending ? '...' : 'Disconnect'}
          </button>
        </div>
      </div>
    </div>
  )
}

const envBanner = import.meta.env.VITE_ENV_BANNER as string | undefined

export default function Layout() {
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const sidebar = useSidebarPreferences()
  const desktopOpen = sidebar.isExpanded('desktop')
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    if (typeof window === 'undefined') return DEFAULT_SIDEBAR_WIDTH

    try {
      const savedWidth = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)
      if (savedWidth === null) return DEFAULT_SIDEBAR_WIDTH

      const parsedWidth = Number(savedWidth)
      return Number.isFinite(parsedWidth) ? clampSidebarWidth(parsedWidth) : DEFAULT_SIDEBAR_WIDTH
    } catch {
      return DEFAULT_SIDEBAR_WIDTH
    }
  })
  const [isSidebarResizing, setIsSidebarResizing] = useState(false)
  const [loginOpen, setLoginOpen] = useState(false)
  const [hearthConnectOpen, setHearthConnectOpen] = useState(false)
  const [authed, setAuthed] = useState(isAuthenticated())
  const location = useLocation()
  const authConfigQuery = useAuthConfig()
  const currentTestingTab = new URLSearchParams(location.search).get('tab') || 'live'
  const isTestingPage = location.pathname === '/testing'
  const isTestingJobDetail = location.pathname.startsWith('/testing/jobs/')
  const isTestingSubnavActive = (id: (typeof testingSubnav)[number]['id']) => {
    if (id === 'jobs') {
      return isTestingJobDetail || (isTestingPage && ['live', 'history', 'queued'].includes(currentTestingTab))
    }
    if (id === 'schedules' && location.pathname.startsWith('/testing/schedules/')) return true
    return isTestingPage && currentTestingTab === id
  }

  const { data: hearthStatus, refetch: checkHearth } = useHearthStatus()
  const previousPath = useRef(location.pathname)
  useEffect(() => {
    if (previousPath.current !== location.pathname) {
      previousPath.current = location.pathname
      void checkHearth({ cancelRefetch: false })
    }
  }, [location.pathname, checkHearth])
  const admin = isAdmin()
  const { data: pendingReservations } = useReservations({ status: 'pending' }, { enabled: admin })
  const pendingCount = admin ? pendingReservations?.total ?? 0 : 0
  const syncAuth = useCallback(() => setAuthed(isAuthenticated()), [])

  useEffect(() => {
    window.addEventListener('auth-change', syncAuth)
    return () => window.removeEventListener('auth-change', syncAuth)
  }, [syncAuth])

  useEffect(() => {
    try {
      window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(sidebarWidth))
    } catch {
      // Keep the sidebar usable when browser storage is unavailable.
    }
  }, [sidebarWidth])

  useEffect(() => {
    if (!isSidebarResizing) return

    const previousCursor = document.body.style.cursor
    const previousUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const handlePointerMove = (event: PointerEvent) => {
      setSidebarWidth(clampSidebarWidth(event.clientX))
    }
    const stopResizing = () => setIsSidebarResizing(false)

    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', stopResizing)
    window.addEventListener('pointercancel', stopResizing)

    return () => {
      document.body.style.cursor = previousCursor
      document.body.style.userSelect = previousUserSelect
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', stopResizing)
      window.removeEventListener('pointercancel', stopResizing)
    }
  }, [isSidebarResizing])

  const startSidebarResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    setIsSidebarResizing(true)
  }

  const resizeSidebarWithKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const direction = event.key === 'ArrowRight' ? 1 : -1
      setSidebarWidth((width) => clampSidebarWidth(width + direction * 16))
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      setSidebarWidth(event.key === 'Home' ? MIN_SIDEBAR_WIDTH : MAX_SIDEBAR_WIDTH)
    }
  }

  const handleLogout = async () => {
    try {
      await authApi.logout()
      clearSession()
    } catch {
      toast.error('Sign-out failed. Please try again.')
    }
  }

  function renderNavigation(onNavigate?: () => void) {
    return (
      <ul className="flex flex-1 flex-col gap-y-0.5">
        <li><SidebarPageLink name="Overview" href="/dashboard" icon={HomeIcon} onNavigate={onNavigate} /></li>
        <li><SidebarPageLink name="Clusters" href="/clusters" icon={ServerStackIcon} onNavigate={onNavigate} /></li>
        <SidebarSection name="Testing" icon={BeakerIcon} expanded={sidebar.isExpanded('testing')}
          disabled={sidebar.busy} onToggle={() => sidebar.toggle('testing')}>
          {testingSubnav.filter(sub => sub.id !== 'submit' || authed).map(sub => {
            const active = isTestingSubnavActive(sub.id)
            return (
              <li key={sub.id}>
                <Link to={sub.href} onClick={onNavigate}
                  aria-current={active ? 'page' : undefined} className={subnavClass(active)}>
                  {sub.name}
                </Link>
              </li>
            )
          })}
        </SidebarSection>
        {/* The dashboards keep the expansion preference from their previous sidebar section. */}
        <SidebarSection name="Results" icon={ChartBarIcon} expanded={sidebar.isExpanded('performance')}
          disabled={sidebar.busy} onToggle={() => sidebar.toggle('performance')}
          page={{ href: '/results', badge: 'Soon', onNavigate }}>
          <li>
            <NavLink to={REPORTS_PATH} onClick={onNavigate} className={({ isActive }) => subnavClass(isActive)}>
              RHAIIS analysis reports
            </NavLink>
          </li>
          {inferenceDashboards.map(link => <ExternalSidebarLink key={link.name} {...link} onNavigate={onNavigate} />)}
        </SidebarSection>
        <SidebarSection name="Tools" icon={WrenchScrewdriverIcon} expanded={sidebar.isExpanded('tools')}
          disabled={sidebar.busy} onToggle={() => sidebar.toggle('tools')}>
          <li>
            <NavLink to="/reservations" onClick={onNavigate} className={({ isActive }) => subnavClass(isActive)}>
              <ClipboardDocumentListIcon className="h-4 w-4 shrink-0" />
              Reservations
              {pendingCount > 0 && (
                <span className="ml-auto rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                  {pendingCount} pending
                </span>
              )}
            </NavLink>
          </li>
          <li>
            <NavLink to="/calendar" onClick={onNavigate} className={({ isActive }) => subnavClass(isActive)}>
              <CalendarDaysIcon className="h-4 w-4 shrink-0" />
              Calendar
            </NavLink>
          </li>
          {psapToolsSubnav.map(link => <ExternalSidebarLink key={link.name} {...link} onNavigate={onNavigate} />)}
        </SidebarSection>
        {admin && (
          <>
            <li><SidebarPageLink name="Cost Explorer" href="/cost-explorer" icon={CurrencyDollarIcon} onNavigate={onNavigate} /></li>
          </>
        )}
        {authed && <li><SidebarPageLink name="Settings" href="/settings" icon={Cog6ToothIcon} onNavigate={onNavigate} /></li>}
      </ul>
    )
  }

  return (
    <div
      className="min-h-screen bg-[#f0f0f0]"
      style={{ '--sidebar-width': `${desktopOpen ? sidebarWidth : 0}px` } as CSSProperties}
    >
      {envBanner && (
        <div className="fixed top-0 inset-x-0 z-[60] bg-amber-500 text-black text-center text-xs font-bold tracking-widest uppercase py-1 select-none">
          {envBanner}
        </div>
      )}
      <Transition.Root show={sidebarOpen} as={Fragment}>
        <Dialog as="div" className="relative z-50 lg:hidden" onClose={setSidebarOpen}>
          <Transition.Child
            as={Fragment}
            enter="transition-opacity ease-linear duration-300"
            enterFrom="opacity-0"
            enterTo="opacity-100"
            leave="transition-opacity ease-linear duration-300"
            leaveFrom="opacity-100"
            leaveTo="opacity-0"
          >
            <div className="fixed inset-0 bg-gray-900/80" />
          </Transition.Child>

          <div className="fixed inset-0 flex">
            <Transition.Child
              as={Fragment}
              enter="transition ease-in-out duration-300 transform"
              enterFrom="-translate-x-full"
              enterTo="translate-x-0"
              leave="transition ease-in-out duration-300 transform"
              leaveFrom="translate-x-0"
              leaveTo="-translate-x-full"
            >
              <Dialog.Panel className="relative mr-16 flex w-full max-w-xs flex-1">
                <div className="flex grow flex-col gap-y-5 overflow-y-auto bg-[#212427] px-0 pb-4">
                  <div className="flex min-h-16 shrink-0 items-center gap-2 px-6">
                    <div className="h-8 w-8 shrink-0 rounded-lg bg-primary-600 flex items-center justify-center">
                      <span className="text-white font-bold text-sm">P</span>
                    </div>
                    <SidebarTitle />
                  </div>
                  <nav className="flex flex-1 flex-col">
                    {renderNavigation(() => setSidebarOpen(false))}
                  </nav>
                </div>
              </Dialog.Panel>
            </Transition.Child>
          </div>
        </Dialog>
      </Transition.Root>

      <div
        id="desktop-sidebar"
        className={clsx('hidden lg:fixed lg:inset-y-0 lg:z-50 lg:flex-col', desktopOpen && 'lg:flex', envBanner && 'lg:top-7')}
        style={{ width: sidebarWidth }}
      >
        <div className="flex grow flex-col gap-y-5 overflow-y-auto bg-[#212427] px-0 pb-4">
          <div className="flex min-h-16 shrink-0 items-center gap-3 px-6">
            <div className="h-10 w-10 shrink-0 rounded-xl bg-primary-600 flex items-center justify-center">
              <span className="text-white font-bold text-lg">P</span>
            </div>
            <SidebarTitle />
          </div>
          <nav className="flex flex-1 flex-col">
            {renderNavigation()}

            <div className="mt-auto pt-4 border-t border-white/10 space-y-3 px-6">
              <HearthIndicator onConnectClick={() => setHearthConnectOpen(true)} />
              <a
                href="https://github.com/openshift-psap"
                target="_blank"
                rel="noopener noreferrer"
                className="block rounded-lg bg-white/5 p-4 transition-colors hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#73BCF7]"
              >
                <p className="text-xs font-medium text-gray-500 uppercase tracking-wide">Organization</p>
                <p className="mt-1 text-sm font-semibold text-white">OpenShift PSAP</p>
                <p className="text-xs text-gray-400">Performance & Scale for AI Platforms</p>
              </a>
            </div>
          </nav>
        </div>
        <div
          role="separator"
          aria-label="Resize sidebar"
          aria-orientation="vertical"
          aria-valuemin={MIN_SIDEBAR_WIDTH}
          aria-valuemax={MAX_SIDEBAR_WIDTH}
          aria-valuenow={sidebarWidth}
          aria-valuetext={`${sidebarWidth} pixels`}
          tabIndex={0}
          onPointerDown={startSidebarResize}
          onKeyDown={resizeSidebarWithKeyboard}
          onDoubleClick={() => setSidebarWidth(DEFAULT_SIDEBAR_WIDTH)}
          title="Drag to resize sidebar; double-click to reset"
          className="group absolute right-0 top-0 z-[60] hidden h-full w-2 translate-x-1/2 cursor-col-resize touch-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#73BCF7] lg:block"
        >
          <span className="absolute inset-y-0 left-1/2 w-px bg-transparent transition-colors group-hover:bg-[#73BCF7] group-focus-visible:bg-[#73BCF7]" />
        </div>
      </div>

      <div className="lg:pl-[var(--sidebar-width)]">
        <div className={clsx('sticky z-40 flex h-16 shrink-0 items-center gap-x-4 border-b border-white/10 bg-[#151515] px-4 sm:gap-x-6 sm:px-6 lg:px-8', envBanner ? 'top-7' : 'top-0')}>
          <button
            type="button"
            className="-m-2.5 p-2.5 text-gray-300 lg:hidden"
            onClick={() => setSidebarOpen(true)}
          >
            <span className="sr-only">Open sidebar</span>
            <Bars3Icon className="h-6 w-6" />
          </button>

          <button
            type="button"
            className="-m-2.5 hidden rounded p-2.5 text-gray-300 hover:text-white lg:block"
            aria-label={desktopOpen ? 'Collapse sidebar' : 'Expand sidebar'}
            aria-expanded={desktopOpen}
            aria-controls="desktop-sidebar"
            disabled={sidebar.busy}
            onClick={() => sidebar.toggle('desktop')}
          >
            <Bars3Icon className="h-6 w-6" />
          </button>

          <div className="flex flex-1 gap-x-4 self-stretch lg:gap-x-6">
            <div className="flex flex-1" />
            <div className="flex items-center gap-x-4 lg:gap-x-6">
              <button
                onClick={() => setHearthConnectOpen(true)}
                className={clsx(
                  'hidden sm:flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-colors',
                  hearthStatus?.available
                    ? 'bg-green-500/10 text-green-400 border border-green-500/30 hover:border-green-400/60 hover:bg-green-500/20 cursor-pointer'
                    : hearthStatus?.configured
                    ? 'bg-orange-500/10 text-orange-400 border border-orange-500/30 hover:border-orange-400/60 hover:bg-orange-500/20 cursor-pointer'
                    : 'bg-white/5 text-gray-400 border border-white/10 hover:border-orange-500/30 hover:text-orange-400 cursor-pointer'
                )}
                title={
                  hearthStatus?.available
                    ? `Hearth: ${hearthStatus.cluster_count} clusters, ${hearthStatus.total_gpus} GPUs — click to change connection`
                    : hearthStatus?.configured
                    ? `Hearth: ${hearthStatus?.error || 'Connection error'} — click to change connection`
                    : 'Click to connect Hearth'
                }
              >
                <FireIcon className="h-3.5 w-3.5" />
                <span className="relative flex h-1.5 w-1.5">
                  <span className={clsx(
                    'relative inline-flex rounded-full h-1.5 w-1.5',
                    hearthStatus?.available ? 'bg-green-400' : hearthStatus?.configured ? 'bg-orange-400' : 'bg-gray-500'
                  )} />
                </span>
              </button>
              <div className="hidden lg:block lg:h-6 lg:w-px lg:bg-white/10" />
              {authed ? (
                <div className="flex items-center gap-3">
                  <Link to="/settings" aria-label="Your settings" className="flex items-center gap-1.5 text-sm text-gray-300 hover:text-white">
                    <LockClosedIcon className="h-4 w-4 text-green-400" />
                    <span className="hidden sm:inline font-medium">{getDisplayName()}</span>
                  </Link>
                  <button
                    onClick={handleLogout}
                    className="rounded-lg border border-white/20 px-3 py-1.5 text-xs font-medium text-gray-300 hover:bg-white/10 transition-colors"
                  >
                    Sign Out
                  </button>
                </div>
              ) : (
                <button
                  onClick={() => setLoginOpen(true)}
                  className="flex items-center gap-1.5 rounded-lg bg-primary-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-primary-500 shadow-sm transition-colors"
                >
                  <LockOpenIcon className="h-4 w-4" />
                  Sign In
                </button>
              )}
            </div>
          </div>
        </div>

        <main className="py-6 px-4 sm:px-6 lg:px-8 bg-[#f0f0f0] min-h-[calc(100vh-4rem)]">
          <Outlet />
        </main>
      </div>

      <LoginModal
        open={loginOpen}
        onClose={() => setLoginOpen(false)}
        authConfig={authConfigQuery.data}
        configLoading={authConfigQuery.isPending || authConfigQuery.isFetching}
        configError={authConfigQuery.isError}
        onRetryConfig={() => { void authConfigQuery.refetch() }}
      />
      <HearthConnectModal
        open={hearthConnectOpen}
        configured={hearthStatus?.configured ?? false}
        onClose={() => setHearthConnectOpen(false)}
      />
    </div>
  )
}
