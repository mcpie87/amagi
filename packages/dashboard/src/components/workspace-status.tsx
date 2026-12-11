import { ChevronRight } from 'lucide-react'
import { Popover as PopoverPrimitive } from 'radix-ui'
import { useConnection, useDashboard, useRunner, useSeats } from '../store.tsx'

export function WorkspaceStatus() {
  const connection = useConnection()
  const { status } = useRunner()
  const { selected } = useDashboard()
  const seats = useSeats()
  const connectionLabel =
    connection === 'connected'
      ? 'Live updates'
      : connection === 'reconnecting'
        ? 'Reconnecting'
        : 'Connecting'
  const shortConnectionLabel = connection === 'connected' ? 'Live' : connectionLabel
  const tone =
    connection === 'connected'
      ? 'bg-emerald-ink'
      : connection === 'reconnecting'
        ? 'bg-amber-ink'
        : 'bg-fg-faint'
  const seatSummary =
    selected === null && seats !== null
      ? `${seats.filter((seat) => seat.state === 'held').length}/${seats.length} seats`
      : status === null
        ? 'Runner unknown'
        : `${status.busySeats}/${status.totalSeats} seats`

  return (
    <PopoverPrimitive.Root>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          aria-label={`${connectionLabel}; ${seatSummary}. Show status details.`}
          className="flex h-7 w-full items-center gap-2 rounded-full border border-sidebar-border bg-sidebar-accent/50 px-2.5 text-left text-[10px] font-medium text-sidebar-foreground/80 transition-colors hover:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring group-data-[collapsible=icon]:mx-auto group-data-[collapsible=icon]:size-8 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-2"
        >
          <span className={`connection-dot size-2 shrink-0 ${tone}`} />
          <span className="group-data-[collapsible=icon]:hidden">{shortConnectionLabel}</span>
          <span
            aria-hidden="true"
            className="text-sidebar-foreground/40 group-data-[collapsible=icon]:hidden"
          >
            ·
          </span>
          <span className="min-w-0 truncate group-data-[collapsible=icon]:hidden">
            {seatSummary}
          </span>
          <ChevronRight
            aria-hidden="true"
            className="ml-auto size-3 shrink-0 text-sidebar-foreground/50 group-data-[collapsible=icon]:hidden"
          />
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          side="right"
          align="start"
          sideOffset={8}
          className="z-50 w-72 space-y-3 rounded-lg border border-line bg-surface p-3 text-xs text-fg shadow-xl"
        >
          <div className="flex items-center gap-2">
            <span className={`connection-dot size-2 shrink-0 ${tone}`} />
            <div>
              <p className="font-medium">{connectionLabel}</p>
              <p className="text-fg-muted">Connection to the amagi server</p>
            </div>
          </div>
          {status === null ? (
            <p className="border-t border-line pt-2 text-fg-muted">{seatSummary}</p>
          ) : (
            <div className="space-y-2 border-t border-line pt-2">
              <div className="flex justify-between gap-3">
                <span className="text-fg-muted">Runner</span>
                <span className="truncate font-medium">{status.name}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-fg-muted">Seats</span>
                <span className="font-medium">
                  {status.busySeats}/{status.totalSeats} busy ·{' '}
                  {status.available ? 'available' : 'busy'}
                </span>
              </div>
              <div>
                <p className="mb-1 text-fg-muted">Running work</p>
                {status.running.length === 0 ? (
                  <p className="text-fg-muted">No active runs.</p>
                ) : (
                  <ul className="space-y-1">
                    {status.running.map((taskId) => {
                      const task = status.tasks[taskId]
                      return (
                        <li key={taskId} className="min-w-0">
                          <p className="truncate font-medium">{task?.title ?? taskId}</p>
                          <p className="truncate text-fg-muted">
                            {taskId}
                            {task?.workerName ? ` · ${task.workerName}` : ''}
                          </p>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            </div>
          )}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  )
}
