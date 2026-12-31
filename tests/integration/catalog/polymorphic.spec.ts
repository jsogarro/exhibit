import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"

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

describe("polymorphic subject deletion checks", () => {
  it("AC-9: deleting a parent of a polymorphic subject runs the service check", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-poly-"))
    try {
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(23))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const store = createSqliteCatalogStore({ dbPath: prep.catalogPath, clock, idGen })
      const db = new BetterSqlite3(prep.catalogPath)

      try {
        const scope: WorkspaceScope = {
          workspaceId: prep.defaultWorkspaceId,
          actor: { kind: "user", userId: prep.localUserId },
          requestId: "req-poly",
        }
        const ws = prep.defaultWorkspaceId
        const user = prep.localUserId
        const now = clock.now().toISOString()

        // Seed parent item + dashboard + tile + comment + export + schedule + usage_limit
        const src = await store.unitOfWork(scope, (tx) =>
          tx.sources.create(scope, { kind: "upload", name: "S", configJson: "{}" }),
        )
        const doc = await store.unitOfWork(scope, (tx) =>
          tx.documents.upsertByLocator(scope, { sourceId: src.id, locator: "a.pdf", title: "A" }),
        )
        const item = await store.unitOfWork(scope, (tx) =>
          tx.items.create(scope, { documentId: doc.id, kind: "chart" }),
        )

        const expId = idGen.next("exp")
        db.prepare(
          `insert into export (workspace_id, id, subject_type, subject_id, format, state, created_by, created_at)
           values (?, ?, 'item', ?, 'csv', 'ready', ?, ?)`,
        ).run(ws, expId, item.id, user, now)

        const cmtId = idGen.next("cmt")
        db.prepare(
          `insert into comment (workspace_id, id, target_type, target_id, anchor_json, author_id, body, created_at)
           values (?, ?, 'item', ?, '{"page":1}', ?, 'nice chart', ?)`,
        ).run(ws, cmtId, item.id, user, now)

        const schId = idGen.next("sch")
        db.prepare(
          `insert into schedule (workspace_id, id, kind, subject_id, spec, enabled)
           values (?, ?, 'item', ?, 'daily@09:00', 1)`,
        ).run(ws, schId, item.id)

        const dashId = idGen.next("dash")
        const dbvId = idGen.next("dbv")
        db.prepare("insert into dashboard (workspace_id, id, title, owner_id, created_at) values (?, ?, 'D', ?, ?)").run(
          ws,
          dashId,
          user,
          now,
        )
        db.prepare(
          `insert into dashboard_version (workspace_id, id, dashboard_id, version_no, origin, definition_json, created_at)
           values (?, ?, ?, 1, 'prompt', '{}', ?)`,
        ).run(ws, dbvId, dashId, now)
        db.prepare(
          `insert into dashboard_tile (workspace_id, dashboard_version_id, tile_id, kind, binding_type, binding_id, x, y, w, h, overrides_json)
           values (?, ?, 't1', 'chart', 'item', ?, 0, 0, 6, 4, '{}')`,
        ).run(ws, dbvId, item.id)

        // usage_limit scoped to user
        db.prepare(
          `insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode)
           values (?, 'user', ?, 'day', 1000000, 'block')`,
        ).run(ws, user)

        // Delete parent item via CatalogStore polymorphic deletion check
        await store.unitOfWork(scope, async (tx) => {
          await tx.polymorphic.onParentDeleted(scope, { entityType: "item", entityId: item.id })
        })

        // export marked source_deleted
        const expRow = db.prepare("select state from export where workspace_id = ? and id = ?").get(ws, expId) as {
          state: string
        }
        expect(expRow.state).toBe("source_deleted")

        // comment keeps body (user content) but loses anchor
        const cmtRow = db
          .prepare("select body, anchor_json from comment where workspace_id = ? and id = ?")
          .get(ws, cmtId) as { body: string; anchor_json: string | null }
        expect(cmtRow.body).toBe("nice chart")
        expect(cmtRow.anchor_json).toBeNull()

        // schedule deleted
        expect(db.prepare("select id from schedule where workspace_id = ? and id = ?").get(ws, schId)).toBeUndefined()

        // dashboard_tile binding marked inaccessible
        const tileRow = db
          .prepare("select overrides_json from dashboard_tile where workspace_id = ? and dashboard_version_id = ? and tile_id = 't1'")
          .get(ws, dbvId) as { overrides_json: string }
        expect(JSON.parse(tileRow.overrides_json)).toMatchObject({ bindingState: "inaccessible" })

        // Deleting a user scope removes usage_limit rows for that scope
        await store.unitOfWork(scope, async (tx) => {
          await tx.polymorphic.onParentDeleted(scope, { entityType: "user", entityId: user })
        })
        expect(
          db.prepare("select * from usage_limit where workspace_id = ? and scope = 'user' and scope_id = ?").get(ws, user),
        ).toBeUndefined()
      } finally {
        db.close()
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
