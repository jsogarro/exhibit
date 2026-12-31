/* @vitest-environment node */
import { rmSync } from "node:fs"
import * as path from "node:path"
import Sqlite from "better-sqlite3"
import { expect, it } from "vitest"
import { buildSeededRoot } from "../../../ui/server/start"

it("lightbox seed: the dedicated catalog has labelled and estimated values, table cells and a superseded version", async () => {
  const root = await buildSeededRoot(process.cwd(), { seeds: ["lightbox"] })
  const db = new Sqlite(path.join(root, "catalog.db"), { readonly: true })
  try {
    expect(db.prepare("select distinct status from observation order by status").all()).toEqual([{ status: "interpolated" }, { status: "labelled" }])
    expect(db.prepare("select text from table_cell").all()).toEqual([{ text: "4.0" }])
    expect(db.prepare("select id from item_version where status = 'superseded'").all()).toHaveLength(1)
    expect(db.prepare("select id from document where deleted_at is not null").all()).toHaveLength(1)
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
