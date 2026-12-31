import { readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import type { BlobStore } from "../../../core/application/ports/blob"
import { createProjectionService } from "../../../core/application/projection/rebuild"
import type {
  CorrectionRow,
  ProjectionStore,
  ProjectionTx,
  ProjectionVersionTarget,
} from "../../../core/application/publish/store"
import type { Id } from "../../../core/domain/ids"
import type { VersionState } from "../../../core/domain/publish/state-machine"

const fixtures = path.resolve(process.cwd(), "tests/fixtures/canonical")
const manifestJson = readFileSync(path.join(fixtures, "manifest.json"), "utf8")
const pageJson = readFileSync(path.join(fixtures, "chart-page.json"), "utf8")
const manifest = JSON.parse(manifestJson) as { readonly workspaceId: Id<"ws">; readonly documentId: Id<"doc">; readonly documentVersionId: Id<"dv"> }

const MANIFEST_SHA = "f".repeat(64)
const itv = "itv_01J00000000000000000000001" as Id<"itv">

const blobs = {
  get: (_scope: unknown, ref: { readonly sha256: string }) =>
    Promise.resolve(new Blob([ref.sha256 === MANIFEST_SHA ? manifestJson : pageJson]).stream()),
} as unknown as BlobStore

function correction(targetType: CorrectionRow["targetType"], targetKey: string, value: unknown): CorrectionRow {
  return { id: "cor_01J00000000000000000000001", itemVersionId: itv, targetType, targetKey, newValueJson: JSON.stringify(value) }
}

function harness(state: VersionState, corrections: readonly CorrectionRow[]) {
  const itemStatuses: string[] = []
  const fieldWrites: { readonly field: string; readonly value: string | null }[] = []
  const tx = {
    upsertCanonicalPageInPlace: (p: { readonly itemStatus: string }) => { itemStatuses.push(p.itemStatus); return Promise.resolve() },
    linkTableContinuations: () => Promise.resolve(),
    listActiveCorrections: () => Promise.resolve(corrections),
    applyCellCorrection: () => Promise.resolve(true),
    applyObservationCorrection: () => Promise.resolve(true),
    applyItemFieldCorrection: (p: { readonly field: string; readonly value: string | null }) => { fieldWrites.push(p); return Promise.resolve(true) },
    reconcileCorpusStats: () => Promise.resolve(),
  } satisfies ProjectionTx
  const target: ProjectionVersionTarget = { ...manifest, state, manifestSha256: MANIFEST_SHA }
  const store: ProjectionStore = {
    listManifestVersions: () => Promise.resolve([target]),
    unitOfWork: (_ws, fn) => fn(tx),
  }
  const service = createProjectionService({ store, blobs, clock: { now: () => new Date("2026-12-24T12:00:00Z") } })
  return { service, itemStatuses, fieldWrites }
}

describe("projection rebuild item status and correction filtering", () => {
  it("AC-13: rebuilt items carry superseded or staged status from the version state", async () => {
    for (const [state, expected] of [["superseded", "superseded"], ["extracting", "staged"]] as const) {
      const h = harness(state, [])
      await h.service.rebuild()
      expect(new Set(h.itemStatuses)).toEqual(new Set([expected]))
    }
  })

  it("AC-13: malformed cell and observation keys and unknown item fields are not re-applied; item field values unwrap { value }", async () => {
    const h = harness("published", [
      correction("cell", "not-a-cell", { v: 1 }),
      correction("observation", "not-a-series", { y: 1 }),
      correction("item_field", "pdf_sha256", "x"),
      correction("item_field", "title", { value: "Revised title" }),
      correction("item_field", "caption", 42),
    ])
    const result = await h.service.rebuild()
    expect(result.correctionsApplied).toBe(2)
    expect(h.fieldWrites).toEqual([
      { itemVersionId: itv, field: "title", value: "Revised title" },
      { itemVersionId: itv, field: "caption", value: null },
    ])
  })
})
