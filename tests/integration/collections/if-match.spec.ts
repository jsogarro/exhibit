import { expect, it } from "vitest"
import { memberFixture } from "../../fixtures/catalog/members/seed"

it("AC-80: two concurrent collection edits with the same If-Match produce one change and one 412", async (ctx) => {
  const h = await memberFixture(ctx)
  const board = await h.request("GET", h.board)
  expect(board.status).toBe(200)
  const tag = board.headers.get("etag")
  if (!tag) throw new Error("Collection ETag missing")
  const results = await Promise.all(
    ["First", "Second"].map((name) => h.send("PATCH", h.board, { body: { name }, headers: { "if-match": tag } })),
  )
  expect(results.map((r) => r.status).toSorted()).toEqual([200, 412])
  expect(await (await h.request("GET", h.board)).json()).toMatchObject({
    name: results[0].ok ? "First" : "Second",
  })
})

it("AC-81: purging the document behind a dashboard comment's only tile keeps the comment body and its {x, y} anchor", async (ctx) => {
  const h = await memberFixture(ctx)
  await h.dashboardVersion(1)
  const note = {
    targetType: "dashboard",
    targetId: h.dashboard,
    body: "Keep this note",
    anchor: { x: 0.25, y: 0.75 },
  }
  expect((await h.request("POST", "comments", note)).status).toBe(201)
  await h.trash()
  await h.purge()
  expect(await h.comments("dashboard", h.dashboard)).toMatchObject([{ ...note, state: "available" }])
})

it('AC-81: a comment on an item in the trash renders "in trash"; after purge it keeps its body, loses its anchor and renders "removed"', async (ctx) => {
  const h = await memberFixture(ctx)
  const note = {
    targetType: "item",
    targetId: h.item,
    itemVersionId: h.version,
    body: "A user note",
    anchor: { x: 0.1, y: 0.3 },
  }
  expect((await h.request("POST", "comments", note)).status).toBe(201)
  await h.trash()
  expect(await h.comments("item", h.item)).toMatchObject([{ state: "in trash", body: note.body }])
  await h.purge()
  expect(await h.comments("item", h.item)).toMatchObject([{
    state: "removed",
    anchor: null,
    itemVersionId: null,
    body: note.body,
  }])
})
