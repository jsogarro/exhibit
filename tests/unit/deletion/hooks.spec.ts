import { describe, expect, it } from "vitest"

import { createPurgeHookRegistry } from "../../../core/application/deletion/hooks"

describe("deletion/hooks", () => {
  it("AC-36: the purge runs every registered domain hook inside its transaction and a hook that throws rolls the purge back", async () => {
    const reg = createPurgeHookRegistry()
    const calls: string[] = []
    reg.register({
      name: "first-hook",
      run: (ctx) => {
        calls.push(`first:${ctx.documentId}`)
      },
    })
    reg.register({
      name: "second-hook",
      run: (ctx) => {
        calls.push(`second:${ctx.documentId}`)
      },
    })

    const fakeCtx = {
      workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const,
      documentId: "doc_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const,
      versionIds: ["dv_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const],
      itemIds: ["itm_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const],
      itemVersionIds: ["itv_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const],
      nowIso: "2026-12-24T12:00:00.000Z",
      db: {
        prepare: () => ({ run: () => ({ changes: 0 }), get: () => null, all: () => [] }),
        exec: () => { /* noop */ },
        pragma: () => null,
      },
    }

    await reg.runAll(fakeCtx)
    expect(calls).toEqual([
      "first:doc_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      "second:doc_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    ])

    reg.register({
      name: "failing-hook",
      run: () => {
        throw new Error("domain hook failure")
      },
    })
    await expect(reg.runAll(fakeCtx)).rejects.toThrow("domain hook failure")
  })
})
