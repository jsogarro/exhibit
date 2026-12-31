import { readFileSync } from "node:fs"
import { resolve } from "node:path"

import sharp from "sharp"
import type { TestContext } from "vitest"
import { expect } from "vitest"
import type { CanonicalPage } from "../../../../core/domain/canonical/page.schema"
import { scanCanaryResidue } from "../../../../core/application/deletion/canary-scan"
import { createV1Dispatcher } from "../../../../http/dispatch"
import { V1_ROUTES } from "../../../../http/routes"
import { askHarness } from "../../../integration/ask/helpers"
import { authHeaders, TEST_TOKEN } from "../../../integration/ingest/helpers"

type Harness = Awaited<ReturnType<typeof askHarness>>
function identifiers({ container, principal }: Harness) {
  const { workspaceId: ws, userId } = principal
  const next = container.idGen
  const now = container.clock.now().toISOString()
  const collection = next.next("col")
  const report = next.next("rpt")
  const dashboard = next.next("dash")
  const family = next.next("fam")
  const item = next.next("itm")
  const version = next.next("itv")
  const document = next.next("doc")
  const dv = next.next("dv")
  const source = next.next("src")
  const art = next.next("art")
  const title = "Table W16_CANARY_7420"
  return { collection, report, dashboard, family, item, version, document, dv, source, art, title, ws, userId, now, next }
}
type Ids = ReturnType<typeof identifiers>

async function storeBlobs({ container }: Harness, { ws, userId, document, dv, item, version, title }: Ids) {
  const scope = { workspaceId: ws, actor: { kind: "user" as const, userId }, requestId: "fixture" }
  const lease = await container.leases.acquire("blobs", "fixture", 30_000)
  if (!lease) throw new Error("Missing fixture lease")
  const table = JSON.parse(
    readFileSync(resolve("tests/fixtures/canonical/table-page.json"), "utf8"),
  ) as CanonicalPage
  const canonical = {
    ...table,
    workspaceId: ws,
    documentId: document,
    documentVersionId: dv,
    items: [{ ...table.items[0], itemId: item, itemVersionId: version, title }],
  }
  const put = (bytes: Uint8Array, mime: string) => container.blobs.put(scope, lease, bytes, { mime, maxBytes: 1_000_000 })
  const crop = await put(
    await sharp({ create: { width: 8, height: 8, channels: 3, background: "white" } }).png().toBuffer(),
    "image/png",
  )
  const page = await put(Buffer.from(JSON.stringify(canonical)), "application/json")
  const pdf = await put(Buffer.from("%PDF-1.4 fixture"), "application/pdf")
  const secondPdf = await put(Buffer.from("%PDF-1.4 updated"), "application/pdf")
  await container.leases.release("blobs", "fixture", lease.epoch)
  return { crop, page, pdf, secondPdf }
}

async function seedRows(
  { writer }: Harness,
  { collection, report, dashboard, family, item, version, document, dv, source, art, title, ws, userId, now }: Ids,
  { crop, page, pdf }: Awaited<ReturnType<typeof storeBlobs>>,
) {
  await writer.write((db) => {
    db.prepare(
      "insert into collection (workspace_id,id,name,owner_id,created_at,updated_at) values (?,?,'Board',?,?,?)",
    ).run(ws, collection, userId, now, now)
    db.prepare("insert into report (workspace_id,id,title,owner_id,created_at) values (?,?,'Report',?,?)")
      .run(ws, report, userId, now)
    db.prepare(
      "insert into dashboard (workspace_id,id,title,owner_id,created_at) values (?,?,'Dashboard',?,?)",
    ).run(ws, dashboard, userId, now)
    db.prepare(
      "insert into chart_family (workspace_id,id,title,kind,created_by,created_at) values (?,?,'Family','table','user',?)",
    ).run(ws, family, now)
    db.prepare(
      "insert into source (workspace_id,id,kind,name,config_json,created_at) values (?,?,'upload','Test','{}',?)",
    ).run(ws, source, now)
    db.prepare(
      "insert into document (workspace_id,id,source_id,locator,title,created_at) values (?,?,?,'test.pdf','Fixture report',?)",
    ).run(ws, document, source, now)
    db.prepare(
      "insert into document_version (workspace_id,id,document_id,version_no,pdf_sha256,size_bytes,state,created_at) values (?,?,?,1,?,16,'published',?)",
    ).run(ws, dv, document, pdf.sha256, now)
    db.prepare("update document set published_version_id=? where workspace_id=? and id=?").run(dv, ws, document)
    db.prepare(
      "insert into extraction_artifact (workspace_id,id,extractor_fingerprint,render_sha256,schema_version,blob_sha256,status,created_at) values (?,?,'fixture',?,1,?,'ok',?)",
    ).run(ws, art, crop.sha256, page.sha256, now)
    db.prepare(
      "insert into page (workspace_id,document_version_id,page_no,status,artifact_id) values (?,?,1,'ok',?)",
    ).run(ws, dv, art)
    db.prepare("insert into item (workspace_id,id,document_id,kind,created_at) values (?,?,?,'table',?)").run(
      ws,
      item,
      document,
      now,
    )
    db.prepare(
      `insert into item_version (workspace_id,id,item_id,document_version_id,page_no,ordinal,kind,title,title_printed,
      summary,search_text,extraction_method,status,crop_sha256,created_at) values (?,?,?,?,1,0,'table',?,1,'','','text_layer','live',?,?)`,
    )
      .run(ws, version, item, dv, title, crop.sha256, now)
  })
}

function client({ container }: Harness, collection: string) {
  const dispatch = createV1Dispatcher({
    routes: V1_ROUTES,
    container,
    port: "3000",
    getLocalToken: () => TEST_TOKEN,
  })
  const send = (method: string, path: string, { body, headers }: { body?: unknown; headers?: Record<string, string> }) =>
    dispatch(
      new Request("http://127.0.0.1:3000/v1/" + path, {
        method,
        headers: authHeaders({
          "content-type": "application/json",
          ...headers,
        }),
        body: JSON.stringify(body),
      }),
    )
  const request = (method: string, path: string, body?: unknown) => send(method, path, { body,headers:{"idempotency-key":crypto.randomUUID()} })
  const board = "collections/" + collection
  const add = (memberType: string, memberId: string, pinnedItemVersionId?: string) =>
    request("POST", board + "/entries", { memberType, memberId, pinnedItemVersionId })
  const entries = async () => {
    const res = await request("GET", board)
    expect(res.status).toBe(200)
    return ((await res.json()) as { entries: Record<string, unknown>[] }).entries
  }
  const comments = async (targetType: string, targetId: string) => {
    const res = await request("GET", "comments?targetType=" + targetType + "&targetId=" + targetId)
    expect(res.status).toBe(200)
    return ((await res.json()) as { data: Record<string, unknown>[] }).data
  }
  return { request, send, entries, add, comments, board }
}

function versions({ writer }: Harness, { next, ws, dv, version, document, item, now, dashboard }: Ids, secondPdf: string) {
  const supersede = async () => {
    const second = next.next("dv")
    await writer.write((db) => {
      db.prepare("update document_version set state='superseded' where workspace_id=? and id=?").run(ws, dv)
      db.prepare("update item_version set status='superseded' where workspace_id=? and id=?").run(ws, version)
      db.prepare(
        "insert into document_version (workspace_id,id,document_id,version_no,pdf_sha256,size_bytes,state,created_at) values (?,?,?,2,?,16,'published',?)",
      ).run(ws, second, document, secondPdf, now)
      db.prepare("insert into page (workspace_id,document_version_id,page_no,status) values (?,?,1,'ok')")
        .run(ws, second)
      db.prepare("update document set published_version_id=? where workspace_id=? and id=?").run(
        second,
        ws,
        document,
      )
      db.prepare(
        `insert into item_version (workspace_id,id,item_id,document_version_id,page_no,ordinal,kind,title,title_printed,
        summary,search_text,extraction_method,status,created_at) values (?,?,?,?,1,0,'table','New table',1,'','','text_layer','live',?)`,
      )
        .run(ws, next.next("itv"), item, second, now)
    })
  }
  const dashboardVersion = async (number: number) => {
    const id = next.next("dbv")
    await writer.write((db) => {
      db.prepare(
        "insert into dashboard_version (workspace_id,id,dashboard_id,version_no,origin,definition_json,created_at) values (?,?,?,?,'user_edit','{}',?)",
      ).run(ws, id, dashboard, number, now)
      db.prepare(
        "insert into dashboard_tile (workspace_id,dashboard_version_id,tile_id,kind,binding_type,binding_id,x,y,w,h) values (?,?,'tile','table','item',?,0,0,1,1)",
      ).run(ws, id, item)
      db.prepare("update dashboard set current_version_id=? where workspace_id=? and id=?").run(
        id,
        ws,
        dashboard,
      )
    })
  }
  return { supersede, dashboardVersion }
}

function lifecycle({ container, principal, env }: Harness, { document, ws, userId, title }: Ids) {
  const deletion = container.services.deletion
  if (!deletion) throw new Error("Missing deletion service")
  const trash = () => deletion.trashDocument(principal, document, { requestId: "trash" })
  const scan = () => scanCanaryResidue({ dataRoot: env.dir, needles: [title] }).hits
  const purge = async () => {
    expect(scan().length).toBeGreaterThan(0)
    await deletion.purgeDocument({
      workspaceId: ws,
      documentId: document,
      ownerId: "fixture",
      deletedBy: userId,
    })
    await container.services.blobsGc.run("fixture-gc")
    const job = await container.sqliteJobs?.claim("fixture", ["purge.compact"], 60_000)
    if (!job) throw new Error("Missing compact job")
    expect((await deletion.runCompact({ ownerId: job.id + ":1", compactJobId: job.id })).status).toBe("done")
    expect(scan()).toEqual([])
  }
  return { trash, purge }
}

export async function memberFixture(ctx: TestContext) {
  const h = await askHarness(ctx)
  const ids = identifiers(h)
  const blobs = await storeBlobs(h, ids)
  await seedRows(h, ids, blobs)
  return {
    ...ids,
    container: h.container,
    principal: h.principal,
    writer: h.writer,
    ...client(h, ids.collection),
    ...versions(h, ids, blobs.secondPdf.sha256),
    ...lifecycle(h, ids),
  }
}
