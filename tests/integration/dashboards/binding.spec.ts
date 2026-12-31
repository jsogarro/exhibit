import { expect, it } from "vitest"
import { dashboardHarness, seedItem, tile } from "./helpers"

it("AC-9: deleting a dashboard tile's bound item runs the soft-reference service check on dashboard_tile.binding_id", async ctx => {
  const h = await dashboardHarness(ctx)
  const { doc, itemId } = await seedItem(h)
  const first = await h.create([tile(itemId)])
  const deletion = h.container.services.deletion
  if (!deletion) throw new Error("Missing deletion service")
  await deletion.purgeDocument({ workspaceId: h.principal.workspaceId, documentId: doc, ownerId: "w17-binding", deletedBy: h.principal.userId })
  const rows = h.writer.readOnly(db => db.prepare("select binding_id,pinned_item_version_id,overrides_json from dashboard_tile where dashboard_version_id=?").all(first.versionId))
  expect(rows).toEqual([{ binding_id: null, pinned_item_version_id: null, overrides_json: '{"inaccessible":true}' }])
})
