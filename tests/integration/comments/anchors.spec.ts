import { expect, it } from "vitest"
import { memberFixture } from "../../fixtures/catalog/members/seed"

it("rejects unavailable subjects and mismatched versions, and resolves and deletes a comment", async (ctx) => {
  const h = await memberFixture(ctx)
  const note = { targetType: "item", targetId: h.item, body: "My note" }
  expect((await h.request("POST", "comments", { ...note, targetId: "missing" })).status).toBe(404)
  expect((await h.request("POST", "comments", { ...note, itemVersionId: "missing" })).status).toBe(400)
  expect(
    (await h.request("POST", "comments", { ...note, targetType: "report", targetId: h.report, itemVersionId: h.version }))
      .status,
  ).toBe(400)
  const response = await h.send("POST", "comments", { body: note })
  expect(response.status).toBe(201)
  const { id } = await response.json() as { id: string }
  expect((await h.request("POST", "comments/" + id + "/resolve")).status).toBe(200)
  expect((await h.comments("item", h.item))[0].resolvedAt).toBeTruthy()
  expect((await h.request("DELETE", "comments/" + id)).status).toBe(200)
  expect(await h.comments("item", h.item)).toEqual([])
  expect((await h.request("PATCH", "comments/" + id, { body: "Gone" })).status).toBe(404)
})

it("AC-81: a comment stays attached across versions and records the version it was written on", async (ctx) => {
  const h = await memberFixture(ctx)
  const body = {
    targetType: "item",
    targetId: h.item,
    body: "A note on the first edition",
    anchor: { page: 1, x: 0.1, y: 0.2 },
  }
  expect((await h.request("POST", "comments", body)).status).toBe(201)
  await h.supersede()
  expect(await h.comments("item", h.item)).toMatchObject([{ ...body, itemVersionId: h.version }])
})

it("AC-81: a comment on a dashboard subject with an {x, y} anchor round-trips through create, read and edit, and keeps its anchor across dashboard versions", async (ctx) => {
  const h = await memberFixture(ctx)
  await h.dashboardVersion(1)
  const input = {
    targetType: "dashboard",
    targetId: h.dashboard,
    anchor: { x: 0.4, y: 0.6 },
    body: "Review the scale",
  }
  const created = await h.request("POST", "comments", input)
  expect(created.status).toBe(201)
  const { id } = await created.json() as { id: string }
  expect(await h.comments("dashboard", h.dashboard)).toMatchObject([{ id, ...input }])
  const edited = await h.request("PATCH", "comments/" + id, { body: "Reviewed" })
  expect(edited.status).toBe(200)
  await h.dashboardVersion(2)
  expect(await h.comments("dashboard", h.dashboard)).toMatchObject([{ id, ...input, body: "Reviewed" }])
})
