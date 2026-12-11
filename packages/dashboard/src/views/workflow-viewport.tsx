import {
  type PointerEvent,
  type ReactNode,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { secondary } from './settings-ui.tsx'

type Point = { x: number; y: number }
type View = Point & { scale: number }
type Move = { id: string; position: Point }
type Outlet = { id: string; index: number }
type ResizeEdge = 'left' | 'right'
type Resize = { id: string; position: Point; width: number; edge: ResizeEdge }
type Drag =
  | ({ kind: 'move' } & Move)
  | ({ kind: 'connect' } & Outlet)
  | ({ kind: 'resize' } & Resize)
export type Preview =
  | ({ kind: 'move' } & Move)
  | ({ kind: 'connect'; point: Point; target: string | undefined } & Outlet)
  | { kind: 'resize'; id: string; position: Point; width: number }
export type WorkflowControls = {
  beginMove: (event: PointerEvent<HTMLButtonElement>, id: string, position: Point) => void
  beginResize: (
    event: PointerEvent<HTMLElement>,
    id: string,
    position: Point,
    width: number,
    edge: ResizeEdge,
  ) => void
  beginConnection: (event: PointerEvent<HTMLButtonElement>, outlet: Outlet) => void
  leaveFit: () => void
}

type Gesture = {
  pointer: number
  capture: HTMLElement
  start: Point
  view: View
  drag: Drag | undefined
  active: boolean
}

export function WorkflowViewport({
  actions,
  bounds,
  children,
  onConnect,
  onMove,
  onResize,
  widthRange,
  workspace,
}: {
  actions: (fit: () => void) => ReactNode
  bounds: { left: number; top: number; right: number; bottom: number }
  children: (preview: Preview | undefined, controls: WorkflowControls) => ReactNode
  onConnect: (outlet: Outlet, target: string) => void
  onMove: (id: string, position: Point) => void
  onResize: (id: string, width: number, position: Point) => void
  widthRange: { min: number; max: number }
  workspace: boolean
}) {
  const canvas = useRef<HTMLElement>(null)
  const instructions = useId()
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [manualView, setManualView] = useState<View>()
  const [preview, setPreview] = useState<Preview>()
  const gesture = useRef<Gesture>(null)
  const suppressClick = useRef(false)

  useLayoutEffect(() => {
    const element = canvas.current
    if (!element) return
    const resize = () => setSize({ width: element.clientWidth, height: element.clientHeight })
    const observer = new ResizeObserver(resize)
    resize()
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const { width, height } = size
  const worldWidth = bounds.right - bounds.left
  const worldHeight = bounds.bottom - bounds.top
  const scale = Math.min(
    1,
    Math.max(1, width - 32) / worldWidth,
    Math.max(1, height - 32) / worldHeight,
  )
  const view = manualView ?? {
    x: (width - worldWidth * scale) / 2 - bounds.left * scale,
    y: (height - worldHeight * scale) / 2 - bounds.top * scale,
    scale,
  }
  const minZoom = Math.min(0.1, scale)
  const zoom = (factor: number, point = { x: width / 2, y: height / 2 }) => {
    const next = Math.min(2, Math.max(minZoom, view.scale * factor))
    const ratio = next / view.scale
    setManualView({
      x: point.x - (point.x - view.x) * ratio,
      y: point.y - (point.y - view.y) * ratio,
      scale: next,
    })
  }
  const wheel = useEffectEvent((event: WheelEvent, element: HTMLElement) => {
    if (gesture.current) return
    const frame = element.getBoundingClientRect()
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1
    zoom(Math.exp(-event.deltaY * unit * 0.002), {
      x: event.clientX - frame.left,
      y: event.clientY - frame.top,
    })
  })
  useLayoutEffect(() => {
    const element = canvas.current
    if (!element) return
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault()
      wheel(event, element)
    }
    element.addEventListener('wheel', handleWheel, { passive: false })
    return () => element.removeEventListener('wheel', handleWheel)
  }, [])
  const begin = (event: PointerEvent<HTMLElement>, drag?: Drag) => {
    if (event.button !== 0 || !event.isPrimary || gesture.current) return
    gesture.current = {
      pointer: event.pointerId,
      capture: event.currentTarget,
      start: { x: event.clientX, y: event.clientY },
      view,
      drag,
      active: false,
    }
    if (drag?.kind === 'connect') event.currentTarget.setPointerCapture(event.pointerId)
  }
  const adjust = (event: PointerEvent<HTMLElement>) => {
    const current = gesture.current
    if (!current || current.pointer !== event.pointerId) return
    const dx = event.clientX - current.start.x
    const dy = event.clientY - current.start.y
    if (!current.active) {
      if (Math.hypot(dx, dy) < 5) return
      current.active = true
      suppressClick.current = true
      if (current.drag?.kind !== 'connect') current.capture.setPointerCapture(current.pointer)
      setManualView(current.view)
    }
    const { drag } = current
    if (drag?.kind === 'connect') {
      const { clientX, clientY, currentTarget } = event
      // Capture keeps pointer events on the outlet, so hit-test the input by position.
      const input = currentTarget.ownerDocument
        .elementFromPoint(clientX, clientY)
        ?.closest<HTMLElement>('[data-workflow-input]')
      const target =
        input && currentTarget.contains(input) ? input.dataset.workflowInput : undefined
      if (event.type === 'pointerup') {
        if (target !== undefined) onConnect(drag, target)
      } else {
        const frame = currentTarget.getBoundingClientRect()
        setPreview({
          ...drag,
          target,
          point: {
            x: (clientX - frame.left - current.view.x) / current.view.scale,
            y: (clientY - frame.top - current.view.y) / current.view.scale,
          },
        })
      }
    } else if (drag?.kind === 'move') {
      const moved = {
        ...drag,
        position: {
          x: drag.position.x + dx / current.view.scale,
          y: drag.position.y + dy / current.view.scale,
        },
      }
      if (event.type === 'pointerup') onMove(moved.id, moved.position)
      else setPreview(moved)
    } else if (drag?.kind === 'resize') {
      const delta = (drag.edge === 'right' ? dx : -dx) / current.view.scale
      const width = Math.max(widthRange.min, Math.min(widthRange.max, drag.width + delta))
      const position =
        drag.edge === 'left'
          ? { x: drag.position.x + (drag.width - width), y: drag.position.y }
          : drag.position
      const resized = { kind: 'resize' as const, id: drag.id, width, position }
      if (event.type === 'pointerup') onResize(resized.id, resized.width, resized.position)
      else setPreview(resized)
    } else {
      setManualView({ ...current.view, x: current.view.x + dx, y: current.view.y + dy })
    }
  }
  const finish = (event: PointerEvent<HTMLElement>) => {
    if (gesture.current?.pointer !== event.pointerId) return
    gesture.current = null
    setPreview(undefined)
  }

  return (
    <div className={`flex min-h-0 min-w-0 flex-col ${workspace ? '' : 'h-72 sm:h-96'}`}>
      <header className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line px-2 py-1.5">
        {actions(() => setManualView(undefined))}
        <button type="button" className={secondary} onClick={() => setManualView(undefined)}>
          Fit
        </button>
        {(
          [
            ['Zoom out', '−', 1 / 1.25, view.scale <= minZoom],
            ['Zoom in', '+', 1.25, view.scale >= 2],
          ] as const
        ).map(([label, text, factor, disabled]) => (
          <button
            key={label}
            type="button"
            aria-label={label}
            className={secondary}
            disabled={disabled}
            onClick={() => zoom(factor)}
          >
            {text}
          </button>
        ))}
        <span id={instructions} className="text-xs text-fg-muted">
          Drag an output to a highlighted input. Select a wire to delete it. Drag a step edge to
          resize it. Drag the background to pan, scroll to zoom, or use the arrow keys to move a
          focused step.
        </span>
      </header>
      <section
        ref={canvas}
        aria-label="Workflow canvas"
        aria-describedby={instructions}
        className="relative min-h-0 flex-1 touch-none cursor-grab select-none overflow-clip bg-sunken active:cursor-grabbing"
        style={{
          backgroundImage: 'radial-gradient(var(--color-line-strong) 1px, transparent 1px)',
          backgroundSize: '16px 16px',
          backgroundPosition: `${view.x % 16}px ${view.y % 16}px`,
        }}
        onPointerDownCapture={(event) => {
          if (event.isPrimary && event.button === 0) suppressClick.current = false
        }}
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) begin(event)
        }}
        onPointerMove={adjust}
        onPointerUp={(event) => {
          if (gesture.current?.active) adjust(event)
          finish(event)
        }}
        onPointerCancel={finish}
        onPointerLeave={(event) => {
          if (!gesture.current?.active) finish(event)
        }}
        onLostPointerCapture={(event) => {
          if (event.target === gesture.current?.capture) finish(event)
        }}
        onClickCapture={(event) => {
          if (event.detail !== 0 && suppressClick.current) event.stopPropagation()
        }}
        onFocusCapture={(event) => {
          if (!event.target.matches(':focus-visible')) return
          const frame = event.currentTarget.getBoundingClientRect()
          const item = event.target.getBoundingClientRect()
          const dx =
            item.left < frame.left ? frame.left - item.left : Math.min(0, frame.right - item.right)
          const dy =
            item.top < frame.top ? frame.top - item.top : Math.min(0, frame.bottom - item.bottom)
          if (dx || dy) setManualView({ ...view, x: view.x + dx, y: view.y + dy })
        }}
      >
        <div
          className="pointer-events-none absolute top-0 left-0 origin-top-left"
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
        >
          {children(preview, {
            beginMove: (event, id, position) => begin(event, { kind: 'move', id, position }),
            beginResize: (event, id, position, width, edge) =>
              begin(event, { kind: 'resize', id, position, width, edge }),
            beginConnection: (event, outlet) => begin(event, { kind: 'connect', ...outlet }),
            leaveFit: () => setManualView(view),
          })}
        </div>
      </section>
    </div>
  )
}
