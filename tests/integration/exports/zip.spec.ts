import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

import { expect, it } from "vitest"
import type { Id } from "../../../core/domain/ids"
import { memberFixture } from "../../fixtures/catalog/members/seed"

it("api: POST /v1/exports with format zip on a collection returns a bundle holding each member's crop PNG with its citation chunk, CSV data and a manifest", async (ctx) => {
  const h = await memberFixture(ctx)
  await h.writer.write((db) =>
    db.prepare(`insert into collection_member
    (workspace_id,collection_id,id,member_type,item_id,position,added_by,added_at) values (?,?,?,'item',?,1,?,?)`)
      .run(
        h.ws,
        h.collection,
        h.container.idGen.next("cmb"),
        h.item,
        h.principal.userId,
        h.container.clock.now().toISOString(),
      )
  )
  const res = await h.request("POST", "exports", {
    subjectType: "collection",
    subjectId: h.collection,
    format: "zip",
  })
  expect(res.status).toBe(202)
  const created = await res.json() as { export: { id: Id<"exp"> } }
  const id = created.export.id
  expect(
    (await h.container.services.exports?.runRenderJob({
      exportId: id,
      workspaceId: h.ws,
      ownerId: "zip-test",
    }))?.assetId,
  ).toBeTruthy()
  const status = await h.request("GET", "exports/" + id)
  expect(await status.json()).toMatchObject({
    subjectType: "collection",
    format: "zip",
    subjectId: h.collection,
  })
  const file = await h.request("GET", "exports/" + id + "/download")
  expect(file.headers.get("content-type")).toBe("application/zip")
  const bundle = join(h.container.config.CS_DATA_ROOT, "test.zip")
  writeFileSync(bundle, Buffer.from(await file.arrayBuffer()))
  const read = (name: string) => execFileSync("unzip", ["-p", bundle, name])
  const manifest = JSON.parse(read("manifest.json").toString()) as {
    members: { memberId: string; csv: string; png: string }[]
  }
  expect(manifest.members).toHaveLength(1)
  const member = manifest.members[0]
  expect(member.memberId).toBe(h.item)
  const png = read(member.png)
  expect(png.readUInt32BE(0)).toBe(0x89504e47)
  expect(png.toString("latin1")).toContain("tEXtCitation\0")
  expect(read(member.csv).toString()).toMatch(/labelled[\s\S]*Source/)
})

it("purge invalidates a downloaded ZIP even after its source entry leaves the collection", async (ctx) => {
  const h = await memberFixture(ctx)
  const entry = await h.add("item", h.item, h.version)
  expect(entry.status).toBe(201)
  const added = await entry.json() as { id: string }
  const created = await h.request("POST", "exports", {
    subjectType: "collection",
    subjectId: h.collection,
    format: "zip",
  })
  expect(created.status).toBe(202)
  const { id } = (await created.json() as { export: { id: Id<"exp"> } }).export
  const rendered = await h.container.services.exports?.runRenderJob({
    exportId: id,
    workspaceId: h.ws,
    ownerId: "zip-purge",
  })
  expect(rendered?.assetId).toBeTruthy()
  const retry = await h.container.services.exports?.runRenderJob({ exportId: id, workspaceId: h.ws, ownerId: "zip-retry" })
  expect(retry?.assetId).toBe(rendered?.assetId)
  expect((await h.request("DELETE", h.board + "/entries/" + added.id)).status).toBe(200)
  await h.trash()
  expect((await h.request("GET", "exports/" + id + "/download")).status).toBe(404)
  await h.purge()
  expect((await h.request("GET", "exports/" + id + "/download")).status).toBe(404)
  expect(h.writer.readOnly((db) => db.prepare("select state,asset_id from export where id=?").get(id)))
    .toEqual({ state: "source_deleted", asset_id: null })
})
