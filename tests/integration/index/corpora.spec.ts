import { describe, expect, it } from "vitest"

import { createFakeSearchIndex, createFakeSearchBackend } from "../../../core/adapters/search-fake"
import type { Id } from "../../../core/domain/ids"

const WS_A = "ws_01J00000000000000000000001" as Id<"ws">
const DOC_1 = "doc_01J00000000000000000000001" as Id<"doc">
const DV_1 = "dv_01J00000000000000000000001" as Id<"dv">
const ITM_1 = "itm_01J00000000000000000000001" as Id<"itm">
const ITV_1 = "itv_01J00000000000000000000001" as Id<"itv">
const ITV_2 = "itv_01J00000000000000000000002" as Id<"itv">

describe("multi-corpus isolation on shared backend", () => {
  it("AC-39: a full reindex of one corpus leaves the other's rows in a shared fake backend untouched", async () => {
    const sharedState = createFakeSearchBackend()
    const corpus1Gen1 = createFakeSearchIndex({
      corpusId: "cor_01J00000000000000000000001",
      generation: 1,
      dims: 4,
      modelFingerprint: "fp-v1",
      sharedState,
    })
    const corpus2Gen1 = createFakeSearchIndex({
      corpusId: "cor_01J00000000000000000000002",
      generation: 1,
      dims: 4,
      modelFingerprint: "fp-v1",
      sharedState,
    })
    await corpus1Gen1.ensure()
    await corpus2Gen1.ensure()

    // Overlapping local ids across both corpora
    await corpus1Gen1.upsert([
      {
        docId: ITV_1,
        workspaceId: WS_A,
        corpusId: corpus1Gen1.info.corpusId,
        documentId: DOC_1,
        documentVersionId: DV_1,
        itemId: ITM_1,
        kind: "chart",
        title: "Corpus One Inflation",
        text: "Corpus One Inflation 4.5%",
        vector: new Float32Array([1, 0, 0, 0]),
      },
    ])
    await corpus2Gen1.upsert([
      {
        docId: ITV_1,
        workspaceId: WS_A,
        corpusId: corpus2Gen1.info.corpusId,
        documentId: DOC_1,
        documentVersionId: DV_1,
        itemId: ITM_1,
        kind: "chart",
        title: "Corpus Two Unemployment",
        text: "Corpus Two Unemployment 3.8%",
        vector: new Float32Array([0, 1, 0, 0]),
      },
    ])

    // Full reindex of corpus 1 into generation 2 and drop generation 1
    const corpus1Gen2 = createFakeSearchIndex({
      corpusId: "cor_01J00000000000000000000001",
      generation: 2,
      dims: 4,
      modelFingerprint: "fp-v1",
      sharedState,
    })
    await corpus1Gen2.ensure()
    await corpus1Gen2.upsert([
      {
        docId: ITV_2,
        workspaceId: WS_A,
        corpusId: corpus1Gen2.info.corpusId,
        documentId: DOC_1,
        documentVersionId: DV_1,
        itemId: ITM_1,
        kind: "table",
        title: "Corpus One Rebuilt",
        text: "Corpus One Rebuilt",
        vector: new Float32Array([1, 0, 0, 0]),
      },
    ])
    await corpus1Gen1.drop({ namespace: corpus1Gen1.info.namespace })

    // Corpus 2 is completely untouched
    const c2Docs = await corpus2Gen1.listDocIds(undefined, 10)
    expect(c2Docs.ids).toEqual([ITV_1])
    const c2Hit = await corpus2Gen1.queryText({
      text: "Unemployment",
      filter: { workspaceId: WS_A },
      limit: 5,
    })
    expect(c2Hit.candidates.map((c) => c.docId)).toEqual([ITV_1])
  })
})
