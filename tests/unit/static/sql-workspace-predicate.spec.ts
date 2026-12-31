import * as path from "node:path"

import { describe, expect, it } from "vitest"

import {
  checkSqlSourceText,
  checkSqlWorkspacePredicates,
} from "../../../scripts/check-sql-workspace-predicates"

describe("static/sql-workspace-predicate", () => {
  it("AC-52: SQL on a tenant table without a workspace_id predicate fails", () => {
    // Planted positive controls MUST fail
    const badSelect = `db.prepare("select id, title from document where id = ?").get(id)`
    expect(checkSqlSourceText("planted-select.ts", badSelect).length).toBeGreaterThan(0)

    const badDelete = `db.prepare("delete from item_version where document_version_id = ?").run(dvId)`
    expect(checkSqlSourceText("planted-delete.ts", badDelete).length).toBeGreaterThan(0)

    const badUpdate = `db.prepare("update job set state = 'canceled' where id = ?").run(jobId)`
    expect(checkSqlSourceText("planted-update.ts", badUpdate).length).toBeGreaterThan(0)

    // Scoped queries MUST pass
    const goodSelect = `db.prepare("select id, title from document where workspace_id = ? and id = ?").get(wsId, id)`
    expect(checkSqlSourceText("good-select.ts", goodSelect)).toEqual([])

    // Global (non-tenant) tables MUST pass
    const globalSelect = `db.prepare("select corpus_id from corpus where singleton = 1").get()`
    expect(checkSqlSourceText("global-select.ts", globalSelect)).toEqual([])

    // Real codebase scan MUST have zero violations
    const repoRoot = path.resolve(process.cwd())
    const violations = checkSqlWorkspacePredicates(repoRoot)
    expect(violations).toEqual([])
  })
})
