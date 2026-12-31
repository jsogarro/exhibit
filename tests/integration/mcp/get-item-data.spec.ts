import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { CanonicalPage } from "../../../core/domain/canonical/page.schema"
import { createV1Dispatcher } from "../../../http/dispatch"
import { generateOpenApiDocument } from "../../../http/openapi"
import { V1_ROUTES } from "../../../http/routes"
import { buildMcpToolRegistry, invokeMcpTool } from "../../../mcp/tools"

const TEST_TOKEN = "a".repeat(64)
const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

function extractRestInputSchema(routePath: string, method: string): Record<string, unknown> {
  const openapi = generateOpenApiDocument(V1_ROUTES)
  const op = openapi.paths[routePath][method.toLowerCase()] as Record<string, unknown>
  const params =
    (op.parameters as { name: string; required?: boolean; schema: Record<string, unknown> }[] | undefined) ?? []
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const p of params) {
    properties[p.name] = p.schema
    if (p.required) required.push(p.name)
  }
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required: required.toSorted() } : {}),
  }
}

describe("mcp/get-item-data", () => {
  it("AC-58@M6: get_item_data equals GET /v1/items/{id}/data and its input schema equals the REST schema", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-mcp-item-data-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const container = compose(config, { clock, idGen, catalog: store, role: "worker" })

    try {
      const wsId = prepared.defaultWorkspaceId
      const userId = prepared.localUserId
      const nowIso = clock.now().toISOString()
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId }, requestId: "seed-mcp-data" }

      const rawChartPage = JSON.parse(
        readFileSync(path.join(process.cwd(), "tests/fixtures/canonical/chart-page.json"), "utf8"),
      ) as CanonicalPage
      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      const itemId = idGen.next("itm")
      const itvId = idGen.next("itv")
      const artId = idGen.next("art")

      const chartPage: CanonicalPage = {
        ...rawChartPage,
        workspaceId: wsId,
        documentId: docId,
        documentVersionId: dvId,
        items: [{ ...rawChartPage.items[0], itemId, itemVersionId: itvId }],
      }

      const lease = await container.leases.acquire("blobs", "seed:mcp-data", 60_000)
      if (!lease) throw new Error("expected blobs lease")
      const pdfRef = await container.blobs.put(scope, lease, new TextEncoder().encode("%PDF-1.4\nmcp\n%%EOF"), {
        mime: "application/pdf",
        maxBytes: 1024 * 1024,
      })
      const pageRef = await container.blobs.put(
        scope,
        lease,
        new TextEncoder().encode(JSON.stringify(chartPage)),
        { mime: "application/json", maxBytes: 1024 * 1024 },
      )
      await container.leases.release("blobs", "seed:mcp-data", lease.epoch)

      await store.writer.write((db) => {
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, nowIso)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'mcp.pdf', 'Policy Report', ?)").run(wsId, docId, srcId, nowIso)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at) values (?, ?, ?, 1, ?, 20, 2, 'published', ?, ?)").run(wsId, dvId, docId, pdfRef.sha256, nowIso, nowIso)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
        db.prepare("insert into extraction_artifact (workspace_id, id, extractor_fingerprint, render_sha256, schema_version, blob_sha256, status, created_at) values (?, ?, 'fp1', ?, 1, ?, 'ok', ?)").run(wsId, artId, pageRef.sha256, pageRef.sha256, nowIso)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status, artifact_id) values (?, ?, 2, 'ok', ?)").run(wsId, dvId, artId)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itemId, docId, nowIso)
        db.prepare(
          `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, bbox_x, bbox_y, bbox_w, bbox_h, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
           values (?, ?, ?, ?, 2, 0, 'chart', 'Policy Rate Trajectory', 1, 'sum', 0.1, 0.15, 0.8, 0.45, 'policy rate', 'vlm', 'complete', 'mixed', 'live', ?)`,
        ).run(wsId, itvId, itemId, dvId, nowIso)
      })

      const registry = buildMcpToolRegistry(V1_ROUTES)
      const tool = registry.find((t) => t.name === "get_item_data")
      expect(tool).toBeDefined()
      expect(tool?.readOnly).toBe(true)
      expect(tool?.inputSchema).toEqual(extractRestInputSchema("/v1/items/{id}/data", "GET"))

      const dispatch = createV1Dispatcher({
        routes: V1_ROUTES,
        port: "3000",
        container,
        getLocalToken: () => TEST_TOKEN,
      })
      const restRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/items/${itemId}/data`, {
          headers: { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` },
        }),
      )
      expect(restRes.status).toBe(200)
      const restData: unknown = await restRes.json()

      const principal = await container.localPrincipal.getLocalPrincipal()
      const mcpRes = await invokeMcpTool({
        tools: registry,
        name: "get_item_data",
        args: { id: itemId },
        principal,
        services: container.services,
        sseHub: container.sseHub,
        requestId: "req_mcp_data_1",
      })
      expect(mcpRes.data).toEqual(restData)
    } finally {
      await container.close()
      store.close()
    }
  })
})
