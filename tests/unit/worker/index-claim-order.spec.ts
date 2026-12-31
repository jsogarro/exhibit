import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createSqliteJobQueue } from "../../../core/adapters/queue-sqlite"
import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"

function seededEntropy(seed: number): EntropySource {
  let state = seed >>> 0
  return {
    randomBytes(count: number): Uint8Array {
      const out = new Uint8Array(count)
      for (let i = 0; i < count; i += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        out[i] = (state >>> 24) & 0xff
      }
      return out
    },
  }
}

describe("index job claim ordering", () => {
  it("defers claiming index.vectors until queued or leased index.keyword finishes in the same workspace", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-idx-order-"))
    try {
      const clock = { now: () => new Date("2026-12-31T06:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(91))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const store = createSqliteCatalogStore({ dbPath: prep.catalogPath, clock, idGen, role: "worker" })
      const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })
      const scopeA: WorkspaceScope = {
        workspaceId: prep.defaultWorkspaceId,
        actor: { kind: "system", component: "restore" },
        requestId: "req-restore-a",
      }
      const wsB = idGen.next("ws")
      const scopeB: WorkspaceScope = {
        workspaceId: wsB,
        actor: { kind: "system", component: "restore" },
        requestId: "req-restore-b",
      }

      try {
        await store.writer.write((db) => {
          db.prepare("insert into workspace (id, slug, name, created_at) values (?, 'ws-b', 'ws-b', ?)").run(wsB, clock.now().toISOString())
        })

        const kwA = await queue.enqueue(scopeA, { type: "index.keyword", priority: 15, idempotencyKey: "kw:a", payloadJson: "{}" })
        const vecA = await queue.enqueue(scopeA, { type: "index.vectors", priority: 15, idempotencyKey: "vec:a", payloadJson: "{}" })
        const vecB = await queue.enqueue(scopeB, { type: "index.vectors", priority: 15, idempotencyKey: "vec:b", payloadJson: "{}" })

        const types = ["index.keyword", "index.vectors"]

        // First claim takes index.keyword in workspace A (never index.vectors while index.keyword is queued)
        const first = await queue.claim("w1", types, 60_000)
        expect(first?.id).toBe(kwA.job.id)

        // While workspace A's index.keyword is leased, workspace B's index.vectors IS claimable,
        // but workspace A's index.vectors is held back.
        const second = await queue.claim("w1", types, 60_000)
        expect(second?.id).toBe(vecB.job.id)

        const third = await queue.claim("w1", types, 60_000)
        expect(third).toBeNull()

        // Once workspace A's index.keyword completes, workspace A's index.vectors becomes claimable.
        expect(await queue.complete(kwA.job.id, "w1", 1, { indexed: 2 })).toBe(true)
        const fourth = await queue.claim("w1", types, 60_000)
        expect(fourth?.id).toBe(vecA.job.id)
      } finally {
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("scopes index.vectors ordering to the same documentVersionId so unrelated versions are not blocked by delayed keyword retries", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-idx-scope-"))
    try {
      const clock = { now: () => new Date("2026-12-31T06:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(92))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const store = createSqliteCatalogStore({ dbPath: prep.catalogPath, clock, idGen, role: "worker" })
      const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })
      const scope: WorkspaceScope = {
        workspaceId: prep.defaultWorkspaceId,
        actor: { kind: "system", component: "restore" },
        requestId: "req-scope",
      }
      const dvA = idGen.next("dv")
      const dvB = idGen.next("dv")

      try {
        // dvA has a delayed index.keyword retry (runAfter in the future) and a ready index.vectors;
        // dvB has a ready index.vectors in the same workspace.
        await queue.enqueue(scope, {
          type: "index.keyword",
          priority: 15,
          idempotencyKey: `kw:${dvA}`,
          payloadJson: JSON.stringify({ documentVersionId: dvA }),
          runAfter: "2026-12-31T07:00:00.000Z",
        })
        const vecA = await queue.enqueue(scope, {
          type: "index.vectors",
          priority: 15,
          idempotencyKey: `vec:${dvA}`,
          payloadJson: JSON.stringify({ documentVersionId: dvA }),
        })
        const vecB = await queue.enqueue(scope, {
          type: "index.vectors",
          priority: 15,
          idempotencyKey: `vec:${dvB}`,
          payloadJson: JSON.stringify({ documentVersionId: dvB }),
        })

        const types = ["index.keyword", "index.vectors"]
        // dvB's vector job MUST be claimed immediately even while dvA's keyword job is delayed/queued
        const first = await queue.claim("w1", types, 60_000)
        expect(first?.id).toBe(vecB.job.id)
        // dvA's vector job MUST still wait for dvA's keyword job
        const second = await queue.claim("w1", types, 60_000)
        expect(second).toBeNull()
        expect(vecA.job.id).not.toBe(vecB.job.id)
      } finally {
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
