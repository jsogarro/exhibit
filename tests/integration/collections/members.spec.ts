import { expect, it } from "vitest"
import { memberFixture } from "../../fixtures/catalog/members/seed"

it("validates member pins, conditional edits and unknown targets before writing", async (ctx) => {
  const h = await memberFixture(ctx)
  expect((await h.add("item", "missing")).status).toBe(404)
  expect((await h.add("item", h.item, "missing")).status).toBe(400)
  expect((await h.add("report", h.report, h.version)).status).toBe(400)
  expect(await h.entries()).toEqual([])
  expect((await h.request("PATCH", h.board, { description: "Draft" })).status).toBe(428)
  expect((await h.send("PATCH", h.board, { body: { description: "Draft" }, headers: { "if-match": "*" } })).status).toBe(200)
  expect(await (await h.request("GET", h.board)).json()).toMatchObject({ name: "Board", description: "Draft" })
  expect((await h.request("DELETE", h.board + "/entries/unknown")).status).toBe(404)
  expect((await h.request("GET", "collections/unknown")).status).toBe(404)
  expect(
    (await h.send("POST", "collections", { body: { name: "Without replay key" } }))
      .status,
  ).toBe(201)
})

it("paginates collection and comment lists with a signed cursor bound to the subject", async (ctx) => {
  const h = await memberFixture(ctx)
  await h.request("POST", "collections", { name: "Another" })
  const notes = "comments?targetType=collection&targetId=" + h.collection
  for (const body of ["First", "Second"]) {
    await h.request("POST", "comments", { targetType: "collection", targetId: h.collection, body })
  }
  for (const route of ["collections?limit=1", notes + "&limit=1"]) {
    const first = await (await h.request("GET", route)).json() as {
      data: { id: string }[]
      page: { hasMore: boolean; nextCursor: string }
    }
    expect(first.data).toHaveLength(1)
    expect(first.page.hasMore).toBe(true)
    const second = await (await h.request("GET", route + "&cursor=" + first.page.nextCursor)).json() as typeof first
    expect(second.data).toHaveLength(1)
    expect(second.data[0].id).not.toBe(first.data[0].id)
    expect(second.page).toEqual({ hasMore: false, nextCursor: null })
    expect((await h.request("GET", route + "&cursor=" + first.page.nextCursor + "x")).status).toBe(400)
  }
  expect((await h.request("GET", "collections?limit=101")).status).toBe(400)
})

it("AC-80: a collection holds an item, a report, a dashboard and a family; a duplicate member is rejected", async (ctx) => {
  const h = await memberFixture(ctx)
  for (const kind of ["item", "report", "dashboard", "family"] as const) {
    expect((await h.add(kind, h[kind])).status).toBe(201)
  }
  const duplicate = await h.add("report", h.report)
  expect(duplicate.status).toBe(409)
  const problem = await duplicate.json() as { code: string; type: string }
  expect(problem.code).toBe("duplicate")
  expect(problem.type).toContain("duplicate")
  expect((await h.entries()).map((e) => e.memberId)).toEqual([h.item, h.report, h.dashboard, h.family])
})

it("AC-80: a member pinned to an item version resolves after supersession, and after a forced prune resolves as pruned with title and page", async (ctx) => {
  const h = await memberFixture(ctx)
  expect((await h.add("item", h.item, h.version)).status).toBe(201)
  await h.supersede()
  const pinned = { itemVersionId: h.version, title: h.title, page: 1 }
  expect(await h.entries()).toMatchObject([{ ...pinned, state: "available" }])
  await h.writer.write((db) =>
    db.prepare("update item_version set crop_sha256=null where workspace_id=? and id=?").run(h.ws, h.version)
  )
  expect(await h.entries()).toMatchObject([{ ...pinned, state: "pruned" }])
})

it('AC-80: a member whose document is in the trash renders "in trash" and after purge "removed"', async (ctx) => {
  const h = await memberFixture(ctx)
  expect((await h.add("item", h.item)).status).toBe(201)
  await h.trash()
  expect(await h.entries()).toMatchObject([{ state: "in trash" }])
  await h.purge()
  expect(await h.entries()).toMatchObject([{ memberType: "item", state: "removed" }])
})
