import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { useState } from "react"
import { describe, expect, it, vi } from "vitest"

import { Dialog, DialogStackProvider } from "../../../../ui/primitives/Dialog"
import { ToastProvider, useToast } from "../../../../ui/primitives/Toast"

function Harness() {
  const [open, setOpen] = useState(false)
  const toast = useToast()

  return (
    <div>
      <button type="button" onClick={() => { setOpen(true) }}>
        Open modal
      </button>
      <button type="button" onClick={() => { toast.show("Saved chart") }}>
        Show toast
      </button>
      <Dialog open={open} onClose={() => { setOpen(false) }} title="Confirm action">
        <button type="button" onClick={() => { toast.show("Inside modal toast") }}>
          Modal toast
        </button>
        <button type="button" onClick={() => { toast.announce("Modal announcement") }}>
          Modal announce
        </button>
        <button type="button" onClick={() => { setOpen(false) }}>
          Close modal
        </button>
      </Dialog>
    </div>
  )
}

describe("Toast and polite live region host placement", () => {
  it("Toast: with a modal dialog open the toast and the live region render inside it, and in the gallery layout otherwise; a toast live when its dialog closes stays visible in the layout host; a dialog's first message is sent one frame after its region mounts", () => {
    const rafCallbacks: FrameRequestCallback[] = []
    const origRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })

    try {
      render(
        <DialogStackProvider>
          <ToastProvider>
            <Harness />
          </ToastProvider>
        </DialogStackProvider>,
      )

      // No modal open -> toast renders in layout host
      const layoutHost = screen.getByTestId("layout-toast-host")
      fireEvent.click(screen.getByRole("button", { name: "Show toast" }))
      expect(within(layoutHost).getByTestId("toast-card").textContent).toContain("Saved chart")
      expect(within(layoutHost).getByRole("status").textContent).toContain("Saved chart")

      // Open modal -> toast host and live region mount inside the modal <dialog>
      fireEvent.click(screen.getByRole("button", { name: "Open modal" }))
      const dialog = screen.getByRole("dialog", { name: "Confirm action" })

      // First message sent in dialog goes one animation frame after mount
      fireEvent.click(within(dialog).getByRole("button", { name: "Modal announce" }))
      const dialogLive = within(dialog).getByTestId("dialog-live-region")
      expect(dialogLive.textContent).toBe("")
      act(() => {
        const queued = rafCallbacks.splice(0)
        for (const cb of queued) cb(16)
      })
      expect(dialogLive.textContent).toContain("Modal announcement")

      // Toast triggered while modal is open renders inside the modal
      fireEvent.click(within(dialog).getByRole("button", { name: "Modal toast" }))
      expect(within(dialog).getByTestId("toast-card").textContent).toContain("Inside modal toast")

      // Close modal -> live toast migrates back to layout host and stays visible
      fireEvent.click(within(dialog).getByRole("button", { name: "Close modal" }))
      const reopenedLayoutHost = screen.getByTestId("layout-toast-host")
      expect(within(reopenedLayoutHost).getByTestId("toast-card").textContent).toContain("Inside modal toast")
    } finally {
      globalThis.requestAnimationFrame = origRaf
    }
  })
})
