"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { createPortal } from "react-dom"

import { createLiveLog, type LiveAnnouncement, type LiveProgressInput } from "../a11y/live"
import { SHELL_STRINGS } from "../strings/shell"
import { useDialogStack } from "./Dialog"

export interface ToastAction {
  readonly label: string
  readonly onAction: () => void
}

export interface ActiveToast {
  readonly id: number
  readonly message: string
  readonly action?: ToastAction
  readonly durationMs: number
}

export interface ToastContextValue {
  readonly show: (message: string, action?: ToastAction) => void
  readonly dismiss: () => void
  readonly announce: (text: string) => void
  readonly announceProgress: (input: LiveProgressInput) => void
}

const ToastContext = createContext<ToastContextValue | null>(null)

function ToastCard({
  toast,
  onDismiss,
}: {
  readonly toast: ActiveToast
  readonly onDismiss: () => void
}) {
  return (
    <div
      data-testid="toast-card"
      className="pointer-events-auto flex max-w-lg items-center gap-3 rounded-lg border border-hairline-strong bg-surface px-4 py-2.5 text-sm text-ink shadow-sh-3"
    >
      <span>{toast.message}</span>
      {toast.action ? (
        <button
          type="button"
          onClick={() => {
            toast.action?.onAction()
            onDismiss()
          }}
          className="inline-flex min-h-[28px] min-w-[28px] items-center rounded px-2 font-medium text-accent hover:underline"
        >
          {toast.action.label}
        </button>
      ) : null}
      <button
        type="button"
        onClick={onDismiss}
        aria-label={SHELL_STRINGS.toasts.dismiss}
        className="inline-flex min-h-[28px] min-w-[28px] items-center justify-center rounded px-1.5 text-muted hover:bg-surface-2 hover:text-ink"
      >
        ×
      </button>
    </div>
  )
}

function ToastSurface({
  toast,
  liveEntry,
  inDialog,
  dialogLiveReady,
  onDismiss,
  onPauseChange,
  regionRef,
}: {
  readonly toast: ActiveToast | null
  readonly liveEntry: LiveAnnouncement | null
  readonly inDialog: boolean
  readonly dialogLiveReady: boolean
  readonly onDismiss: () => void
  readonly onPauseChange: (paused: boolean) => void
  readonly regionRef: React.RefObject<HTMLElement | null>
}) {
  const renderedLiveText = inDialog && !dialogLiveReady ? "" : (liveEntry?.text ?? "")

  return (
    <section
      ref={regionRef}
      aria-label={SHELL_STRINGS.toasts.regionLabel}
      tabIndex={-1}
      data-testid={inDialog ? "dialog-toast-host" : "layout-toast-host"}
      onMouseEnter={() => {
        onPauseChange(true)
      }}
      onMouseLeave={() => {
        onPauseChange(false)
      }}
      onFocus={() => {
        onPauseChange(true)
      }}
      onBlur={() => {
        onPauseChange(false)
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && toast) {
          e.stopPropagation()
          onDismiss()
        }
      }}
      className="pointer-events-none fixed inset-x-0 bottom-4 z-50 flex flex-col items-center gap-2 px-4"
    >
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid={inDialog ? "dialog-live-region" : "layout-live-region"}
        data-live-seq={liveEntry ? String(liveEntry.seq) : "0"}
        className="sr-only"
      >
        {renderedLiveText}
      </div>
      {toast ? <ToastCard toast={toast} onDismiss={onDismiss} /> : null}
    </section>
  )
}

function useToastTimers(opts: {
  readonly toast: ActiveToast | null
  readonly paused: boolean
  readonly regionRef: React.RefObject<HTMLElement | null>
  readonly setToast: React.Dispatch<React.SetStateAction<ActiveToast | null>>
}): void {
  const { toast, paused, regionRef, setToast } = opts
  useEffect(() => {
    if (!toast || paused) return
    const timer = setTimeout(() => {
      setToast((current) => (current?.id === toast.id ? null : current))
    }, toast.durationMs)
    return () => {
      clearTimeout(timer)
    }
  }, [toast, paused, setToast])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "F6" && toast) {
        e.preventDefault()
        regionRef.current?.focus()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
    }
  }, [toast, regionRef])
}

export function ToastProvider({ children }: { readonly children: ReactNode }) {
  const { topDialog } = useDialogStack()
  const [toast, setToast] = useState<ActiveToast | null>(null)
  const [liveEntry, setLiveEntry] = useState<LiveAnnouncement | null>(null)
  const [paused, setPaused] = useState(false)
  const idCounter = useRef(0)
  const regionRef = useRef<HTMLElement | null>(null)

  const liveLog = useMemo(
    () =>
      createLiveLog((entry) => {
        setLiveEntry(entry)
      }),
    [],
  )

  const show = useCallback(
    (message: string, action?: ToastAction) => {
      idCounter.current += 1
      setToast({ id: idCounter.current, message, action, durationMs: action ? 10_000 : 6_000 })
      liveLog.announce(message)
    },
    [liveLog],
  )

  const dismiss = useCallback(() => {
    setToast(null)
  }, [])

  useToastTimers({ toast, paused, regionRef, setToast })

  const value = useMemo<ToastContextValue>(
    () => ({ show, dismiss, announce: liveLog.announce, announceProgress: liveLog.announceProgress }),
    [show, dismiss, liveLog],
  )

  const surface = (
    <ToastSurface
      toast={toast}
      liveEntry={liveEntry}
      inDialog={Boolean(topDialog?.hostElement)}
      dialogLiveReady={topDialog?.liveReady ?? true}
      onDismiss={dismiss}
      onPauseChange={setPaused}
      regionRef={regionRef}
    />
  )

  return (
    <ToastContext.Provider value={value}>
      {children}
      {topDialog?.hostElement ? createPortal(surface, topDialog.hostElement) : surface}
    </ToastContext.Provider>
  )
}

const NOOP_TOAST: ToastContextValue = {
  show: () => false,
  dismiss: () => false,
  announce: () => false,
  announceProgress: () => false,
}

export function useToast(): ToastContextValue {
  return useContext(ToastContext) ?? NOOP_TOAST
}
