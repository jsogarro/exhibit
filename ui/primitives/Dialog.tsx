"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"

export interface DialogStackEntry {
  readonly id: string
  readonly hostElement: HTMLElement | null
  readonly liveReady: boolean
}

interface DialogStackActions {
  readonly register: (id: string) => void
  readonly setHostElement: (id: string, el: HTMLElement | null) => void
  readonly markLiveReady: (id: string) => void
  readonly unregister: (id: string) => void
}

interface DialogStackState {
  readonly stack: readonly DialogStackEntry[]
  readonly topDialog: DialogStackEntry | null
}

const DialogStackStateContext = createContext<DialogStackState | null>(null)
const DialogStackActionsContext = createContext<DialogStackActions | null>(null)

export function DialogStackProvider({ children }: { readonly children: ReactNode }) {
  const [stack, setStack] = useState<readonly DialogStackEntry[]>([])

  const register = useCallback((id: string) => {
    setStack((prev) =>
      prev.some((e) => e.id === id) ? prev : [...prev, { id, hostElement: null, liveReady: false }],
    )
  }, [])

  const setHostElement = useCallback((id: string, el: HTMLElement | null) => {
    setStack((prev) =>
      prev.map((e) => (e.id === id && e.hostElement !== el ? { ...e, hostElement: el } : e)),
    )
  }, [])

  const markLiveReady = useCallback((id: string) => {
    setStack((prev) =>
      prev.map((e) => (e.id === id && !e.liveReady ? { ...e, liveReady: true } : e)),
    )
  }, [])

  const unregister = useCallback((id: string) => {
    setStack((prev) => (prev.some((e) => e.id === id) ? prev.filter((e) => e.id !== id) : prev))
  }, [])

  const actions = useMemo<DialogStackActions>(
    () => ({ register, setHostElement, markLiveReady, unregister }),
    [register, setHostElement, markLiveReady, unregister],
  )

  const state = useMemo<DialogStackState>(
    () => ({ stack, topDialog: stack.length > 0 ? stack[stack.length - 1] : null }),
    [stack],
  )

  return (
    <DialogStackActionsContext.Provider value={actions}>
      <DialogStackStateContext.Provider value={state}>{children}</DialogStackStateContext.Provider>
    </DialogStackActionsContext.Provider>
  )
}

export function useDialogStack(): {
  readonly hasOpenModal: boolean
  readonly topDialog: DialogStackEntry | null
} {
  const ctx = useContext(DialogStackStateContext)
  return {
    hasOpenModal: Boolean(ctx && ctx.stack.length > 0),
    topDialog: ctx?.topDialog ?? null,
  }
}

function DialogModal({
  onClose,
  title,
  children,
  className,
  testId,
}: Omit<DialogProps, "open">) {
  const actions = useContext(DialogStackActionsContext)
  const dialogId = useId()
  const titleId = useId()
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!dialog.open) dialog.showModal()
    actions?.register(dialogId)
    if (hostRef.current) actions?.setHostElement(dialogId, hostRef.current)
    const rafId = requestAnimationFrame(() => {
      actions?.markLiveReady(dialogId)
    })
    return () => {
      cancelAnimationFrame(rafId)
      if (dialog.open) dialog.close()
      actions?.unregister(dialogId)
      if (opener?.isConnected) opener.focus()
    }
  }, [dialogId, actions])

  const bindHostRef = useCallback(
    (node: HTMLDivElement | null) => {
      hostRef.current = node
      actions?.setHostElement(dialogId, node)
    },
    [dialogId, actions],
  )

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      data-testid={testId}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onMouseDown={(e) => {
        if (e.target === dialogRef.current) onClose()
      }}
      className={`m-auto max-h-[88vh] w-[min(640px,calc(100vw-2rem))] overflow-auto rounded-lg border border-hairline bg-surface p-0 text-ink shadow-sh-3 backdrop:bg-scrim ${className ?? ""}`}
    >
      <div className="p-5">
        <div className="mb-4 flex items-center justify-between gap-3 border-b border-hairline pb-3">
          <h2 id={titleId} className="m-0 text-lg font-semibold leading-tight text-ink">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="inline-flex min-h-[28px] min-w-[28px] items-center justify-center rounded border border-transparent bg-transparent px-2 text-sm font-medium text-muted hover:bg-surface-2 hover:text-ink"
          >
            ×
          </button>
        </div>
        {children}
        <div ref={bindHostRef} data-testid="dialog-toast-slot" />
      </div>
    </dialog>
  )
}

export interface DialogProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly title: string
  readonly children: ReactNode
  readonly className?: string
  readonly testId?: string
}

export function Dialog({ open, ...rest }: DialogProps) {
  if (!open) return null
  return <DialogModal {...rest} />
}
