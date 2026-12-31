import { expect, it } from "vitest"
import { dashboardHarness, seedItem, tile } from "./helpers"

it("api: POST /v1/dashboards with a definition creates a distinct dashboard at version 1 holding the given tiles, and the dashboard it was copied from is unchanged", async ctx => {
  const h = await dashboardHarness(ctx)
  const item = await seedItem(h)
  const original = await h.create([tile(item.itemId)])
  const copied = await h.create(original.definition.widgets)
  expect(copied.id).not.toBe(original.id)
  expect(copied).toMatchObject({ versionNo: 1, definition: original.definition })
  expect((await h.get(original.id)).view.versionId).toBe(original.versionId)
  await h.writer.write(db => db.prepare("update item_version set acl_scope='restricted' where workspace_id=? and id=?").run(h.principal.workspaceId,item.version))
  expect((await h.call("POST", "/v1/dashboards", { title: "copy", definition: original.definition })).status).toBe(422)
})
