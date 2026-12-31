import { expect, it } from "vitest"
import { dashboardHarness, seedItem, tile, type Tile } from "./helpers"

it("AC-77: move, resize, add and remove each save a new dashboard_version with origin user_edit and a matching dashboard_tile projection", async ctx => {
  const h = await dashboardHarness(ctx)
  const widget = tile((await seedItem(h)).itemId)
  const first = await h.create([widget])
  let version = 1
  for (const widgets of [[{ ...widget, x: 3 }], [{ ...widget, w: 4 }], [widget, { ...widget, id: "two", y: 4 }], []] satisfies Tile[][]) {
    const { etag } = await h.get(first.id)
    const result = await h.patch("/v1/dashboards/" + first.id, { definition: { widgets } }, etag)
    expect(result.status).toBe(200)
    const { view } = await h.get(first.id)
    expect(view).toMatchObject({ versionNo: ++version, origin: "user_edit", definition: { widgets } })
    const rows = h.writer.readOnly(db => db.prepare("select tile_id as id,x,y,w,h from dashboard_tile where dashboard_version_id=? order by tile_id").all(view.versionId))
    expect(rows).toEqual(widgets.map(({ id,x,y,w,h:height }) => ({ id,x,y,w,h:height })))
  }
  const versions = await h.call("GET", "/v1/dashboards/" + first.id + "/versions")
  expect((await versions.json() as { data: unknown[] }).data).toHaveLength(5)
})

it("AC-77: restore of vid creates a new version with origin revert equal to vid's definition", async ctx => {
  const h = await dashboardHarness(ctx)
  const first = await h.create([tile((await seedItem(h)).itemId)])
  const url = "/v1/dashboards/" + first.id
  expect((await h.patch(url, { definition: { widgets: [] } }, (await h.get(first.id)).etag)).status).toBe(200)
  expect((await h.call("POST", url + "/versions/" + first.versionId + ":restore")).status).toBe(200)
  expect((await h.get(first.id)).view).toMatchObject({ origin: "revert", versionNo: 3, definition: first.definition })
})

it("AC-77: two concurrent PATCHes produce one version per version_no and no 5xx", async ctx => {
  const h = await dashboardHarness(ctx)
  const { id } = await h.create()
  const { etag } = await h.get(id)
  const patch = () => h.patch("/v1/dashboards/" + id, { definition: { widgets: [] } }, etag)
  const responses = await Promise.all([patch(), patch()])
  expect(responses.map(r => r.status).toSorted()).toEqual([200, 412])
  const rows = h.writer.readOnly(db => db.prepare("select version_no from dashboard_version where dashboard_id=? order by version_no").all(id))
  expect(rows).toEqual([{ version_no: 1 }, { version_no: 2 }])
})

it("keeps the tile definition on rename and rejects a version from a different dashboard", async ctx => {
  const h = await dashboardHarness(ctx)
  const widget = tile((await seedItem(h)).itemId)
  const first = await h.create([widget])
  const other = await h.create()
  const path = "/v1/dashboards/" + first.id
  const renamed = await h.patch(path, { title: "Policy rates" }, (await h.get(first.id)).etag)
  expect(await renamed.json()).toMatchObject({ title: "Policy rates", versionNo: 2, definition: first.definition })
  const restore = await h.call("POST", path + "/versions/" + other.versionId + ":restore")
  expect(restore.status).toBe(404)
  expect((await h.get(first.id)).view.versionNo).toBe(2)
})

it("pages dashboards in ID order and omits deleted dashboards", async ctx => {
  const h = await dashboardHarness(ctx)
  const ids = [(await h.create()).id, (await h.create()).id].toSorted()
  const path = "/v1/dashboards"
  const first = await h.call("GET", path + "?limit=1")
  expect(await first.json()).toMatchObject({ data: [{ id: ids[0] }], page: { hasMore: true, nextCursor: ids[0] } })
  const next = await h.call("GET", path + "?limit=1&cursor=" + ids[0])
  expect(await next.json()).toMatchObject({ data: [{ id: ids[1] }], page: { hasMore: false, nextCursor: null } })
  expect((await h.call("DELETE", path + "/" + ids[0])).status).toBe(200)
  expect((await h.call("GET", path + "/" + ids[0])).status).toBe(404)
  expect(await (await h.call("GET", path)).json()).toMatchObject({ data: [{ id: ids[1] }] })
})
