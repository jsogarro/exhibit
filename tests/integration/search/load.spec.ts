import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { createSqliteSearchIndex } from "../../../core/adapters/search-sqlite"
import type { Id } from "../../../core/domain/ids"

const CORPUS = "cor_01J00000000000000000000001"
const WS_A = "ws_01J00000000000000000000001" as Id<"ws">
const DOC_1 = "doc_01J00000000000000000000001" as Id<"doc">
const DV_1 = "dv_01J00000000000000000000001" as Id<"dv">
const ITM_1 = "itm_01J00000000000000000000001" as Id<"itm">
const ITV_1 = "itv_01J00000000000000000000001" as Id<"itv">

describe("worker-thread vector arm isolation", () => {
  it("AC-40: a keyword search returns while the vector arm is blocked in its worker thread", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-worker-load-"))
    const latch = new SharedArrayBuffer(4)
    const latchView = new Int32Array(latch)
    // Latch value 0 -> worker thread blocks in Atomics.wait until main thread sets it to 1
    Atomics.store(latchView, 0, 0)

    const idx = createSqliteSearchIndex({
      dbPath: path.join(dir, "index.db"),
      corpusId: CORPUS,
      generation: 1,
      dims: 4,
      modelFingerprint: "fp-v1",
      useWorkerThread: true,
      vectorWorkerLatchForTest: latch,
      vectorTimeoutMs: 10_000,
    })

    try {
      await idx.ensure()
      await idx.upsert([
        {
          docId: ITV_1,
          workspaceId: WS_A,
          corpusId: CORPUS,
          documentId: DOC_1,
          documentVersionId: DV_1,
          itemId: ITM_1,
          kind: "chart",
          title: "Sovereign Debt Ratio",
          text: "Sovereign debt ratio 94.2%",
          vector: new Float32Array([1, 0, 0, 0]),
        },
      ])

      let vectorResolved = false
      const vectorPromise = idx
        .queryVector({
          vector: new Float32Array([1, 0, 0, 0]),
          arm: "vector",
          filter: { workspaceId: WS_A },
          limit: 5,
        })
        .then((res) => {
          vectorResolved = true
          return res
        })

      // Give the worker thread a moment to enter Atomics.wait
      await new Promise((r) => setTimeout(r, 100))
      expect(vectorResolved).toBe(false)

      // Keyword search completes on main thread BEFORE latch is released!
      const kwRes = await idx.queryText({
        text: "sovereign debt",
        filter: { workspaceId: WS_A },
        limit: 5,
      })
      expect(kwRes.candidates.map((c) => c.docId)).toEqual([ITV_1])
      expect(vectorResolved).toBe(false)

      // Release the worker latch and verify vector search finishes cleanly
      Atomics.store(latchView, 0, 1)
      Atomics.notify(latchView, 0)

      const vecRes = await vectorPromise
      expect(vecRes.candidates.map((c) => c.docId)).toEqual([ITV_1])
    } finally {
      Atomics.store(latchView, 0, 1)
      Atomics.notify(latchView, 0)
      await idx.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
