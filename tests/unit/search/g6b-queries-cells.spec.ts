import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { extractCellFiguresFromCatalog, extractKeyFiguresFromCatalog, generateG6bQueries } from "../../../bench/vector/g6b-queries"

// Only the columns the generator reads; the real catalog carries many more.
const SCHEMA = `
  create table document (workspace_id text, id text, deleted_at text);
  create table document_version (workspace_id text, id text, document_id text);
  create table item_version (workspace_id text, id text, document_version_id text, title text, search_text text, status text);
  create table table_cell (workspace_id text, item_version_id text, r integer, c integer, is_header integer, text text, num real);
`

function fixtureCatalog(dir: string): void {
  const db = new BetterSqlite3(path.join(dir, "catalog.db"))
  db.exec(SCHEMA)
  db.exec(`
    insert into document values ('ws', 'doc_1', null), ('ws', 'doc_gone', '2026-12-01');
    insert into document_version values ('ws', 'dv_1', 'doc_1'), ('ws', 'dv_gone', 'doc_gone');
    insert into item_version values
      ('ws', 'itv_kf', 'dv_1', 'Bank Tier 1 Capital Ratio', 'Tier 1 ratio 12.4% on revenue $1,629m after a (15.0) charge', 'live'),
      ('ws', 'itv_tab', 'dv_1', 'Regional Output Table', 'Regional output North South', 'live'),
      ('ws', 'itv_old', 'dv_1', 'Regional Output Table', 'Regional output', 'superseded'),
      ('ws', 'itv_gone', 'dv_gone', 'Deleted Table', 'Deleted', 'live');
    insert into table_cell values
      ('ws', 'itv_tab', 0, 1, 1, 'North', null),
      ('ws', 'itv_tab', 1, 0, 0, 'Output', null),
      ('ws', 'itv_tab', 1, 1, 0, '13.4', 13.4),
      ('ws', 'itv_tab', 1, 2, 0, '1,250', 1250),
      ('ws', 'itv_tab', 2, 1, 0, '(2.5)', -2.5),
      ('ws', 'itv_tab', 2, 2, 0, '7%', 7),
      ('ws', 'itv_old', 1, 1, 0, '99.9', 99.9),
      ('ws', 'itv_gone', 1, 1, 0, '88.8', 88.8);
  `)
  db.close()
}

describe("G6b number-query generator over table cells", () => {
  it("AC-96: the G6b generator makes one number query per ingested key figure and per published table_cell value, deterministic by seed", ({ onTestFinished }) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "g6b-cells-"))
    onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
    fixtureCatalog(dir)

    const figures = extractKeyFiguresFromCatalog(dir)
    expect(figures.map((f) => f.valueText)).toEqual(["12.4%", "$1,629m", "(15.0)"])
    const cells = extractCellFiguresFromCatalog(dir)
    expect(cells.map((c) => [c.itemVersionId, c.valueText])).toEqual([["itv_tab", "13.4"], ["itv_tab", "1,250"], ["itv_tab", "(2.5)"], ["itv_tab", "7%"]])

    const run = generateG6bQueries([...figures, ...cells], 42)
    expect(run).toHaveLength(7)
    expect(generateG6bQueries([...figures, ...cells], 42)).toEqual(run)
    expect(run.filter((q) => q.expectedItemVersionId === "itv_tab").every((q) => q.query.startsWith("Regional Output Table "))).toBe(true)
    // The key-figure-only population is what it was before cells were read.
    expect(generateG6bQueries(figures, 42)).toEqual(generateG6bQueries(extractKeyFiguresFromCatalog(dir), 42))
    expect(generateG6bQueries(figures, 42)).toHaveLength(3)
  })
})
