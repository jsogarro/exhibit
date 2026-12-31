import { describe, expect, it } from "vitest"

import { hydrateBatchPageContext } from "../../../core/application/index/page-context"
import type { IndexableItemRow } from "../../../core/application/index/types"
import type { BlobStore } from "../../../core/application/ports/blob"
import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import type { Id } from "../../../core/domain/ids"

const WS = "ws_01J00000000000000000000001" as Id<"ws">
const USR = "usr_01J00000000000000000000001" as Id<"usr">
const DOC = "doc_01J00000000000000000000001" as Id<"doc">
const DV = "dv_01J00000000000000000000001" as Id<"dv">
const ITM = "itm_01J00000000000000000000001" as Id<"itm">
const ITV1 = "itv_01J00000000000000000000001" as Id<"itv">
const ITV2 = "itv_01J00000000000000000000002" as Id<"itv">
const SCOPE: WorkspaceScope = { workspaceId: WS, actor: { kind: "user", userId: USR }, requestId: "req-h" }
const SHA_PAGE = "c".repeat(64)

function textStream(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

function makeRow(overrides: Partial<IndexableItemRow> = {}): IndexableItemRow {
  return {
    itemVersionId: ITV1, itemId: ITM, workspaceId: WS, documentId: DOC, documentVersionId: DV,
    kind: "table", title: "T", caption: "", seriesNames: "", axisLabels: "", headers: "", cells: "",
    summary: "s", pageContext: "", searchText: "t", pageTextSha256: SHA_PAGE,
    bbox: { x: 0.05, y: 0.05, w: 0.9, h: 0.2 },
    ...overrides,
  }
}

describe("hydrateBatchPageContext", () => {
  it("caches blob reads per pageTextSha256 across sibling items and verifies blob integrity", async () => {
    const getCalls: { readonly sha256: string; readonly verify?: boolean }[] = []
    const pageText = [
      "Top item alpha 101",
      ...Array.from({ length: 14 }, () => "middle filler text"),
      "Bottom item beta 202",
    ].join("\n")

    const blobs: BlobStore = {
      put: () => Promise.reject(new Error("unused")),
      get: (_scope, ref, opts) => {
        getCalls.push({ sha256: ref.sha256, verify: opts?.verify })
        return Promise.resolve(textStream(pageText))
      },
      exists: () => Promise.resolve(true),
      deleteUnreferenced: () => Promise.resolve({ deleted: 0, kept: 0 }),
    }

    const rows = [
      makeRow({ itemVersionId: ITV1, bbox: { x: 0.05, y: 0.02, w: 0.9, h: 0.1 } }),
      makeRow({ itemVersionId: ITV2, bbox: { x: 0.05, y: 0.85, w: 0.9, h: 0.12 } }),
    ]
    const hydrated = await hydrateBatchPageContext({
      rows,
      scope: SCOPE,
      blobs,
      pageTextCache: new Map(),
    })

    expect(getCalls).toEqual([{ sha256: SHA_PAGE, verify: true }])
    expect(hydrated[0].pageContext).toContain("Top item alpha 101")
    expect(hydrated[0].pageContext).not.toContain("Bottom item beta 202")
    expect(hydrated[1].pageContext).toContain("Bottom item beta 202")
    expect(hydrated[1].pageContext).not.toContain("Top item alpha 101")
  })

  it("rethrows non-missing blob errors such as corruption instead of swallowing them", async () => {
    const corruptErr = Object.assign(new Error("corrupt"), { code: "blob_corrupt" })
    const blobs: BlobStore = {
      put: () => Promise.reject(new Error("unused")),
      get: () => Promise.reject(corruptErr),
      exists: () => Promise.resolve(true),
      deleteUnreferenced: () => Promise.resolve({ deleted: 0, kept: 0 }),
    }

    await expect(
      hydrateBatchPageContext({
        rows: [makeRow()],
        scope: SCOPE,
        blobs,
        pageTextCache: new Map(),
      }),
    ).rejects.toThrow("corrupt")
  })
})
