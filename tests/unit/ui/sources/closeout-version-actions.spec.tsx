import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { createApiClient } from "../../../../ui/api/client"
import type { DocumentSummary } from "../../../../ui/documents/api"
import { LibraryPageClient } from "../../../../ui/library/LibraryPageClient"
import { DialogStackProvider } from "../../../../ui/primitives/Dialog"
import { ToastProvider } from "../../../../ui/primitives/Toast"
import type { DocumentVersionSummary } from "../../../../ui/sources/api"
import { VersionList } from "../../../../ui/sources/VersionList"

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.toString()
  return input.url
}

const DOC_BASE: DocumentSummary = {
  id: "doc_01CLOSEOUT000000000000001",
  sourceId: "src_01CLOSEOUT000000000000001",
  locator: "reports/outlook.pdf",
  title: "Outlook 2026",
  publisherId: null,
  publisherName: null,
  seriesId: null,
  seriesName: null,
  editionId: null,
  editionLabel: null,
  editionPeriod: null,
  publishedVersionId: "dv_v1_pub",
  itemCount: 2,
  displayState: "ready",
  estimate: null,
  createdAt: "2026-12-30T00:00:00.000Z",
  deletedAt: null,
  purgeAt: null,
}

const DOC_TRASHED: DocumentSummary = {
  ...DOC_BASE,
  id: "doc_01CLOSEOUT000000000000002",
  locator: "reports/other.pdf",
  title: "Other Trashed Report",
  deletedAt: "2026-12-30T10:00:00.000Z",
  purgeAt: "2027-01-29T10:00:00.000Z",
}

function buildV2RefreshFetchMock(startUrls: string[]): typeof fetch {
  let phase: "v1" | "v2" = "v1"
  const v1Summary: DocumentVersionSummary = {
    id: "dv_v1_pub", documentId: DOC_BASE.id, versionNo: 1, state: "published", pageCount: 2,
    sizeBytes: 1000, createdAt: "2026-12-30T00:00:00.000Z", publishedAt: "2026-12-30T00:01:00.000Z",
  }
  const v2Summary: DocumentVersionSummary = {
    id: "dv_v2_wait", documentId: DOC_BASE.id, versionNo: 2, state: "received", pageCount: 5,
    sizeBytes: 2000, createdAt: "2026-12-31T00:00:00.000Z", publishedAt: null,
  }
  const awaitingDoc: DocumentSummary = {
    ...DOC_BASE,
    displayState: "awaiting_start",
    estimate: { pages: 5, calls: 6, costMicrosLow: 50_000, costMicrosHigh: 150_000 },
  }

  const handleGet = (url: string): Response => {
    if (url.includes("/v1/library?trash=true")) return jsonResponse({ data: phase === "v1" ? [DOC_TRASHED] : [] })
    if (url.includes("/v1/library")) return jsonResponse({ data: [phase === "v1" ? DOC_BASE : awaitingDoc] })
    if (url.includes(`/v1/documents/${DOC_BASE.id}/versions`)) {
      return jsonResponse({ data: phase === "v1" ? [v1Summary] : [v2Summary, v1Summary] })
    }
    return jsonResponse({ data: [] })
  }

  return (input, init) => {
    const url = requestUrl(input)
    if ((init?.method ?? "GET") === "POST") {
      if (url.includes(`/${DOC_TRASHED.id}:restore`)) {
        phase = "v2"
        return Promise.resolve(jsonResponse({ documentId: DOC_TRASHED.id, publishedVersionId: null, enqueuedJobIds: [] }))
      }
      if (url.endsWith("/start")) {
        startUrls.push(url)
        return Promise.resolve(jsonResponse({ documentId: DOC_BASE.id, versionId: "dv_v2_wait", jobId: "job_start_v2", budgetMicros: 200_000, state: "queued" }, 202))
      }
    }
    return Promise.resolve(handleGet(url))
  }
}

describe("closeout version action guards (F1/F2)", () => {
  it("VersionList omits Re-read on received (waiting), staged (paused), and rejected versions, and renders it on published and failed versions", () => {
    const versions: readonly DocumentVersionSummary[] = [
      { id: "dv_wait", documentId: DOC_BASE.id, versionNo: 5, state: "received", pageCount: 3, sizeBytes: 1000, createdAt: "2026-12-31T00:00:00.000Z", publishedAt: null },
      { id: "dv_pause", documentId: DOC_BASE.id, versionNo: 4, state: "staged", pageCount: 3, sizeBytes: 1000, createdAt: "2026-12-30T12:00:00.000Z", publishedAt: null },
      { id: "dv_rej", documentId: DOC_BASE.id, versionNo: 3, state: "rejected", pageCount: 3, sizeBytes: 1000, createdAt: "2026-12-30T00:00:00.000Z", publishedAt: null },
      { id: "dv_fail", documentId: DOC_BASE.id, versionNo: 2, state: "failed", pageCount: 3, sizeBytes: 1000, createdAt: "2026-12-29T00:00:00.000Z", publishedAt: null },
      { id: "dv_pub", documentId: DOC_BASE.id, versionNo: 1, state: "published", pageCount: 3, sizeBytes: 1000, createdAt: "2026-12-28T00:00:00.000Z", publishedAt: "2026-12-28T00:01:00.000Z" },
    ]

    render(
      <ToastProvider>
        <DialogStackProvider>
          <VersionList
            document={DOC_BASE}
            versions={versions}
            loading={false}
            onReread={vi.fn()}
            onRetryPage={vi.fn()}
            onCancel={vi.fn()}
            onDocumentUpdated={vi.fn()}
            onDocumentTrashed={vi.fn()}
            onDocumentRestored={vi.fn()}
          />
        </DialogStackProvider>
      </ToastProvider>,
    )

    const items = screen.getAllByRole("listitem")
    expect(items).toHaveLength(5)
    expect(within(items[0]).queryByRole("button", { name: "Re-read" })).toBeNull()
    expect(within(items[1]).queryByRole("button", { name: "Re-read" })).toBeNull()
    expect(within(items[2]).queryByRole("button", { name: "Re-read" })).toBeNull()
    expect(within(items[3]).getByRole("button", { name: "Re-read" })).toBeTruthy()
    expect(within(items[4]).getByRole("button", { name: "Re-read" })).toBeTruthy()
  })

  it("refreshes versions before Start so a stale cached v1 does not target v1 after v2 arrives", async () => {
    const startUrls: string[] = []
    const client = createApiClient({ fetchImpl: buildV2RefreshFetchMock(startUrls) })
    render(
      <ToastProvider>
        <DialogStackProvider>
          <LibraryPageClient client={client} />
        </DialogStackProvider>
      </ToastProvider>,
    )

    // 1. Expand Details while only v1 exists -> caches v1 in versionsByDoc, then collapse
    const row = await screen.findByTestId("library-document-row")
    fireEvent.click(within(row).getByRole("button", { name: "Details" }))
    await within(row).findByText(/Version 1/)
    fireEvent.click(within(row).getByRole("button", { name: "Hide details" }))

    // 2. Restore a trashed doc to trigger refreshAll() after v2 arrived on server
    fireEvent.click(screen.getByRole("tab", { name: /Trash/ }))
    const restoreBtn = await screen.findByRole("button", { name: "Restore" })
    fireEvent.click(restoreBtn)
    await waitFor(() => { expect(screen.queryByRole("button", { name: "Restore" })).toBeNull() })

    // 3. Switch back to Active; DOC_BASE now displays Start -> must target dv_v2_wait, NOT stale dv_v1_pub
    fireEvent.click(screen.getByRole("tab", { name: /Active/ }))
    const startBtn = await screen.findByRole("button", { name: "Start" })
    fireEvent.click(startBtn)
    await waitFor(() => { expect(startUrls).toHaveLength(1) })
    expect(startUrls[0]).toContain("/versions/dv_v2_wait/start")
  })
})
