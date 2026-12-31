import { expect, it } from "vitest"
import { resolveSpeech } from "../../../core/application/speech/content"
import { memberFixture } from "../../fixtures/catalog/members/seed"

it("item and sentence speech recheck the source entitlement and speak labelled cells with their citation", async (ctx) => {
  const h = await memberFixture(ctx)
  const { asks, itemData: items, itemCitation: citations } = h.container.services
  if (!asks || !items || !citations) throw new Error("Missing item or answer service")
  const library = { writer: h.writer, asks, items, citations }
  const subject = { type: "itemSummary", id: h.item } as const
  const text = await resolveSpeech(library, h.principal, subject)
  expect(text).toContain("dollars")
  expect(text).toContain("Source: Fixture report, page 1.")
  const id = h.container.idGen.next("ask")
  const answer = {
    sentences: [
      {
        id: "a",
        text: "Yield: about 5%.",
        estimated: true,
        refs: [{ itemVersionId: h.version, documentVersionId: h.dv }],
      },
    ],
  }
  await h.writer.write((db) =>
    db
      .prepare(`insert into ask
    (workspace_id,id,created_by,principal_json,question,state,released_json,created_at)
    values (?,?,?,'{}','yield','completed',?,?)`)
      .run(h.ws, id, h.userId, JSON.stringify(answer), h.now),
  )
  expect(await resolveSpeech(library, h.principal, { type: "answer", id })).toContain(
    "estimated from the chart. Source: Fixture report, page 1.",
  )
  await h.writer.write((db) =>
    db.prepare("update item_version set acl_scope='restricted' where id=?").run(h.version),
  )
  expect(await resolveSpeech(library, h.principal, subject)).toBeNull()
  expect(await resolveSpeech(library, h.principal, { type: "answer", id })).toBeNull()
})
