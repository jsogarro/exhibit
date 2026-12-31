"use client"

import { usePathname, useRouter } from "next/navigation"
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react"

import { isEditableElement, routeKey } from "../keyboard/route-key"
import { createInitialShortcutState, reduceShortcutKey, type ShortcutAction, type ShortcutState } from "../keyboard/shortcuts"
import { ShortcutSheet } from "../keyboard/ShortcutSheet"
import { useShortcutsEnabled } from "../prefs/shortcuts"
import { DialogStackProvider, useDialogStack } from "../primitives/Dialog"
import { ToastProvider } from "../primitives/Toast"
import { SkipLink } from "./SkipLink"
import { SlotsContext, useSlots } from "./slot-types"
import { SHELL_SLOTS } from "./slots"
import { TopBar } from "./TopBar"

export interface ShellPrincipal {
  readonly user: { readonly id: string; readonly displayName: string }
  readonly workspace: { readonly id: string; readonly slug: string; readonly name: string }
  readonly role: string
  readonly via: "local"
  readonly capabilities: { readonly speech: { readonly stt: boolean; readonly tts: boolean } }
}

const PrincipalContext = createContext<ShellPrincipal | null>(null)

export function usePrincipal(): ShellPrincipal | null {
  return useContext(PrincipalContext)
}

function resolveKeyTargetInfo(target: HTMLElement | null) {
  const stage = target?.closest("[data-zoom-stage]") ?? null
  const targetTag = target?.tagName ?? "BODY"
  return {
    targetTag,
    targetRole: target?.getAttribute("role") ?? null,
    isTextField: isEditableElement(target),
    isInteractive: targetTag === "BUTTON" || targetTag === "A",
    inGrid: Boolean(target?.closest('[role="grid"]')),
    inStage: Boolean(stage),
    stageZoomPercent: Number(stage?.getAttribute("data-zoom-percent") ?? "100"),
  }
}

function useGlobalShortcuts(opts: {
  readonly modalOpen: boolean
  readonly shortcutsEnabled: boolean
  readonly queryInputRef: React.RefObject<HTMLInputElement | null>
  readonly onOpenShortcuts: () => void
  readonly onNavigate: (url: string) => void
}): void {
  const { modalOpen, shortcutsEnabled, queryInputRef, onOpenShortcuts, onNavigate } = opts
  const stateRef = useRef<ShortcutState>(createInitialShortcutState())

  useEffect(() => {
    const applyAction = (e: KeyboardEvent, action: ShortcutAction): void => {
      e.preventDefault()
      if (action.type === "focus-query") queryInputRef.current?.focus()
      else if (action.type === "open-shortcuts") onOpenShortcuts()
      else onNavigate(action.href)
    }

    const onKeyDown = (e: KeyboardEvent): void => {
      const target = e.target instanceof HTMLElement ? e.target : null
      const info = resolveKeyTargetInfo(target)
      const route = routeKey(
        { key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey },
        { ...info, modalOpen, shortcutsEnabled },
      )
      const inGSeq =
        stateRef.current.pendingPrefix === "g" && !e.ctrlKey && !e.metaKey && !e.altKey
      if (route !== "global" && !inGSeq) return

      const transition = reduceShortcutKey(stateRef.current, {
        key: e.key,
        nowMs: Date.now(),
        enabled: shortcutsEnabled,
        inTextField: info.isTextField,
        modalOpen,
      })
      stateRef.current = transition.state
      if (transition.action) applyAction(e, transition.action)
    }

    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
    }
  }, [modalOpen, shortcutsEnabled, queryInputRef, onOpenShortcuts, onNavigate])
}

function AppShellInner({ children }: { readonly children: ReactNode }) {
  const router = useRouter()
  const pathname = usePathname() || "/"
  const slots = useSlots()
  const { hasOpenModal } = useDialogStack()
  const [shortcutsEnabled] = useShortcutsEnabled()
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const queryInputRef = useRef<HTMLInputElement | null>(null)
  const prevPathnameRef = useRef<string>(pathname)

  const navigate = useCallback(
    (url: string) => {
      router.push(url)
    },
    [router],
  )

  const openShortcuts = useCallback(() => {
    setShortcutsOpen(true)
  }, [])

  useEffect(() => {
    if (prevPathnameRef.current === pathname) return
    prevPathnameRef.current = pathname
    const h1 = document.querySelector("main h1")
    if (h1 instanceof HTMLElement) {
      if (!h1.hasAttribute("tabindex")) h1.setAttribute("tabindex", "-1")
      h1.focus()
    }
  }, [pathname])

  useGlobalShortcuts({
    modalOpen: hasOpenModal || shortcutsOpen,
    shortcutsEnabled,
    queryInputRef,
    onOpenShortcuts: openShortcuts,
    onNavigate: navigate,
  })

  return (
    <div className="min-h-screen bg-canvas text-ink">
      <SkipLink hasResultsGrid={pathname === "/" && Boolean(slots.resultsFocus)} />
      <TopBar
        queryInputRef={queryInputRef}
        showQueryBox={pathname !== "/"}
        onOpenShortcuts={openShortcuts}
        onNavigate={navigate}
      />
      <main id="main" tabIndex={-1} className="mx-auto w-full max-w-[1440px] px-4 py-6 focus:outline-none md:px-8">
        {children}
      </main>
      <ShortcutSheet
        open={shortcutsOpen}
        onClose={() => {
          setShortcutsOpen(false)
        }}
      />
      {slots.overlays.map((overlay) => (
        <div key={overlay.id}>{overlay.render()}</div>
      ))}
    </div>
  )
}

export function AppShell({
  principal,
  children,
}: {
  readonly principal: ShellPrincipal
  readonly children: ReactNode
}) {
  return (
    <PrincipalContext.Provider value={principal}>
      <SlotsContext.Provider value={SHELL_SLOTS}>
        <DialogStackProvider>
          <ToastProvider>
            <AppShellInner>{children}</AppShellInner>
          </ToastProvider>
        </DialogStackProvider>
      </SlotsContext.Provider>
    </PrincipalContext.Provider>
  )
}
