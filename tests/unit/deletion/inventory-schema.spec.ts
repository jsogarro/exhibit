import { readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { BLOB_REF_COLUMNS, EXEMPT_BLOB_HASH_COLUMNS } from "../../../core/application/blobs/gc"
import {
  BLOB_KIND_INVENTORY,
  TABLE_INVENTORY,
  validatePurgeInventorySchema,
} from "../../../core/application/deletion/inventory"

const INIT_SQL = readFileSync(path.resolve(process.cwd(), "migrations/0001_init.sql"), "utf8")

describe("deletion/inventory-schema", () => {
  it("AC-36: [r7#8a] the schema test fails for a live blob-reference column outside listBlobRefs or without its FK to blob, and for a hash column in neither listBlobRefs nor the exempt list", () => {
    const clean = validatePurgeInventorySchema({
      sql: INIT_SQL,
      tableInventory: TABLE_INVENTORY,
      blobKindInventory: BLOB_KIND_INVENTORY,
      blobRefColumns: BLOB_REF_COLUMNS,
      exemptHashColumns: EXEMPT_BLOB_HASH_COLUMNS,
    })
    expect(clean.ok, clean.errors.join("\n")).toBe(true)

    // 1. Live blob-reference column with FK to blob, but missing from listBlobRefs
    const plantedFkOutsideRefs = `${INIT_SQL}
create table planted_blob_ref (
  workspace_id text not null references workspace (id),
  id text not null,
  extra_sha256 text not null,
  primary key (workspace_id, id),
  foreign key (workspace_id, extra_sha256) references blob (workspace_id, sha256)
);`
    const res1 = validatePurgeInventorySchema({
      sql: plantedFkOutsideRefs,
      tableInventory: { ...TABLE_INVENTORY, planted_blob_ref: "delete" },
      blobKindInventory: BLOB_KIND_INVENTORY,
      blobRefColumns: BLOB_REF_COLUMNS,
      exemptHashColumns: EXEMPT_BLOB_HASH_COLUMNS,
    })
    expect(res1.ok).toBe(false)
    expect(res1.errors.some((e) => e.includes("planted_blob_ref.extra_sha256"))).toBe(true)

    // 2. Column in listBlobRefs without a composite FK to blob(workspace_id, sha256)
    const plantedNoFk = `${INIT_SQL}
create table planted_no_fk (
  workspace_id text not null references workspace (id),
  id text not null,
  loose_sha256 text not null,
  primary key (workspace_id, id)
);`
    const res2 = validatePurgeInventorySchema({
      sql: plantedNoFk,
      tableInventory: { ...TABLE_INVENTORY, planted_no_fk: "delete" },
      blobKindInventory: BLOB_KIND_INVENTORY,
      blobRefColumns: [...BLOB_REF_COLUMNS, { table: "planted_no_fk", column: "loose_sha256" }],
      exemptHashColumns: EXEMPT_BLOB_HASH_COLUMNS,
    })
    expect(res2.ok).toBe(false)
    expect(res2.errors.some((e) => e.includes("planted_no_fk.loose_sha256"))).toBe(true)

    // 3. Hash column in neither listBlobRefs nor EXEMPT_BLOB_HASH_COLUMNS
    const plantedUnlistedHash = `${INIT_SQL}
create table planted_hash (
  workspace_id text not null references workspace (id),
  id text not null,
  unlisted_sha256 text,
  primary key (workspace_id, id)
);`
    const res3 = validatePurgeInventorySchema({
      sql: plantedUnlistedHash,
      tableInventory: { ...TABLE_INVENTORY, planted_hash: "delete" },
      blobKindInventory: BLOB_KIND_INVENTORY,
      blobRefColumns: BLOB_REF_COLUMNS,
      exemptHashColumns: EXEMPT_BLOB_HASH_COLUMNS,
    })
    expect(res3.ok).toBe(false)
    expect(res3.errors.some((e) => e.includes("planted_hash.unlisted_sha256"))).toBe(true)
  })

  it("AC-36: a catalog table or blob kind missing from the inventory fails the schema test", () => {
    const withPlantedTable = `${INIT_SQL}
create table planted_untracked (
  workspace_id text not null references workspace (id),
  id text not null,
  primary key (workspace_id, id)
);`
    const resTable = validatePurgeInventorySchema({
      sql: withPlantedTable,
      tableInventory: TABLE_INVENTORY,
      blobKindInventory: BLOB_KIND_INVENTORY,
      blobRefColumns: BLOB_REF_COLUMNS,
      exemptHashColumns: EXEMPT_BLOB_HASH_COLUMNS,
    })
    expect(resTable.ok).toBe(false)
    expect(resTable.errors.some((e) => e.includes("planted_untracked"))).toBe(true)

    const partialBlobKinds = { ...BLOB_KIND_INVENTORY }
    Reflect.deleteProperty(partialBlobKinds, "crop")
    const resBlob = validatePurgeInventorySchema({
      sql: INIT_SQL,
      tableInventory: TABLE_INVENTORY,
      blobKindInventory: partialBlobKinds,
      blobRefColumns: BLOB_REF_COLUMNS,
      exemptHashColumns: EXEMPT_BLOB_HASH_COLUMNS,
    })
    expect(resBlob.ok).toBe(false)
    expect(resBlob.errors.some((e) => e.includes("crop"))).toBe(true)
  })
})
