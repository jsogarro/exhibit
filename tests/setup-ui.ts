import { cleanup } from "@testing-library/react"
import { afterEach } from "vitest"

afterEach(() => {
  cleanup()
})

function polyfillShow(this: HTMLDialogElement): void {
  this.setAttribute("open", "")
}

function polyfillShowModal(this: HTMLDialogElement): void {
  this.setAttribute("open", "")
  this.dataset.modal = "true"
}

function polyfillClose(this: HTMLDialogElement, returnValue?: string): void {
  if (returnValue !== undefined) {
    this.returnValue = returnValue
  }
  this.removeAttribute("open")
  delete this.dataset.modal
  this.dispatchEvent(new Event("close"))
}

// jsdom does not implement HTMLDialogElement show/showModal/close natively.
// Real top-layer modality and inertness are verified in Chromium (UI-21, UI-26, UI-31).
if (typeof HTMLDialogElement !== "undefined") {
  const proto = HTMLDialogElement.prototype
  if (typeof proto.show !== "function") {
    proto.show = polyfillShow
  }
  if (typeof proto.showModal !== "function") {
    proto.showModal = polyfillShowModal
  }
  if (typeof proto.close !== "function") {
    proto.close = polyfillClose
  }
}
