import { expect, it } from "vitest"
import { voiceHarness } from "./helpers"

it("speaks only released answers from the current accessible report version", async (ctx) => {
  const h = await voiceHarness(ctx)
  const id = h.container.idGen.next("rpt")
  const version = h.container.idGen.next("rpv")
  const ask = await h.seedAnswer()
  const spec = {
    sections: [
      { kind: "heading", text: "unreleased heading" },
      { kind: "answer", releasedAnswerId: ask },
    ],
  }
  const { workspaceId, userId } = h.principal
  await h.writer.write((db) => {
    db.prepare(
      "insert into report (workspace_id,id,title,owner_id,current_version_id,created_at) values (?,?,'report',?,?,?)",
    ).run(workspaceId, id, userId, version, h.container.clock.now().toISOString())
    db.prepare(
      "insert into report_version (workspace_id,id,report_id,version_no,spec_json,created_at) values (?,?,?,1,?,?)",
    ).run(workspaceId, version, id, JSON.stringify(spec), h.container.clock.now().toISOString())
  })
  expect((await h.speak({ type: "report", id })).status).toBe(200)
  expect(h.calls[0].payload).toMatchObject({
    input: "You asked revenue rose 300 % Each statement links to the crop it cites.",
  })
  await h.writer.write((db) =>
    db.prepare("update report_version set state='source_deleted' where id=?").run(version),
  )
  expect((await h.speak({ type: "report", id })).status).toBe(404)
  expect(h.calls).toHaveLength(1)
})
