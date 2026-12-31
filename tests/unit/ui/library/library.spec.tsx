import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { createApiClient } from "../../../../ui/api/client"
import { listLibraryDocuments, type DocumentSummary } from "../../../../ui/documents/api"
import { LibraryPageClient } from "../../../../ui/library/LibraryPageClient"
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

function findRowByText(testId: string, text: string): HTMLElement {
  const row = screen.getAllByTestId(testId).find((el) => el.textContent?.includes(text))
  if (!row) throw new Error(`Expected ${testId} containing "${text}"`)
  return row
}

const DOC_READY: DocumentSummary = {
  id: "doc_01TESTLIB0000000000000001",
  sourceId: "src_01TESTSRC0000000000000001",
  locator: "reports/fsr-2025.pdf",
  title: "Financial Stability Report 2025",
  publisherId: "pub_01",
  publisherName: "Federal Reserve",
  seriesId: "pser_01",
  seriesName: "Financial Stability Report",
  editionId: "edn_01",
  editionLabel: "Nov 2025",
  editionPeriod: "2025-11",
  publishedVersionId: "dv_01TESTVER0000000000000001",
  itemCount: 4,
  displayState: "ready",
  estimate: null,
  createdAt: "2026-12-20T00:00:00.000Z",
  deletedAt: null,
  purgeAt: null,
}

const DOC_WAITING: DocumentSummary = {
  id: "doc_01TESTLIB0000000000000002",
  sourceId: "src_01TESTSRC0000000000000001",
  locator: "reports/credit-outlook.pdf",
  title: "Credit Outlook Draft",
  publisherId: null,
  publisherName: null,
  seriesId: null,
  seriesName: null,
  editionId: null,
  editionLabel: null,
  editionPeriod: null,
  publishedVersionId: null,
  itemCount: 0,
  displayState: "awaiting_start",
  estimate: { pages: 12, calls: 14, costMicrosLow: 120_000, costMicrosHigh: 240_000 },
  createdAt: "2026-12-22T00:00:00.000Z",
  deletedAt: null,
  purgeAt: null,
}

const DOC_TRASHED: DocumentSummary = {
  id: "doc_01TESTLIB0000000000000003",
  sourceId: "src_01TESTSRC0000000000000001",
  locator: "reports/archived-brief.pdf",
  title: "Archived Liquidity Brief",
  publisherId: "pub_01",
  publisherName: "Federal Reserve",
  seriesId: null,
  seriesName: null,
  editionId: null,
  editionLabel: null,
  editionPeriod: null,
  publishedVersionId: "dv_01TESTVER0000000000000003",
  itemCount: 2,
  displayState: "ready",
  estimate: null,
  createdAt: "2026-12-10T00:00:00.000Z",
  deletedAt: "2026-12-24T12:00:00.000Z",
  purgeAt: "2027-01-23T12:00:00.000Z",
}

interface MockStore {
  readonly active: DocumentSummary[]
  readonly trash: DocumentSummary[]
  readonly requests: { readonly method: string; readonly url: string }[]
  readonly startedVersionIds: string[]
  readonly expireSet: ReadonlySet<string>
}

function replaceAll<T>(arr: T[], next: readonly T[]): void {
  arr.splice(0, arr.length, ...next)
}

function handlePatchDocument(store: MockStore, docId: string, bodyText: string): Response {
  const body = JSON.parse(bodyText) as { readonly title?: string }
  const found = store.active.find((d) => d.id === docId)
  if (!found) return jsonResponse({}, 404)
  const updated = { ...found, title: body.title ?? found.title }
  replaceAll(store.active, store.active.map((d) => (d.id === docId ? updated : d)))
  return jsonResponse(updated, 200, { ETag: '"etag-2"' })
}

function handleDeleteDocument(store: MockStore, docId: string): Response {
  const found = store.active.find((d) => d.id === docId)
  if (!found) return jsonResponse({}, 404)
  const trashed: DocumentSummary = {
    ...found,
    deletedAt: "2026-12-30T12:00:00.000Z",
    purgeAt: "2027-01-29T12:00:00.000Z",
  }
  replaceAll(store.active, store.active.filter((d) => d.id !== docId))
  store.trash.unshift(trashed)
  return jsonResponse({ documentId: found.id, deletedAt: trashed.deletedAt, purgeAt: trashed.purgeAt, purgeJobId: null }, 202)
}

function handleDocumentRoute(store: MockStore, req: { readonly docId: string; readonly method: string; readonly bodyText: string }): Response | null {
  if (req.method === "GET") {
    const found = store.active.find((d) => d.id === req.docId)
    return found ? jsonResponse(found, 200, { ETag: '"etag-1"' }) : jsonResponse({}, 404)
  }
  if (req.method === "PATCH") return handlePatchDocument(store, req.docId, req.bodyText)
  if (req.method === "DELETE") return handleDeleteDocument(store, req.docId)
  return null
}

function handleRestoreRoute(store: MockStore, docId: string): Response {
  if (store.expireSet.has(docId)) {
    return new Response(
      JSON.stringify({
        type: "about:blank",
        title: "Cannot restore document",
        status: 409,
        code: "conflict",
        detail: "Trash window has expired",
        requestId: "req-expired-409",
      }),
      { status: 409, headers: { "Content-Type": "application/problem+json", "X-Request-Id": "req-expired-409" } },
    )
  }
  const found = store.trash.find((d) => d.id === docId)
  if (!found) return jsonResponse({}, 404)
  const restored: DocumentSummary = { ...found, deletedAt: null, purgeAt: null }
  replaceAll(store.trash, store.trash.filter((d) => d.id !== docId))
  store.active.unshift(restored)
  return jsonResponse({ documentId: docId, publishedVersionId: found.publishedVersionId, enqueuedJobIds: ["job_idx_1"] }, 200)
}

function handleVersionRoute(store: MockStore, url: string, method: string): Response | null {
  const versionsMatch = /^\/v1\/documents\/([^/?]+)\/versions$/.exec(url)
  if (versionsMatch && method === "GET") {
    return jsonResponse({
      data: [
        {
          id: `dv_for_${versionsMatch[1]}`,
          documentId: versionsMatch[1],
          versionNo: 1,
          state: versionsMatch[1] === DOC_WAITING.id ? "received" : "published",
          pageCount: 12,
          sizeBytes: 2048,
          createdAt: "2026-12-20T00:00:00.000Z",
          publishedAt: "2026-12-20T00:05:00.000Z",
        },
      ],
    })
  }
  const startMatch = /^\/v1\/documents\/([^/?]+)\/versions\/([^/?]+)\/start$/.exec(url)
  if (startMatch && method === "POST") {
    store.startedVersionIds.push(startMatch[2])
    replaceAll(
      store.active,
      store.active.map((d) => (d.id === startMatch[1] ? { ...d, displayState: "queued", estimate: null } : d)),
    )
    return jsonResponse({ documentId: startMatch[1], versionId: startMatch[2], jobId: "job_start_1", state: "queued" }, 202)
  }
  return null
}

function dispatchGetCollection(store: MockStore, url: string): Response | null {
  if (url === "/v1/library") return jsonResponse({ data: store.active })
  if (url === "/v1/library?trash=true") return jsonResponse({ data: store.trash })
  if (url === "/v1/jobs?limit=100") return jsonResponse({ data: [] })
  return null
}

function dispatchMockRequest(store: MockStore, url: string, init?: RequestInit): Response {
  const method = init?.method ?? "GET"
  const bodyText = typeof init?.body === "string" ? init.body : "{}"
  const colRes = method === "GET" ? dispatchGetCollection(store, url) : null
  if (colRes) return colRes

  const restoreMatch = /^\/v1\/documents\/([^/?]+):restore$/.exec(url)
  if (restoreMatch && method === "POST") return handleRestoreRoute(store, restoreMatch[1])

  const versionRes = handleVersionRoute(store, url, method)
  if (versionRes) return versionRes

  const docMatch = /^\/v1\/documents\/([^/?:]+)$/.exec(url)
  const docRes = docMatch ? handleDocumentRoute(store, { docId: docMatch[1], method, bodyText }) : null
  return docRes ?? jsonResponse({}, 404)
}

function createLibraryMockServer(options: { readonly expireRestoreIds?: readonly string[] } = {}) {
  const state: MockStore = {
    active: [DOC_READY, DOC_WAITING],
    trash: [DOC_TRASHED],
    requests: [],
    startedVersionIds: [],
    expireSet: new Set(options.expireRestoreIds ?? []),
  }

  const fetchImpl: typeof fetch = (input, init) => {
    const url = requestUrl(input)
    state.requests.push({ method: init?.method ?? "GET", url })
    return Promise.resolve(dispatchMockRequest(state, url, init))
  }

  return { client: createApiClient({ fetchImpl }), state }
}

describe("Library page and Trash restore UI", () => {
  it("listLibraryDocuments calls /v1/library for active docs and /v1/library?trash=true for trashed docs", async () => {
    const mock = createLibraryMockServer()
    const active = await listLibraryDocuments({}, mock.client)
    const trashed = await listLibraryDocuments({ trash: true }, mock.client)

    expect(active.map((d) => d.id)).toEqual([DOC_READY.id, DOC_WAITING.id])
    expect(trashed.map((d) => d.id)).toEqual([DOC_TRASHED.id])
    expect(mock.state.requests).toEqual([
      { method: "GET", url: "/v1/library" },
      { method: "GET", url: "/v1/library?trash=true" },
    ])
  })

  it("renders counts, scoped results links, metadata editing, processing actions, trash without purge, restore and return to active list", async () => {
    const mock = createLibraryMockServer()
    render(
      <DialogStackProvider>
        <ToastProvider>
          <LibraryPageClient client={mock.client} />
        </ToastProvider>
      </DialogStackProvider>,
    )

    await screen.findByText("Financial Stability Report 2025")
    expect(screen.getByTestId("library-counts").textContent).toContain("2 active documents")
    expect(screen.getByTestId("library-counts").textContent).toContain("4 charts & tables")
    expect(screen.getByTestId("library-counts").textContent).toContain("1 in trash")

    const readyRow = findRowByText("library-document-row", "Financial Stability Report 2025")
    expect(within(readyRow).getByRole("link", { name: "View results" }).getAttribute("href")).toBe(
      `/?doc=${DOC_READY.id}`,
    )
    expect(within(readyRow).getByTestId("library-doc-item-count").textContent).toContain("4")

    // Never expose any permanent purge button
    expect(screen.queryByRole("button", { name: /purge|delete permanently/i })).toBeNull()

    // Processing action: Start awaiting_start document
    const waitingRow = findRowByText("library-document-row", "Credit Outlook Draft")
    fireEvent.click(within(waitingRow).getByRole("button", { name: "Start" }))
    await waitFor(() => {
      expect(mock.state.startedVersionIds).toEqual([`dv_for_${DOC_WAITING.id}`])
    })

    // Metadata editing via Edit details
    fireEvent.click(within(readyRow).getByRole("button", { name: "Edit details" }))
    const dialog = screen.getByTestId("edit-details-dialog")
    const titleInput = await within(dialog).findByLabelText<HTMLInputElement>("Title")
    fireEvent.change(titleInput, { target: { value: "Financial Stability Report (Edited)" } })
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }))
    await screen.findByText("Financial Stability Report (Edited)")

    // Move to trash uses DELETE without ?purge=true
    const editedRow = findRowByText("library-document-row", "Financial Stability Report (Edited)")
    fireEvent.click(within(editedRow).getByRole("button", { name: "Move to trash" }))
    await waitFor(() => {
      expect(screen.getByTestId("library-counts").textContent).toContain("1 active document")
      expect(screen.getByTestId("library-counts").textContent).toContain("2 in trash")
    })
    expect(mock.state.requests.some((r) => r.url.includes("purge=true"))).toBe(false)

    // Switch to Trash tab, restore the document, and return to active list
    fireEvent.click(screen.getByRole("tab", { name: /Trash/ }))
    await screen.findByText("Financial Stability Report (Edited)")
    expect(screen.queryByRole("button", { name: /purge|delete permanently/i })).toBeNull()

    const targetTrashRow = findRowByText("trash-document-row", "Financial Stability Report (Edited)")
    fireEvent.click(within(targetTrashRow).getByRole("button", { name: "Restore" }))

    await waitFor(() => {
      expect(screen.getByTestId("library-counts").textContent).toContain("2 active documents")
      expect(screen.getByTestId("library-counts").textContent).toContain("1 in trash")
    })

    // Return to active list button switches back cleanly
    fireEvent.click(screen.getByRole("button", { name: "Back to active library" }))
    await screen.findByText("Financial Stability Report (Edited)")
  })

  it("shows a visible explanation on HTTP 409 expired restore while keeping the trash record unchanged and never purging", async () => {
    const mock = createLibraryMockServer({ expireRestoreIds: [DOC_TRASHED.id] })
    render(
      <DialogStackProvider>
        <ToastProvider>
          <LibraryPageClient client={mock.client} initialTab="trash" />
        </ToastProvider>
      </DialogStackProvider>,
    )

    const row = await screen.findByTestId("trash-document-row")
    expect(row.textContent).toContain("Archived Liquidity Brief")

    fireEvent.click(within(row).getByRole("button", { name: "Restore" }))

    const errBanner = await screen.findByTestId("trash-restore-error")
    expect(errBanner.getAttribute("role")).toBe("alert")
    expect(errBanner.textContent).toMatch(/trash window has expired/i)

    // Trash record remains unchanged and zero purge requests occurred
    expect(screen.getAllByTestId("trash-document-row")).toHaveLength(1)
    expect(screen.getByText("Archived Liquidity Brief")).toBeTruthy()
    expect(mock.state.trash.map((d) => d.id)).toEqual([DOC_TRASHED.id])
    expect(mock.state.requests.some((r) => r.url.includes("purge=true"))).toBe(false)
  })
})
