import { tasksNeedingAttention } from '@amagi/core/view'
import { Link, Outlet, useNavigate, useRouterState } from '@tanstack/react-router'
import { FolderGit2, Moon, Sun } from 'lucide-react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import logo from './assets/logo.png'
import { NAV_ITEMS } from './components/nav-items.ts'
import { RepositoryWarnings } from './components/repository-warnings.tsx'
import { Button } from './components/ui/button.tsx'
import {
  Sidebar as ShadcnSidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useSidebar,
} from './components/ui/sidebar.tsx'
import { WorkspaceStatus } from './components/workspace-status.tsx'
import {
  type RepoInfo,
  RunnerProvider,
  repoBlockers,
  useDashboard,
  useRepoSnapshots,
} from './store.tsx'
import { setThemePref, useTheme } from './theme.ts'
import { Icon } from './ui.tsx'

function readyOk(repo: RepoInfo): boolean {
  return repoBlockers(repo).length === 0
}

function useAttentionCount(): number {
  const { scopedRepos } = useDashboard()
  const snapshots = useRepoSnapshots()
  return scopedRepos.reduce((count, repo) => {
    const state = snapshots.get(repo.key)?.state
    const blocked = readyOk(repo) ? 0 : 1
    if (state === undefined) return count + blocked
    const questions = Object.values(state.questions).filter((q) => q.resolvedAt === null).length
    return count + blocked + questions + tasksNeedingAttention(state).length
  }, 0)
}

const HIDE_WARNING_BANNER_KEY = 'amagi:hide-warning-banner'

function AddRepoForm() {
  return (
    <Link
      to="/settings"
      search={{ tab: 'repositories', add: true }}
      className="block rounded border border-line-strong bg-surface px-3 py-2 text-center text-sm font-medium text-fg hover:bg-raised"
    >
      Add repository
    </Link>
  )
}

/** Search palette over tasks and pages; Escape, a backdrop click, or blur closes it. */
function CommandPalette() {
  const { scopedRepos } = useDashboard()
  const snapshots = useRepoSnapshots()
  const navigate = useNavigate()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  const open = useCallback(() => {
    setQuery('')
    setIndex(0)
    dialogRef.current?.showModal()
    inputRef.current?.focus()
  }, [])
  const close = () => dialogRef.current?.close()

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      const dialog = dialogRef.current
      if (
        dialog?.open &&
        (event.key === 'Escape' || event.key === 'Esc' || event.code === 'Escape')
      ) {
        event.preventDefault()
        event.stopPropagation()
        dialog.close()
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        open()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open])

  const q = query.trim().toLowerCase()
  const taskMatches =
    q === ''
      ? []
      : scopedRepos
          .flatMap((repo) =>
            Object.values(snapshots.get(repo.key)?.state.tasks ?? {})
              .filter(
                (task) => task.title.toLowerCase().includes(q) || task.id.toLowerCase().includes(q),
              )
              .map((task) => ({ task, repo })),
          )
          .sort((a, b) => b.task.updatedAt - a.task.updatedAt)
          .slice(0, 8)
  const paletteExcluded = new Set(['/git', '/seats', '/diagnostics', '/manual'])
  const pages = NAV_ITEMS.filter(
    (p) => !paletteExcluded.has(p.to) && (q === '' || p.label.toLowerCase().includes(q)),
  )
  const results: { key: string; to: string; label: string; hint: string; task: boolean }[] = [
    ...pages.map((p) => ({
      key: `page:${p.to}`,
      to: p.to,
      label: p.label,
      hint: 'page',
      task: false,
    })),
    ...taskMatches.map(({ task, repo }) => ({
      key: `task:${repo.key}/${task.id}`,
      to: `/tasks/${encodeURIComponent(task.id)}?repo=${encodeURIComponent(repo.key)}`,
      label: task.title,
      hint: `${repo.name} · ${task.id} · ${task.state}`,
      task: true,
    })),
  ]

  const go = (entry: (typeof results)[number]) => {
    close()
    navigate({ href: entry.to })
  }
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (results.length === 0) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setIndex((i) => (i + 1) % results.length)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setIndex((i) => (i - 1 + results.length) % results.length)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const selected = results[index]
      if (selected !== undefined) go(selected)
    }
  }

  return (
    <>
      <button
        type="button"
        aria-label="Search"
        title="Search"
        onClick={open}
        className="flex h-9 w-full items-center gap-2 rounded-md border border-line-strong bg-surface px-2 text-sm text-fg-muted hover:border-line-strong hover:text-fg group-data-[collapsible=icon]:size-8 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-2"
      >
        <Icon name="search" size={15} />
        <span className="group-data-[collapsible=icon]:hidden">Search</span>
        <kbd className="ml-auto rounded border border-line-strong px-1 font-mono text-[10px] group-data-[collapsible=icon]:hidden">
          ⌘K
        </kbd>
      </button>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: The window key handler dismisses the dialog. */}
      <dialog
        ref={dialogRef}
        onClick={(event) => {
          if (event.target === dialogRef.current) close()
        }}
        onMouseDown={(event) => {
          // Keeps focus in the input so clicks inside do not trip its blur close.
          if (event.target !== inputRef.current) event.preventDefault()
        }}
        className="command-palette"
      >
        <div className="command-input-row">
          <Icon name="search" size={17} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setIndex(0)
            }}
            onKeyDown={onKeyDown}
            onBlur={(event) => {
              // Vimium-style extensions swallow Escape in an input and only blur it.
              const target = event.relatedTarget
              const inside = target instanceof Node && dialogRef.current?.contains(target)
              if (!inside && document.hasFocus()) close()
            }}
            placeholder="search tasks and pages…"
            className="command-input"
          />
        </div>
        {results.length === 0 ? (
          <p className="command-empty">No matches.</p>
        ) : (
          <ul className="command-results">
            {results.map((entry, i) => (
              <li key={entry.key}>
                <button
                  type="button"
                  onMouseEnter={() => setIndex(i)}
                  onClick={() => go(entry)}
                  className={`command-result ${i === index ? 'is-active' : ''}`}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{entry.label}</span>
                    <span className="command-hint">{entry.hint}</span>
                  </span>
                  {entry.task && <span className="command-arrow">↵</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
        <p className="command-footer">↑↓ navigate · ↵ open · esc close</p>
      </dialog>
    </>
  )
}

function ThemeToggle() {
  const theme = useTheme()
  const nextTheme = theme === 'dark' ? 'light' : 'dark'
  const label = `Switch to ${nextTheme} theme`

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={label}
      title={label}
      onClick={() => setThemePref(nextTheme)}
      className="size-8 shrink-0 group-data-[collapsible=icon]:hidden"
    >
      {theme === 'dark' ? <Sun /> : <Moon />}
    </Button>
  )
}

function AppSidebar({
  attention,
  warningRepos,
  bannerVisible,
  setBannerVisible,
}: {
  attention: number
  warningRepos: RepoInfo[]
  bannerVisible: boolean
  setBannerVisible: (visible: boolean) => void
}) {
  const { repos, selected, selectRepo } = useDashboard()
  const selectedRepo = repos?.find((repo) => repo.key === selected)
  const [adding, setAdding] = useState(false)
  const navigate = useNavigate()
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const { isMobile, setOpenMobile } = useSidebar()
  const onNavigate = () => {
    if (isMobile) setOpenMobile(false)
  }

  const changeRepo = async (key: string) => {
    if (pathname === '/settings') {
      await navigate({
        to: '/settings',
        search: ({ repo: _repo, ...previous }: Record<string, unknown>) =>
          key === '' ? previous : { ...previous, repo: key },
      })
    } else if (pathname === '/chat') {
      await navigate({ to: '/chat', search: key === '' ? {} : { repo: key }, replace: true })
    } else if (pathname === '/tasks' || pathname.startsWith('/tasks/')) {
      // Drop links and filters that refer to resources in the old repository.
      await navigate({ to: '/tasks', search: {}, replace: true })
    } else if (pathname.startsWith('/git/commits/')) {
      await navigate({ to: '/git', replace: true })
    }
    selectRepo(key || null)
  }

  return (
    <ShadcnSidebar collapsible="icon">
      <SidebarHeader className="px-2 py-2">
        <div className="flex h-10 items-center gap-1.5">
          <SidebarTrigger
            aria-label="Toggle sidebar"
            title="Toggle sidebar"
            className="size-8 shrink-0"
          />
          <Link
            to="/"
            onClick={onNavigate}
            className="flex h-full min-w-0 flex-1 items-center justify-center group-data-[collapsible=icon]:hidden"
          >
            <img src={logo} alt="amagi" className="block h-7 w-auto" />
          </Link>
          <ThemeToggle />
        </div>
        <CommandPalette />
        <WorkspaceStatus />
        <RepositoryWarnings
          repos={warningRepos}
          bannerVisible={bannerVisible}
          setBannerVisible={setBannerVisible}
          sidebar
          onNavigate={onNavigate}
        />
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup className="px-2 py-0">
          <SidebarMenu>
            {NAV_ITEMS.map((item) => (
              <SidebarMenuItem key={item.to}>
                <SidebarMenuButton asChild isActive={pathname === item.to} tooltip={item.label}>
                  <Link to={item.to} onClick={onNavigate}>
                    <Icon name={item.icon} size={17} />
                    <span>{item.label}</span>
                  </Link>
                </SidebarMenuButton>
                {item.to === '/inbox' && attention > 0 && (
                  <SidebarMenuBadge
                    role="status"
                    aria-label={`${attention} items need attention`}
                    className="rounded-full bg-red-ink text-surface"
                  >
                    {attention}
                  </SidebarMenuBadge>
                )}
              </SidebarMenuItem>
            ))}
          </SidebarMenu>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter className="border-t border-sidebar-border p-2">
        {repos !== null && repos.length > 0 && (
          <div className="relative mb-2 group-data-[collapsible=icon]:mb-0">
            <label
              htmlFor="repo-select"
              className="mb-1 block text-[10px] uppercase tracking-wider text-fg-faint group-data-[collapsible=icon]:hidden"
            >
              Repository
            </label>
            <FolderGit2
              aria-hidden="true"
              className="hidden size-8 p-2 text-sidebar-foreground group-data-[collapsible=icon]:block"
            />
            <select
              id="repo-select"
              aria-label="Repository"
              title={`Repository: ${selectedRepo?.name ?? 'All repositories'}`}
              value={selected ?? ''}
              onChange={(event) => void changeRepo(event.currentTarget.value)}
              className="w-full rounded border border-line-strong bg-surface px-2 py-1 text-sm group-data-[collapsible=icon]:absolute group-data-[collapsible=icon]:inset-0 group-data-[collapsible=icon]:size-8 group-data-[collapsible=icon]:cursor-pointer group-data-[collapsible=icon]:opacity-0 group-data-[collapsible=icon]:focus-visible:ring-2"
            >
              <option value="">All repositories</option>
              {repos.map((repo) => (
                <option key={repo.key} value={repo.key}>
                  {readyOk(repo) ? '' : '! '}
                  {repo.name}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="group-data-[collapsible=icon]:hidden">
          <button
            type="button"
            onClick={() => setAdding((v) => !v)}
            className="w-full rounded border border-line-strong bg-surface px-2 py-1.5 text-sm text-fg hover:bg-raised"
          >
            {adding ? 'Close' : '+ Add repository'}
          </button>
          {adding && (
            <div className="mt-2">
              <AddRepoForm />
            </div>
          )}
        </div>
      </SidebarFooter>
      <SidebarRail />
    </ShadcnSidebar>
  )
}

export function RootLayout() {
  const { repos, reposError, selected } = useDashboard()
  const [bannerVisible, setBannerVisible] = useState(() => {
    try {
      return localStorage.getItem(HIDE_WARNING_BANNER_KEY) !== 'true'
    } catch {
      return true
    }
  })
  const updateBannerVisible = (visible: boolean) => {
    setBannerVisible(visible)
    try {
      if (visible) localStorage.removeItem(HIDE_WARNING_BANNER_KEY)
      else localStorage.setItem(HIDE_WARNING_BANNER_KEY, 'true')
    } catch {
      // Storage is optional; the choice still applies on this page.
    }
  }
  const attention = useAttentionCount()
  // Chat renders a full-bleed sidebar that must sit flush against the nav, so it drops the column cap.
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const taskRepoFilter = useRouterState({
    select: ({ location }): string | undefined => {
      if (location.pathname !== '/tasks') return undefined
      const { tab, draftRepo, repo } = location.search
      if ((tab === 'new' || tab === 'manual') && typeof draftRepo === 'string') return draftRepo
      return typeof repo === 'string' ? repo : undefined
    },
  })
  const warningScope = taskRepoFilter ?? selected
  const warningRepos = repos?.filter((repo) => !warningScope || repo.key === warningScope) ?? []
  const workflowEditor = pathname === '/workflows'
  const workerShell = pathname === '/worker-nodes' || pathname === '/worker-profiles'
  const edgeToEdge = workflowEditor || workerShell
  const fullBleed = pathname === '/chat'
  const wide = fullBleed || pathname === '/tasks' || pathname.startsWith('/tasks/')
  const allowsNoRepos =
    pathname === '/settings' || pathname === '/worker-profiles' || workflowEditor
  const [notice, setNotice] = useState<{ title: string; body: string; alert?: boolean } | null>(
    null,
  )

  useEffect(() => {
    document.title =
      attention > 0 ? `(${attention}) amagi · Agent workspace` : 'amagi · Agent workspace'
  }, [attention])

  useEffect(() => {
    let timer: number | undefined
    const show = (alert: boolean, every?: boolean) => (event: Event) => {
      const detail = (event as CustomEvent<{ title: string; body: string }>).detail
      setNotice(
        alert
          ? { ...detail, title: `Desktop notification failed: ${detail.title}`, alert: true }
          : detail,
      )
      if (every) {
        // A newer notice gets its own full 8s instead of being cut short by the previous timer.
        window.clearTimeout(timer)
        timer = window.setTimeout(() => setNotice(null), 8000)
      }
    }
    const onIdle = show(false, true)
    const onFailure = show(true)
    window.addEventListener('amagi:idle-notification', onIdle)
    window.addEventListener('amagi:desktop-notification-failure', onFailure)
    return () => {
      window.removeEventListener('amagi:idle-notification', onIdle)
      window.removeEventListener('amagi:desktop-notification-failure', onFailure)
      window.clearTimeout(timer)
    }
  }, [])

  return (
    <RunnerProvider>
      <SidebarProvider className="app-shell">
        {notice !== null && (
          <div
            role={notice.alert ? 'alert' : 'status'}
            className={`fixed bottom-4 z-50 max-w-sm rounded border bg-surface px-4 py-3 shadow-lg ${
              notice.alert ? 'left-4 border-red-ink' : 'right-4 border-line-strong'
            }`}
          >
            <p className="font-semibold">{notice.title}</p>
            <p className="mt-1 text-sm text-fg-muted">{notice.body}</p>
            <button
              type="button"
              className="mt-2 text-xs text-fg-faint hover:text-fg"
              onClick={() => setNotice(null)}
            >
              Dismiss
            </button>
          </div>
        )}
        <AppSidebar
          attention={attention}
          warningRepos={warningRepos}
          bannerVisible={!warningScope || bannerVisible}
          setBannerVisible={updateBannerVisible}
        />
        <div
          className={`workspace${workflowEditor ? ' h-dvh overflow-hidden' : workerShell ? ' md:h-dvh md:overflow-hidden' : ''}`}
        >
          <SidebarTrigger
            aria-label="Open navigation"
            title="Open navigation"
            className={`mobile-menu-button fixed top-3 z-40 ${fullBleed ? 'left-14' : 'left-3'}`}
          />
          <RepositoryWarnings
            repos={warningScope ? warningRepos : []}
            bannerVisible={bannerVisible}
            setBannerVisible={updateBannerVisible}
          />
          <main
            className={
              edgeToEdge
                ? 'flex min-h-0 min-w-0 flex-1 flex-col'
                : `mx-auto w-full flex-1 px-4 py-6 sm:px-6${fullBleed ? '' : ' pt-16 md:pt-6'}${wide ? '' : ' max-w-6xl'}`
            }
          >
            {repos === null ? (
              <p className="text-fg-faint">
                {reposError === null
                  ? 'loading repositories...'
                  : `could not load repositories (${reposError}), retrying...`}
              </p>
            ) : repos.length === 0 && !allowsNoRepos ? (
              <section className="mx-auto max-w-xl pt-12">
                <h1 className="text-xl font-semibold">Add a repository to start</h1>
                <p className="mt-1 text-sm text-fg-faint">
                  Open an existing checkout, choose its connection, tracker, and checks, then
                  activate it when ready.
                </p>
                <div className="mt-4">
                  <AddRepoForm />
                </div>
              </section>
            ) : (
              <Outlet />
            )}
          </main>
        </div>
      </SidebarProvider>
    </RunnerProvider>
  )
}
