import { describe, expect, it } from "vitest"

import type { DocumentSummary } from "../../../../ui/documents/api"
import type { JobSummaryView } from "../../../../ui/sources/api"
import { buildJobBindings, extractJobFailureDetail } from "../../../../ui/sources/job-tracking-helpers"

const DOC: DocumentSummary = {
  id: "doc_1",
  sourceId: "src_1",
  locator: "report.pdf",
  title: "Report",
  publisherId: null,
  publisherName: null,
  seriesId: null,
  seriesName: null,
  editionId: null,
  editionLabel: null,
  editionPeriod: null,
  publishedVersionId: null,
  itemCount: 0,
  displayState: "reading",
  estimate: null,
  createdAt: "2026-12-30T00:00:00.000Z",
  deletedAt: null,
  purgeAt: null,
}

describe("Sources job binding and failure detail helpers", () => {
  it("replaces a finished client-bound job with a newer active job and stops marking terminal jobs active", () => {
    const jobs: readonly JobSummaryView[] = [
      {
        id: "job_pub",
        type: "ingest.publish_version",
        state: "queued",
        progress: { documentId: "doc_1", versionId: "dv_1" },
        error: null,
        createdAt: "2026-12-30T00:01:00.000Z",
        updatedAt: "2026-12-30T00:01:00.000Z",
        finishedAt: null,
      },
      {
        id: "job_ext",
        type: "ingest.extract_version",
        state: "succeeded",
        progress: { documentId: "doc_1", versionId: "dv_1" },
        error: null,
        createdAt: "2026-12-30T00:00:10.000Z",
        updatedAt: "2026-12-30T00:00:50.000Z",
        finishedAt: "2026-12-30T00:00:50.000Z",
      },
    ]

    const bindings = buildJobBindings([DOC], jobs, { doc_1: "job_ext" })
    expect(bindings).toEqual([{ documentId: "doc_1", jobId: "job_pub", active: true, warningJobId: "job_ext" }])

    const onlyDone: readonly JobSummaryView[] = [jobs[1]]
    expect(buildJobBindings([DOC], onlyDone, { doc_1: "job_ext" })).toEqual([
      { documentId: "doc_1", jobId: "job_ext", active: false },
    ])
  })

  it("extracts actionable failure guidance from the latest failed or dead job for a document", () => {
    const failedJob: JobSummaryView = {
      id: "job_fail",
      type: "ingest.extract_version",
      state: "failed",
      progress: { documentId: "doc_1", versionId: "dv_1" },
      error: { code: "capability_unavailable", message: "Missing OPENROUTER_API_KEY for the remote model route." },
      createdAt: "2026-12-30T00:00:10.000Z",
      updatedAt: "2026-12-30T00:00:12.000Z",
      finishedAt: "2026-12-30T00:00:12.000Z",
    }
    expect(extractJobFailureDetail([failedJob], "doc_1")).toBe("Missing OPENROUTER_API_KEY for the remote model route.")
    expect(extractJobFailureDetail([failedJob], "doc_other")).toBeUndefined()
  })

  it("keeps the extraction job as warningJobId when a newer publish job finishes for a ready_with_skips document", () => {
    const readyWithSkips: DocumentSummary = { ...DOC, displayState: "ready_with_skips", publishedVersionId: "dv_1" }
    const jobs: readonly JobSummaryView[] = [
      {
        id: "job_pub_done",
        type: "ingest.publish_version",
        state: "succeeded",
        progress: { documentId: "doc_1", versionId: "dv_1" },
        error: null,
        createdAt: "2026-12-30T00:02:00.000Z",
        updatedAt: "2026-12-30T00:02:05.000Z",
        finishedAt: "2026-12-30T00:02:05.000Z",
      },
      {
        id: "job_ext_warn",
        type: "ingest.extract_version",
        state: "succeeded",
        progress: { documentId: "doc_1", versionId: "dv_1" },
        error: null,
        createdAt: "2026-12-30T00:01:00.000Z",
        updatedAt: "2026-12-30T00:01:55.000Z",
        finishedAt: "2026-12-30T00:01:55.000Z",
      },
    ]

    const bindings = buildJobBindings([readyWithSkips], jobs, {})
    expect(bindings).toHaveLength(1)
    expect(bindings[0].active).toBe(false)
    expect(bindings[0].warningJobId).toBe("job_ext_warn")
  })
})
