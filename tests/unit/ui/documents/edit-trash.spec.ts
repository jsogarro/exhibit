import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import React from "react"
import { describe, expect, it, vi } from "vitest"

import { createApiClient } from "../../../../ui/api/client"
import { EditDetails } from "../../../../ui/documents/EditDetails"
import { MoveToTrash } from "../../../../ui/documents/MoveToTrash"
import { DialogStackProvider } from "../../../../ui/primitives/Dialog"
import { ToastProvider } from "../../../../ui/primitives/Toast"

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  })
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.toString()
  return input.url
}

const SAMPLE_DOC = {
  id: "doc_01TESTDOC0000000000000001",
  sourceId: "src_01TESTSRC0000000000000001",
  locator: "reports/fsr-2025.pdf",
  title: "Initial Stability Report",
  publisherId: "pub_01",
  publisherName: "Federal Reserve",
  seriesId: "pser_01",
  seriesName: "Financial Stability Report",
  editionId: "edn_01",
  editionLabel: "Nov 2025",
  editionPeriod: "2025-11-01",
  publishedVersionId: "dv_01",
  itemCount: 3,
  displayState: "ready",
  estimate: null,
  createdAt: "2026-12-24T00:00:00Z",
  deletedAt: null,
  purgeAt: null,
}

function createMockDocumentsFetch() {
  const patchHeaders: (string | null)[] = []
  const patchBodies: Record<string, unknown>[] = []
  const state = { patchCount: 0, deleteCalled: false, restoreCalled: false }

  const handlePatch = (init?: RequestInit): Response => {
    state.patchCount += 1
    patchHeaders.push(new Headers(init?.headers).get("If-Match"))
    const rawBody = typeof init?.body === "string" ? init.body : "{}"
    patchBodies.push(JSON.parse(rawBody) as Record<string, unknown>)

    if (state.patchCount === 1) {
      return new Response(
        JSON.stringify({
          type: "about:blank", title: "ETag mismatch", status: 412,
          code: "precondition_failed", detail: "Stale ETag", requestId: "req_412",
        }),
        { status: 412, headers: { "Content-Type": "application/problem+json", "X-Request-Id": "req_412" } },
      )
    }
    return jsonResponse({ ...SAMPLE_DOC, title: "Updated Stability Report" }, 200, { ETag: '"etag-v2"' })
  }

  const fetchImpl: typeof fetch = (input, init) => {
    const url = requestUrl(input)
    const method = init?.method ?? "GET"
    if (url === `/v1/documents/${SAMPLE_DOC.id}` && method === "GET") {
      return Promise.resolve(jsonResponse(SAMPLE_DOC, 200, { ETag: '"etag-v1"' }))
    }
    if (url === "/v1/library" && method === "GET") {
      return Promise.resolve(jsonResponse({ data: [SAMPLE_DOC] }, 200))
    }
    if (url === `/v1/documents/${SAMPLE_DOC.id}` && method === "PATCH") {
      return Promise.resolve(handlePatch(init))
    }
    if (url === `/v1/documents/${SAMPLE_DOC.id}` && method === "DELETE") {
      state.deleteCalled = true
      return Promise.resolve(jsonResponse({ documentId: SAMPLE_DOC.id, deletedAt: "2026-12-25T00:00:00Z", purgeAt: "2027-01-24T00:00:00Z", purgeJobId: null }, 202))
    }
    if (url === `/v1/documents/${SAMPLE_DOC.id}:restore` && method === "POST") {
      state.restoreCalled = true
      return Promise.resolve(jsonResponse({ documentId: SAMPLE_DOC.id, publishedVersionId: "dv_01", enqueuedJobIds: [] }, 200))
    }
    return Promise.resolve(jsonResponse({}, 404))
  }

  return { fetchImpl, patchHeaders, patchBodies, state }
}

describe("Shared documents EditDetails and MoveToTrash", () => {
  it("documents: Edit details sends PATCH with If-Match and shows the 412 copy on a stale ETag; Move to trash sends DELETE and Undo restores", async () => {
    const mock = createMockDocumentsFetch()
    const client = createApiClient({ fetchImpl: mock.fetchImpl })
    const onSaved = vi.fn()
    const onTrashed = vi.fn()
    const onRestored = vi.fn()

    const editRender = render(
      React.createElement(
        DialogStackProvider,
        null,
        React.createElement(
          ToastProvider,
          null,
          React.createElement(EditDetails, { open: true, documentId: SAMPLE_DOC.id, client, onClose: vi.fn(), onSaved }),
        ),
      ),
    )

    const titleInput = await screen.findByLabelText<HTMLInputElement>("Title")
    expect(titleInput.value).toBe("Initial Stability Report")

    fireEvent.change(titleInput, { target: { value: "Updated Stability Report" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))

    expect(
      await screen.findByText("This changed in another window. Reload to see the latest version."),
    ).toBeTruthy()
    expect(mock.patchHeaders[0]).toBe('"etag-v1"')
    expect(mock.patchBodies[0]).toMatchObject({ title: "Updated Stability Report" })

    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>("Title").value).toBe("Initial Stability Report")
    })
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Updated Stability Report" } })
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => {
      expect(onSaved).toHaveBeenCalledTimes(1)
    })
    editRender.unmount()

    render(
      React.createElement(
        DialogStackProvider,
        null,
        React.createElement(
          ToastProvider,
          null,
          React.createElement(MoveToTrash, {
            documentId: SAMPLE_DOC.id,
            documentTitle: SAMPLE_DOC.title,
            client,
            onTrashed,
            onRestored,
          }),
        ),
      ),
    )

    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }))
    await waitFor(() => {
      expect(mock.state.deleteCalled).toBe(true)
      expect(onTrashed).toHaveBeenCalledWith(SAMPLE_DOC.id)
    })

    const undoButton = await screen.findByRole("button", { name: "Undo" })
    fireEvent.click(undoButton)
    await waitFor(() => {
      expect(mock.state.restoreCalled).toBe(true)
      expect(onRestored).toHaveBeenCalledWith(SAMPLE_DOC.id)
    })
  })
})
