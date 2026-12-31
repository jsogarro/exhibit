import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { generateOpenApiDocument } from "../../../http/openapi"
import { V1_ROUTES } from "../../../http/routes"
import {
  buildMcpToolRegistry,
  invokeMcpTool,
  UNTRUSTED_OUTPUT_FIELDS,
} from "../../../mcp/tools"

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
  const reqBody = op.requestBody as { content?: { "application/json"?: { schema?: Record<string, unknown> } } } | undefined
  if (reqBody?.content?.["application/json"]?.schema) {
    return reqBody.content["application/json"].schema
  }
  const params = (op.parameters as { name: string; required?: boolean; schema: Record<string, unknown> }[] | undefined) ?? []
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

describe("mcp/parity", () => {
  it("AC-58: each tool's result equals the matching REST data and its input schema equals the REST JSON Schema", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-mcp-parity-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen })
    const container = compose(config, { clock, idGen, catalog: store, role: "worker" })

    try {
      const wsId = prepared.defaultWorkspaceId
      const now = clock.now().toISOString()
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: "seed" }
      const pdfBytes = new TextEncoder().encode("%PDF-1.4\nmcp-parity\n%%EOF")
      const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")
      const cropBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
      const cropSha = createHash("sha256").update(cropBytes).digest("hex")

      const lease = await container.leases.acquire("blobs", "seed:mcp", 60_000)
      if (!lease) throw new Error("expected blobs lease")
      await container.blobs.put(scope, lease, pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      await container.blobs.put(scope, lease, cropBytes, { mime: "image/jpeg", maxBytes: 1024 * 1024 })
      await container.leases.release("blobs", "seed:mcp", lease.epoch)

      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      const itemId = idGen.next("itm")
      const itvId = idGen.next("itv")
      const assetId = idGen.next("ast")

      await store.writer.write((db) => {
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'S', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'q4.pdf', 'Q4 Report', ?)").run(wsId, docId, srcId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at) values (?, ?, ?, 1, ?, ?, 1, 'published', ?, ?)").run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, now, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status, render_sha256, width_pt, height_pt) values (?, ?, 1, 'ok', ?, 612, 792)").run(wsId, dvId, cropSha)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itemId, docId, now)
        db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, crop_sha256, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 1, 'chart', 'Revenue Growth', 1, 'Strong Q4 revenue', 'revenue growth q4', ?, 'vlm', 'live', ?)").run(wsId, itvId, itemId, dvId, cropSha, now)
        db.prepare("insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, width, height, dpi, created_at) values (?, ?, ?, 'crop', ?, 'image/jpeg', 1, 800, 600, 120, ?)").run(wsId, assetId, dvId, cropSha, now)
      })
      await container.searchIndex.ensure()
      await container.searchIndex.upsert([
        {
          docId: itvId,
          workspaceId: wsId,
          corpusId: prepared.corpus.corpusId,
          documentId: docId,
          documentVersionId: dvId,
          itemId,
          kind: "chart",
          title: "Revenue Growth",
          summary: "Strong Q4 revenue",
          text: "revenue growth q4",
        },
      ])

      const registry = buildMcpToolRegistry(V1_ROUTES)
      const byName = new Map(registry.map((t) => [t.name, t]))

      // Input schema parity against OpenAPI REST JSON Schema
      expect(byName.get("search_items")?.inputSchema).toEqual(extractRestInputSchema("/v1/search", "POST"))
      expect(byName.get("get_item")?.inputSchema).toEqual(extractRestInputSchema("/v1/items/{id}", "GET"))
      expect(byName.get("get_item_source")?.inputSchema).toEqual(extractRestInputSchema("/v1/items/{id}/source", "GET"))
      expect(byName.get("list_documents")?.inputSchema).toEqual(extractRestInputSchema("/v1/documents", "GET"))

      const principal = await container.localPrincipal.getLocalPrincipal()
      const dispatch = createV1Dispatcher({
        routes: V1_ROUTES,
        port: "3000",
        container,
        getLocalToken: () => TEST_TOKEN,
      })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}`, "x-request-id": "req_parity_1" }

      // 1. search_items
      const restSearch = (await (
        await dispatch(
          new Request("http://127.0.0.1:3000/v1/search", {
            method: "POST",
            headers: { ...hdrs, "content-type": "application/json" },
            body: JSON.stringify({ q: "revenue growth", mode: "keyword" }),
          }),
        )
      ).json()) as { meta: { requestId: string } }
      const mcpSearch = await invokeMcpTool({
        tools: registry,
        name: "search_items",
        args: { q: "revenue growth", mode: "keyword" },
        principal,
        services: container.services,
        sseHub: container.sseHub,
        requestId: restSearch.meta.requestId,
      })
      expect(mcpSearch.data).toEqual(restSearch)

      // 2. get_item
      const restItem: unknown = await (
        await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itemId}`, { headers: hdrs }))
      ).json()
      const mcpItem = await invokeMcpTool({
        tools: registry,
        name: "get_item",
        args: { id: itemId },
        principal,
        services: container.services,
        sseHub: container.sseHub,
        requestId: "req_parity_1",
      })
      expect(mcpItem.data).toEqual(restItem)

      // 3. get_item_source
      const restSource: unknown = await (
        await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itemId}/source`, { headers: hdrs }))
      ).json()
      const mcpSource = await invokeMcpTool({
        tools: registry,
        name: "get_item_source",
        args: { id: itemId },
        principal,
        services: container.services,
        sseHub: container.sseHub,
        requestId: "req_parity_1",
      })
      expect(mcpSource.data).toEqual(restSource)

      // 4. list_documents
      const restDocs: unknown = await (
        await dispatch(new Request("http://127.0.0.1:3000/v1/documents", { headers: hdrs }))
      ).json()
      const mcpDocs = await invokeMcpTool({
        tools: registry,
        name: "list_documents",
        args: {},
        principal,
        services: container.services,
        sseHub: container.sseHub,
        requestId: "req_parity_1",
      })
      expect(mcpDocs.data).toEqual(restDocs)
    } finally {
      await container.close()
      store.close()
    }
  })

  it("AC-58: tools/list holds only read tools and ask; no tool input is a path, file or URL; x-untrusted fields match the snapshot", () => {
    const tools = buildMcpToolRegistry(V1_ROUTES)
    expect(tools.length).toBeGreaterThanOrEqual(4)

    const forbiddenInputRe = /(?:path|file|url|uri|href)/i
    for (const tool of tools) {
      // Must be read-only or ask (never write/admin)
      expect(tool.readOnly || tool.scope === "ask").toBe(true)
      expect(tool.scope === "read" || tool.scope === "ask").toBe(true)
      // No tool input accepts a path, file, or URL
      const props = (tool.inputSchema.properties as Record<string, unknown> | undefined) ?? {}
      for (const propName of Object.keys(props)) {
        expect(forbiddenInputRe.test(propName), `Tool ${tool.name} has forbidden input '${propName}'`).toBe(false)
      }
    }

    // x-untrusted fields snapshot check
    const snapPath = path.resolve(process.cwd(), "tests/contract/mcp-untrusted.snapshot.json")
    const expected = JSON.parse(readFileSync(snapPath, "utf8")) as Record<string, readonly string[]>
    expect(UNTRUSTED_OUTPUT_FIELDS).toEqual(expected)
  })
})
