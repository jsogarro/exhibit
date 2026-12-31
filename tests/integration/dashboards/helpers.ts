import { readFileSync } from "node:fs"
import { expect, type TestContext } from "vitest"
import { CanonicalPageSchema } from "../../../core/domain/canonical/page.schema"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { askHarness } from "../ask/helpers"
import { authHeaders, TEST_TOKEN } from "../ingest/helpers"

export const tile = (itemId: string, id = "first") => ({
  id, kind: "chart" as const, itemId, input: {}, display: "redraw" as const,
  x: 0, y: 0, w: 6, h: 3,
})
export type Tile = Omit<ReturnType<typeof tile>, "kind" | "display"> & {
  kind: "chart" | "table"; display: "crop" | "redraw"
}
export interface View {
  id: string; versionId: string; versionNo: number; origin: string; definition: { widgets: Tile[] }
  tiles: { id: string; sourceUrl: string; cropUrl: string; citation: unknown; figure: unknown; inaccessible?: boolean }[]
}

export async function dashboardHarness(ctx: TestContext, options?: Parameters<typeof askHarness>[1]) {
  const h = await askHarness(ctx, options)
  const dispatch = createV1Dispatcher({ routes: V1_ROUTES, container: h.container, port: "3000", getLocalToken: () => TEST_TOKEN })
  const send = (method: string, path: string, { body, etag }: { body?: unknown; etag?: string }) => dispatch(new Request(
    "http://127.0.0.1:3000" + path, { method, headers: authHeaders({
      "content-type": "application/json", "idempotency-key": crypto.randomUUID(), ...(etag ? { "if-match": etag } : {}),
    }), ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
  ))
  const call = (method: string, path: string, body?: unknown) => send(method,path,{ body })
  const patch = (path: string, body: unknown, etag?: string) => send("PATCH",path,{ body,etag })
  const create = async (widgets: Tile[] = []) => {
    const response = await call("POST", "/v1/dashboards", { title: "Rates", definition: { widgets } })
    expect(response.status).toBe(201)
    return await response.json() as View
  }
  const get = async (id: string) => {
    const response = await call("GET", "/v1/dashboards/" + id)
    expect(response.status, id).toBe(200)
    return { view: await response.json() as View, etag: response.headers.get("etag") ?? "" }
  }
  return { ...h, call, patch, create, get }
}
export type Harness = Awaited<ReturnType<typeof dashboardHarness>>

export async function seedItem(h: Harness, kind: "chart" | "table" = "chart", title = "Edition") {
  const { container, principal, writer } = h
  const ids = container.idGen
  const ws = principal.workspaceId
  const itemId = ids.next("itm"), version = ids.next("itv"), doc = ids.next("doc"), dv = ids.next("dv")
  const src = ids.next("src"), art = ids.next("art")
  const page = CanonicalPageSchema.parse(JSON.parse(readFileSync("tests/fixtures/canonical/" + kind + "-page.json", "utf8")))
  const item = { ...page.items[0], itemId, itemVersionId: version, title }
  const canonical = { ...page, workspaceId: ws, documentId: doc, documentVersionId: dv, items: [item] }
  const scope = { workspaceId: ws, actor: { kind: "user" as const, userId: principal.userId }, requestId: "seed" }
  const lease = await container.leases.acquire("blobs", "dashboard-test", 60_000)
  if (!lease) throw new Error("Fixture lease unavailable")
  const put = (bytes: Uint8Array, mime: string) => container.blobs.put(scope, lease, bytes, { mime, maxBytes: 1_000_000 })
  const pdf = await put(readFileSync("tests/fixtures/two-page.pdf"), "application/pdf")
  const crop = await put(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0BcAAAAASUVORK5CYII=", "base64"), "image/png")
  const blob = await put(Buffer.from(JSON.stringify(canonical)), "application/json")
  await container.leases.release("blobs", "dashboard-test", lease.epoch)
  const now = container.clock.now().toISOString()
  await writer.write(db => {
    db.prepare("insert into source(workspace_id,id,kind,name,config_json,created_at) values(?,?,'upload','source','{}',?)").run(ws,src,now)
    db.prepare("insert into document(workspace_id,id,source_id,locator,title,created_at) values(?,?,?,?,?,?)").run(ws,doc,src,doc,title,now)
    db.prepare("insert into document_version(workspace_id,id,document_id,version_no,pdf_sha256,size_bytes,state,created_at) values(?,?,?,1,?,?,'published',?)").run(ws,dv,doc,pdf.sha256,pdf.sizeBytes,now)
    db.prepare("update document set published_version_id=? where workspace_id=? and id=?").run(dv,ws,doc)
    db.prepare("insert into extraction_artifact(workspace_id,id,extractor_fingerprint,render_sha256,schema_version,blob_sha256,status,created_at) values(?,?,?, ?,1,?,'ok',?)").run(ws,art,art,blob.sha256,blob.sha256,now)
    db.prepare("insert into page(workspace_id,document_version_id,page_no,status,artifact_id) values(?,?,?,'ok',?)").run(ws,dv,item.pageNo,art)
    db.prepare("insert into item(workspace_id,id,document_id,kind,created_at) values(?,?,?,?,?)").run(ws,itemId,doc,kind,now)
    db.prepare(`insert into item_version(workspace_id,id,item_id,document_version_id,page_no,ordinal,kind,title,title_printed,summary,
      bbox_x,bbox_y,bbox_w,bbox_h,crop_sha256,search_text,extraction_method,extraction_status,provenance_badge,status,created_at)
      values(?,?,?,?,?,0,?,?,1,'',?,?,?,?,?,?,'vlm','complete','mixed','live',?)`)
      .run(ws,version,itemId,dv,item.pageNo,kind,title,item.bbox.x,item.bbox.y,item.bbox.w,item.bbox.h,crop.sha256,title,now)
  })
  return { itemId, version, doc, dv, item }
}
