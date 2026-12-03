import { AlertDialog } from 'radix-ui'
import { createContext, type ReactNode, useContext, useMemo, useRef, useState } from 'react'
import { Button } from './button.tsx'

type DialogOptions = {
  title: string
  description: string
  action: string
  destructive?: boolean
}
type PromptOptions = DialogOptions & { inputLabel: string }
type Request = (DialogOptions & { inputLabel?: string }) & {
  focus: HTMLElement | null
  container: HTMLElement | null
}
type Dialogs = {
  confirm: (options: DialogOptions) => Promise<boolean>
  prompt: (options: PromptOptions) => Promise<string | null>
}

const DialogContext = createContext<Dialogs | null>(null)

export function useAlertDialog() {
  const dialogs = useContext(DialogContext)
  if (dialogs === null) throw new Error('Missing AlertDialogProvider')
  return dialogs
}

export function AlertDialogProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<Request | null>(null)
  const [value, setValue] = useState('')
  const pending = useRef<((result: string | null) => void) | null>(null)
  const field = useRef<HTMLInputElement>(null)

  const dialogs = useMemo(() => {
    const open = (options: DialogOptions & { inputLabel?: string }) => {
      if (pending.current !== null) return Promise.resolve(null)
      const { promise, resolve } = Promise.withResolvers<string | null>()
      pending.current = resolve
      setValue('')
      setRequest({
        ...options,
        focus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
        // A portal to body would be inert behind a native modal.
        container: document.querySelector<HTMLElement>('dialog:modal'),
      })
      return promise
    }
    return {
      confirm: async (options: DialogOptions) => (await open(options)) !== null,
      prompt: open,
    }
  }, [])

  const settle = (result: string | null) => {
    const resolve = pending.current
    pending.current = null
    setRequest(null)
    resolve?.(result)
  }

  return (
    <DialogContext.Provider value={dialogs}>
      {children}
      {request !== null && (
        <AlertDialog.Root open onOpenChange={(open) => !open && settle(null)}>
          <AlertDialog.Portal container={request.container}>
            <AlertDialog.Overlay className="fixed inset-0 z-[60] bg-black/60" />
            <AlertDialog.Content
              onOpenAutoFocus={(event) => {
                if (field.current === null) return
                event.preventDefault()
                field.current.focus()
              }}
              onCloseAutoFocus={(event) => {
                event.preventDefault()
                if (request.focus?.isConnected) request.focus.focus()
              }}
              className="fixed top-1/2 left-1/2 z-[60] max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-auto rounded-lg border border-line-strong bg-surface p-5 text-fg shadow-xl"
            >
              <AlertDialog.Title className="text-base font-semibold wrap-anywhere text-fg-strong">
                {request.title}
              </AlertDialog.Title>
              <AlertDialog.Description className="mt-2 text-sm wrap-anywhere text-fg-muted">
                {request.description}
              </AlertDialog.Description>
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  const answer = value.trim()
                  if (request.inputLabel === undefined || answer) settle(answer)
                }}
              >
                {request.inputLabel !== undefined && (
                  <label className="mt-4 block text-sm text-fg">
                    {request.inputLabel}
                    <input
                      ref={field}
                      value={value}
                      onChange={(event) => setValue(event.target.value)}
                      className="mt-1 block w-full rounded border border-line-strong bg-sunken px-3 py-2"
                      required
                    />
                  </label>
                )}
                <div className="mt-5 flex flex-wrap justify-end gap-2">
                  <AlertDialog.Cancel asChild>
                    <Button type="button" variant="ghost" className="border border-line-strong">
                      Cancel
                    </Button>
                  </AlertDialog.Cancel>
                  <Button
                    type="submit"
                    className={
                      request.destructive
                        ? 'border border-red-edge bg-red-soft text-red-ink hover:bg-red-soft-hover'
                        : undefined
                    }
                    disabled={request.inputLabel !== undefined && !value.trim()}
                  >
                    {request.action}
                  </Button>
                </div>
              </form>
            </AlertDialog.Content>
          </AlertDialog.Portal>
        </AlertDialog.Root>
      )}
    </DialogContext.Provider>
  )
}
