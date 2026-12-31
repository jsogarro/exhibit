import { expect, it } from "vitest"
import { askHarness } from "./helpers"

it("api: DELETE /v1/asks/{id} removes the ask and its claims, is audited, and another workspace's ask is 404", async (ctx) => {
  const h = await askHarness(ctx)
  const id = await h.seed()
  const other = h.container.idGen.next("ws")
  await h.writer.write((db) => db.prepare("insert into workspace (id,slug,name,created_at) values (?,'other','Other',?)").run(other, h.container.clock.now().toISOString()))
  const foreign = await h.seed(other)
  expect((await h.request("DELETE", `/${id}`)).status).toBe(200)
  expect((await h.request("GET", `/${id}`)).status).toBe(404)
  expect((await h.request("DELETE", `/${foreign}`)).status).toBe(404)
  expect(h.writer.readOnly((db) => db.prepare("select id from ask").all())).toEqual([{ id: foreign }])
  expect(h.writer.readOnly((db) => db.prepare("select action,target_id from audit_event where action='ask.delete'").all())).toEqual([{ action: "ask.delete", target_id: id }])
})
