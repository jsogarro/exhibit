// @vitest-environment jsdom
import { render, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { createApiClient } from "../../../../ui/api/client"
import type { DocumentSummary } from "../../../../ui/documents/api"
import { useLibraryData } from "../../../../ui/library/useLibraryData"
import type { JobSummaryView } from "../../../../ui/sources/api"
import { buildJobBindings } from "../../../../ui/sources/job-tracking-helpers"
import { useSourcesData } from "../../../../ui/sources/useSourcesData"

const DOC: DocumentSummary = {
  id: "doc_01SEARCHABLE",
  sourceId: "src_01",
  locator: "n3-approve-brief.pdf",
  title: "n3-approve-brief.pdf",
  publisherId: null,
  publisherName: null,
  seriesId: null,
  seriesName: null,
  editionId: null,
  editionLabel: null,
  editionPeriod: null,
  publishedVersionId: "dv_01",
  itemCount: 2,
  displayState: "searchable",
  estimate: null,
  createdAt: "2026-12-31T12:00:00.000Z",
  deletedAt: null,
  purgeAt: null,
}

afterEach(() => {
  vi.restoreAllMocks()
})

function SourcesProbe() {
  useSourcesData()
  return null
}

function LibraryProbe({ client }: { readonly client: ReturnType<typeof createApiClient> }) {
  useLibraryData(client)
  return null
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input
  return input instanceof URL ? input.toString() : input.url
}

describe("buildJobBindings and snapshot linearizability during searchable -> ready transition", () => {
  it("prefers an active index.vectors job over a newer or same-timestamp succeeded publish job", () => {
    const jobs: readonly JobSummaryView[] = [
      {
        id: "job_02PUBLISH",
        type: "ingest.publish_version",
        state: "succeeded",
        progress: { documentId: DOC.id, versionId: "dv_01" },
        error: null,
        createdAt: "2026-12-31T12:00:02.000Z",
        updatedAt: "2026-12-31T12:00:02.000Z",
        finishedAt: "2026-12-31T12:00:02.000Z",
      },
      {
        id: "job_03VECTORS",
        type: "index.vectors",
        state: "queued",
        progress: { documentId: DOC.id, versionId: "dv_01" },
        error: null,
        createdAt: "2026-12-31T12:00:02.000Z",
        updatedAt: "2026-12-31T12:00:02.000Z",
        finishedAt: null,
      },
    ]

    const bindings = buildJobBindings([DOC], jobs, {})
    expect(bindings).toEqual([
      {
        documentId: DOC.id,
        jobId: "job_03VECTORS",
        active: true,
      },
    ])
  })

  it("resolves /v1/jobs before requesting /v1/documents and /v1/library so documents cannot lag behind terminal job state", async () => {
    const events: string[] = []
    const pendingJobs: (() => void)[] = []
    const mockFetch = vi.fn((input: RequestInfo | URL) => {
      const url = requestUrl(input)
      if (url.includes("/v1/jobs")) {
        events.push("jobs:start")
        return new Promise<Response>((resolve) => {
          pendingJobs.push(() => {
            events.push("jobs:done")
            resolve(new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } }))
          })
        })
      }
      if (url.includes("/v1/documents")) {
        events.push("documents:start")
      } else if (url.includes("/v1/library")) {
        events.push("library:start")
      }
      return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } }))
    })
    vi.stubGlobal("fetch", mockFetch)

    const srcView = render(<SourcesProbe />)
    await waitFor(() => { expect(events).toContain("jobs:start") })
    expect(events).not.toContain("documents:start")
    pendingJobs.shift()?.()
    await waitFor(() => { expect(events).toContain("documents:start") })
    expect(events.indexOf("jobs:done")).toBeLessThan(events.indexOf("documents:start"))
    srcView.unmount()

    events.length = 0
    pendingJobs.length = 0
    const client = createApiClient({ fetchImpl: mockFetch as typeof fetch })
    const libView = render(<LibraryProbe client={client} />)
    await waitFor(() => { expect(events).toContain("jobs:start") })
    expect(events).not.toContain("library:start")
    pendingJobs.shift()?.()
    await waitFor(() => { expect(events).toContain("library:start") })
    expect(events.indexOf("jobs:done")).toBeLessThan(events.indexOf("library:start"))
    libView.unmount()
  })
})
