import { Link } from '@tanstack/react-router'
import { ChevronRight, TriangleAlert } from 'lucide-react'
import { Popover as PopoverPrimitive } from 'radix-ui'
import { type RepoInfo, repoBlockers, repoWarnings } from '../store.tsx'
import { useSidebar } from './ui/sidebar.tsx'

export function RepositoryWarnings({
  repos,
  bannerVisible,
  setBannerVisible,
  sidebar = false,
  onNavigate,
}: {
  repos: RepoInfo[]
  bannerVisible: boolean
  setBannerVisible: (visible: boolean) => void
  sidebar?: boolean
  onNavigate?: () => void
}) {
  const { isMobile } = useSidebar()
  if (!sidebar && !bannerVisible) return null
  const affected = repos
    .map((repo) => ({ repo, blockers: repoBlockers(repo), warnings: repoWarnings(repo) }))
    .filter(({ blockers, warnings }) => blockers.length + warnings.length > 0)
  const count = affected.reduce(
    (sum, { blockers, warnings }) => sum + blockers.length + warnings.length,
    0,
  )
  if (count === 0) return null
  const blocked = affected.some(({ blockers }) => blockers.length > 0)
  const tone = blocked ? 'text-red-ink' : 'text-amber-ink'
  const details = affected.map(({ repo, blockers, warnings }) => {
    const settings = (
      <Link
        to="/settings"
        search={{ repo: repo.key, tab: 'repositories' }}
        onClick={onNavigate}
        className="underline"
      >
        Open settings
      </Link>
    )
    return (
      <div key={repo.key} className={blockers.length > 0 ? 'text-red-ink' : 'text-amber-ink'}>
        <p className="font-semibold">
          {blockers.length > 0
            ? `${repo.name} is blocked and will not run work.`
            : `${repo.name} has warnings.`}
        </p>
        <ul className="mt-1 space-y-0.5 break-words">
          {[
            ...blockers.map((check) => ({ check, suffix: '' })),
            ...warnings.map((check) => ({ check, suffix: ' (warning)' })),
          ].map(({ check, suffix }) => (
            <li key={check.name}>
              {check.name}
              {suffix}
              {check.detail ? `: ${check.detail}` : ''}
            </li>
          ))}
        </ul>
        {sidebar ? <PopoverPrimitive.Close asChild>{settings}</PopoverPrimitive.Close> : settings}
      </div>
    )
  })
  const toggle = (
    <button
      type="button"
      className="mt-1 block underline"
      onClick={() => setBannerVisible(!bannerVisible)}
    >
      {bannerVisible ? 'Hide banner' : 'Show banner'}
    </button>
  )

  if (sidebar) {
    return (
      <PopoverPrimitive.Root>
        <PopoverPrimitive.Trigger asChild>
          <button
            type="button"
            aria-label={`Warnings (${count})`}
            title={`Warnings (${count})`}
            className={`flex h-7 w-full items-center gap-2 rounded-full border px-2.5 text-left text-[10px] font-medium hover:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring group-data-[collapsible=icon]:mx-auto group-data-[collapsible=icon]:size-8 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-2 ${tone} ${blocked ? 'border-red-edge bg-red-soft' : 'border-amber-edge bg-amber-soft'}`}
          >
            <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="group-data-[collapsible=icon]:hidden">Warnings ({count})</span>
            <ChevronRight
              aria-hidden="true"
              className="ml-auto size-3 shrink-0 group-data-[collapsible=icon]:hidden"
            />
          </button>
        </PopoverPrimitive.Trigger>
        <PopoverPrimitive.Portal>
          <PopoverPrimitive.Content
            aria-label="Repository warnings"
            side={isMobile ? 'bottom' : 'right'}
            align="start"
            sideOffset={8}
            className="z-50 max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-16px)] overflow-y-auto rounded-lg border border-line bg-surface p-3 text-xs text-fg shadow-xl"
          >
            <div className="space-y-2">{details}</div>
            {!bannerVisible && <PopoverPrimitive.Close asChild>{toggle}</PopoverPrimitive.Close>}
          </PopoverPrimitive.Content>
        </PopoverPrimitive.Portal>
      </PopoverPrimitive.Root>
    )
  }

  return (
    <div
      role="alert"
      className={`border-b px-4 py-3 sm:px-6 ${blocked ? 'border-red-edge bg-red-soft' : 'border-amber-edge bg-amber-soft'}`}
    >
      <div className="mx-auto max-w-6xl text-sm">
        {details}
        {toggle}
      </div>
    </div>
  )
}
