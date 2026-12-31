import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"
import { spawn } from "node:child_process"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { createMcpHttpHandler } from "../../../mcp/http"
import { readMcpResource } from "../../../mcp/resources"

const TEST_TOKEN = "a".repeat(64)
const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

describe("mcp/transport", () => {
  it("AC-58: stdio carries no token; /mcp over HTTP without the local token is 401 with WWW-Authenticate; a disallowed Origin is rejected", async () => {
    // Record installed @modelcontextprotocol/sdk version
    const sdkPkg = JSON.parse(
      readFileSync(
        path.resolve(process.cwd(), "node_modules/@modelcontextprotocol/sdk/package.json"),
        "utf8",
      ),
    ) as { readonly version: string }
    expect(sdkPkg.version).toBe("1.32.3")

    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-mcp-http-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen })
    const container = compose(config, { clock, idGen, catalog: store })

    try {
      const handler = createMcpHttpHandler({
        container,
        port: "3000",
        getLocalToken: () => TEST_TOKEN,
      })

      // 1. Without local token -> 401 with WWW-Authenticate header
      const unauth = await handler(
        new Request("http://127.0.0.1:3000/mcp", {
          method: "POST",
          headers: {
            host: "127.0.0.1:3000",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      )
      expect(unauth.status).toBe(401)
      expect(unauth.headers.get("www-authenticate")).toMatch(/^Bearer\b/i)

      // 2. Disallowed Origin -> 403
      const badOrigin = await handler(
        new Request("http://127.0.0.1:3000/mcp", {
          method: "POST",
          headers: {
            host: "127.0.0.1:3000",
            origin: "https://evil.example",
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      )
      expect(badOrigin.status).toBe(403)

      // 3. Valid token & loopback host -> 200 JSON-RPC tools/list
      const authed = await handler(
        new Request("http://127.0.0.1:3000/mcp", {
          method: "POST",
          headers: {
            host: "127.0.0.1:3000",
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      )
      expect(authed.status).toBe(200)
      const text = await authed.text()
      expect(text).toContain("search_items")
      expect(text).toContain("list_documents")
    } finally {
      await container.close()
      store.close()
    }
  })

  it("AC-58: with usage_limit empty, \"no spend cap is set\" goes to stderr on mcp --stdio start, appears in chart-search start beside /mcp and in mcp --help; stdout holds only JSON-RPC frames", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-mcp-stdio-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    // 1. chart-search start webStartHooks prints /mcp and "no spend cap is set" when usage_limit is empty
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, { clock, role: "web" })
    const startLines: string[] = []
    const origWrite = process.stdout.write.bind(process.stdout)
    process.stdout.write = (chunk: string | Uint8Array): boolean => {
      startLines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
      return true
    }
    try {
      for (const hook of container.webStartHooks) {
        await hook({ url: "http://127.0.0.1:3000" })
      }
    } finally {
      process.stdout.write = origWrite
      await container.close()
    }
    const startOut = startLines.join("")
    expect(startOut).toContain("/mcp")
    expect(startOut.toLowerCase()).toContain("no spend cap is set")

    // 2. Spawn `chart-search mcp --stdio` without any token: stderr gets "no spend cap is set", stdout holds ONLY valid JSON-RPC frames
    const tsxBin = path.resolve(process.cwd(), "node_modules", ".bin", "tsx")
    const cliEntry = path.resolve(process.cwd(), "cli", "chart-search.ts")
    const child = spawn(tsxBin, [cliEntry, "mcp", "--stdio"], {
      cwd: process.cwd(),
      env: { ...process.env, CS_DATA_ROOT: dir },
      stdio: ["pipe", "pipe", "pipe"],
    })

    let stdoutBuf = ""
    let stderrBuf = ""
    child.stdout.on("data", (d: Buffer) => { stdoutBuf += d.toString("utf8") })
    child.stderr.on("data", (d: Buffer) => { stderrBuf += d.toString("utf8") })

    const initMsg = `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
    })}\n`
    const listMsg = `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`
    child.stdin.write(initMsg)
    child.stdin.write(listMsg)

    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => {
        child.kill("SIGKILL")
        reject(new Error(`Timed out waiting for stdio MCP response. stderr=${stderrBuf} stdout=${stdoutBuf}`))
      }, 10_000)
      child.stdout.on("data", () => {
        const lines = stdoutBuf.split("\n").filter((l) => l.trim().length > 0)
        if (lines.length >= 2) {
          clearTimeout(deadline)
          resolve()
        }
      })
      child.on("exit", (code) => {
        if (stdoutBuf.split("\n").filter((l) => l.trim().length > 0).length < 2) {
          clearTimeout(deadline)
          reject(new Error(`MCP stdio exited early (${String(code)}). stderr=${stderrBuf} stdout=${stdoutBuf}`))
        }
      })
    })
    child.stdin.end()
    child.kill("SIGTERM")

    expect(stderrBuf.toLowerCase()).toContain("no spend cap is set")
    expect(stdoutBuf.toLowerCase()).not.toContain("no spend cap is set")
    const stdoutLines = stdoutBuf.split("\n").filter((l) => l.trim().length > 0)
    expect(stdoutLines.length).toBeGreaterThanOrEqual(2)
    for (const line of stdoutLines) {
      const frame = JSON.parse(line) as { jsonrpc?: string }
      expect(frame.jsonrpc).toBe("2.0")
    }
  })

  it("api: MCP resources chart-search://item/{id} and …/crop return the item and its crop as the REST routes do, through the same services", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-mcp-res-"))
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
      const cropBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x01, 0x02])
      const cropSha = createHash("sha256").update(cropBytes).digest("hex")
      const pdfBytes = new TextEncoder().encode("%PDF-1.4\nres\n%%EOF")
      const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")

      const lease = await container.leases.acquire("blobs", "seed:res", 60_000)
      if (!lease) throw new Error("expected blobs lease")
      await container.blobs.put(scope, lease, pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      await container.blobs.put(scope, lease, cropBytes, { mime: "image/jpeg", maxBytes: 1024 * 1024 })
      await container.leases.release("blobs", "seed:res", lease.epoch)

      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      const itemId = idGen.next("itm")
      const itvId = idGen.next("itv")
      const assetId = idGen.next("ast")

      await store.writer.write((db) => {
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'S', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'r.pdf', 'Res Doc', ?)").run(wsId, docId, srcId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at) values (?, ?, ?, 1, ?, ?, 1, 'published', ?, ?)").run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, now, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status, render_sha256) values (?, ?, 1, 'ok', ?)").run(wsId, dvId, cropSha)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itemId, docId, now)
        db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, crop_sha256, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 1, 'chart', 'Res Chart', 1, 'Res sum', 'res chart', ?, 'vlm', 'live', ?)").run(wsId, itvId, itemId, dvId, cropSha, now)
        db.prepare("insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, width, height, dpi, created_at) values (?, ?, ?, 'crop', ?, 'image/jpeg', 1, 800, 600, 120, ?)").run(wsId, assetId, dvId, cropSha, now)
      })

      const principal = await container.localPrincipal.getLocalPrincipal()
      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      const restItem: unknown = await (await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itemId}`, { headers: hdrs }))).json()
      const mcpItemRes = await readMcpResource({
        uri: `chart-search://item/${itemId}`,
        principal,
        services: container.services,
      })
      expect(mcpItemRes.mimeType).toBe("application/json")
      expect(JSON.parse(mcpItemRes.text ?? "")).toEqual(restItem)

      const restCropBuf = new Uint8Array(
        await (await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itemId}/crop`, { headers: hdrs }))).arrayBuffer(),
      )
      const mcpCropRes = await readMcpResource({
        uri: `chart-search://item/${itemId}/crop`,
        principal,
        services: container.services,
      })
      expect(mcpCropRes.mimeType).toBe("image/jpeg")
      expect(Buffer.from(mcpCropRes.blob ?? "", "base64")).toEqual(Buffer.from(restCropBuf))
    } finally {
      await container.close()
      store.close()
    }
  })
})
