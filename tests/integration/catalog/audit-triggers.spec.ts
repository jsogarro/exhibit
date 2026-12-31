import { readFileSync } from "node:fs"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

const INIT_SQL_PATH = path.join(process.cwd(), "migrations/0001_init.sql")

describe("audit_event and audit_prune_mark triggers", () => {
  it("AC-17: update on audit_event aborts and a delete above the prune mark aborts", () => {
    const db = new BetterSqlite3(":memory:")
    db.pragma("foreign_keys = ON")
    db.exec(readFileSync(INIT_SQL_PATH, "utf8"))

    try {
      const now = "2026-12-24T12:00:00.000Z"
      const ws1 = "ws_01ARZ3NDEKTSV4RRFFQ69G5FA1"
      const ws2 = "ws_01ARZ3NDEKTSV4RRFFQ69G5FA2"

      db.prepare("insert into workspace (id, slug, name, created_at) values (?, 'w1', 'W1', ?)").run(ws1, now)
      db.prepare("insert into workspace (id, slug, name, created_at) values (?, 'w2', 'W2', ?)").run(ws2, now)
      // ws1 gets prune mark 0; ws2 intentionally has NO prune mark row
      db.prepare("insert into audit_prune_mark (workspace_id, before_seq) values (?, 0)").run(ws1)

      const ins = db.prepare(
        `insert into audit_event (workspace_id, seq, id, at, actor_type, actor_id, action, outcome, details_json)
         values (?, ?, ?, ?, 'system', 'test', 'doc.create', 'ok', '{}')`,
      )
      ins.run(ws1, 1, "aud_01ARZ3NDEKTSV4RRFFQ69G5FA1", now)
      ins.run(ws1, 2, "aud_01ARZ3NDEKTSV4RRFFQ69G5FA2", now)
      ins.run(ws2, 1, "aud_01ARZ3NDEKTSV4RRFFQ69G5FA3", now)

      expect(() =>
        db.prepare("update audit_event set action = 'tampered' where workspace_id = ? and seq = 1").run(ws1),
      ).toThrow(/append-only/i)

      // Delete on new workspace (mark 0) aborts
      expect(() =>
        db.prepare("delete from audit_event where workspace_id = ? and seq = 1").run(ws1),
      ).toThrow(/prune mark/i)

      // Delete when mark row is missing (ws2) aborts
      expect(() =>
        db.prepare("delete from audit_event where workspace_id = ? and seq = 1").run(ws2),
      ).toThrow(/prune mark/i)

      // Advancing mark to 1 allows deleting seq 1, still aborts seq 2
      db.prepare("update audit_prune_mark set before_seq = 1 where workspace_id = ?").run(ws1)
      db.prepare("delete from audit_event where workspace_id = ? and seq = 1").run(ws1)
      expect(() =>
        db.prepare("delete from audit_event where workspace_id = ? and seq = 2").run(ws1),
      ).toThrow(/prune mark/i)

      // Lowering mark aborts
      expect(() =>
        db.prepare("update audit_prune_mark set before_seq = 0 where workspace_id = ?").run(ws1),
      ).toThrow(/decrease/i)

      // Deleting mark row aborts
      expect(() =>
        db.prepare("delete from audit_prune_mark where workspace_id = ?").run(ws1),
      ).toThrow(/deleted/i)
    } finally {
      db.close()
    }
  })
})
