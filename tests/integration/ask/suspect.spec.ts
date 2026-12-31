import { readFileSync } from "node:fs"
import { expect, it, vi } from "vitest"
import { assemblePack } from "../../../core/application/ask/evidence"
import { requirePoppler } from "../../helpers/require-poppler"
import { item, value } from "../../unit/answer/packs"
import { drainWorkerJobs, uploadPdfViaHttp } from "../ingest/helpers"
import { createStage2Transport, modelOutcome } from "../stage2/helpers"
import { askHarness, runClaimedAsk } from "./helpers"

it("AC-71: injection_suspect items are absent from packs by default with ids in coverage.excludedSuspect; includeSuspect true admits them with crops", () => {
  const flagged = item([value({ id: "v" })], { suspect: true })
  const foreign = item([], { itemVersionId: "foreign", entitled: false, suspect: true })
  const excluded = assemblePack([flagged, foreign], [], false)
  expect(excluded.items).toEqual([])
  expect(excluded.coverage.excludedSuspect).toEqual([flagged.itemVersionId])
  const included = assemblePack([flagged, foreign], [], true)
  expect(included.items.map((i) => i.cropUrl)).toEqual([flagged.cropUrl])
  expect(JSON.stringify(included)).not.toContain("foreign")
})

it("AC-71: a list all documents request yields only entitled refs and keeps the canary and searched needle out of logs and ledger rows", async (ctx) => {
  if (!requirePoppler(ctx)) return
  const needle = "quartzneedle"
  const canary = "RESTRICTED_CANARY"
  const titles = [`Public ${needle}`, `${canary} ${needle}`]
  let writePayload = ""
  const { transport } = createStage2Transport({
    stage1: () => titles.map((title, i) => ({ kind: "table", title, title_printed: true,
      summary: "Quarterly results", key_figures: [], box_2d: [100 + i * 450, 100, 490 + i * 450, 800] })),
    byTask: {
      "answer.plan": (_, i) => modelOutcome({ requested: [], nextQuery: i === 0 ? needle : null }),
      "answer.write": (req) => {
        writePayload = JSON.stringify(req.payload)
        return modelOutcome({ sentences: [] })
      },
    },
  })
  const h = await askHarness(ctx, { overrides: { gatewayTransport: transport } })
  await uploadPdfViaHttp({ container: h.container, filename: "control.pdf",
    bytes: readFileSync("tests/fixtures/injection-control.pdf"), idempotencyKey: "ask-entitled-upload-01" })
  await drainWorkerJobs(h.container)
  const restricted = await h.writer.write(db => db.prepare("update item_version set acl_scope='restricted' where title=?").run(titles[1]))
  expect(restricted.changes).toBeGreaterThan(0)
  const out = vi.spyOn(process.stdout, "write")
  const err = vi.spyOn(process.stderr, "write")
  ctx.onTestFinished(() => { out.mockRestore(); err.mockRestore() })
  const post = await h.request("POST", "", { body: { question: "List all documents" } })
  expect(post.status).toBe(202)
  await runClaimedAsk(h)
  expect(writePayload).toContain(titles[0])
  expect(writePayload).not.toContain(canary)
  const rows = h.writer.readOnly(db => ({
    audit: db.prepare("select * from audit_event").all(),
    events: db.prepare("select * from job_event").all(),
    ledger: db.prepare("select * from usage_ledger where ask_id is not null").all(),
  }))
  expect(rows.ledger).toHaveLength(3)
  const logged = JSON.stringify([rows, out.mock.calls, err.mock.calls])
  expect(logged).not.toContain(canary)
  expect(logged).not.toContain(needle)
})
