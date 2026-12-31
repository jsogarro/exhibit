import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteSearchIndex } from "../../../core/adapters/search-sqlite"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { startBuiltServer, type BuiltServerHandle } from "../../helpers/built-server"

const servers: BuiltServerHandle[] = []
const dirs: string[] = []

async function stopServersAndRemoveDirs(): Promise<void> {
  while (servers.length > 0) await servers.pop()?.stop()
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
}

afterEach(stopServersAndRemoveDirs)

function seededEntropy(seed: number): EntropySource {
  let state = seed >>> 0
  return {
    randomBytes(count: number): Uint8Array {
      const out = new Uint8Array(count)
      for (let i = 0; i < count; i += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        out[i] = (state >>> 24) & 0xff
      }
      return out
    },
  }
}

describe("built server worker-thread vector arm", () => {
  it("AC-40: the built server runs a hybrid POST through the worker-thread vector arm", async () => {
    const dataRoot = mkdtempSync(path.join(os.tmpdir(), "exhibit-e2e-vec-"))
    dirs.push(dataRoot)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(400))
    const prep = await prepareDataRoot(dataRoot, { clock, idGen })

    // Seed catalog + sqlite-vec index with a 768-dim local embedding vector
    const db = new BetterSqlite3(path.join(dataRoot, "catalog.db"))
    const now = clock.now().toISOString()
    const srcId = idGen.next("src")
    const docId = idGen.next("doc")
    const dvId = idGen.next("dv")
    const itmId = idGen.next("itm")
    const itvId = idGen.next("itv")
    const sha = "a".repeat(64)
    db.transaction(() => {
      db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', 'k', ?)").run(prep.defaultWorkspaceId, sha, now)
      db.prepare("insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'U', '{}', 'active', ?, ?)").run(prep.defaultWorkspaceId, srcId, prep.localUserId, now)
      db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'vec.pdf', 'Vec Doc', ?, ?)").run(prep.defaultWorkspaceId, docId, srcId, prep.localUserId, now)
      db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 1, 1, 'published', 1, ?, ?, ?)").run(prep.defaultWorkspaceId, dvId, docId, sha, prep.localUserId, now, now)
      db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, prep.defaultWorkspaceId, docId)
      db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(prep.defaultWorkspaceId, dvId)
      db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(prep.defaultWorkspaceId, itmId, docId, now)
      db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 0, 'chart', 'Worker Thread Vector Hit', 1, 's', 'worker thread vector hit', 'vlm', 'live', ?)").run(prep.defaultWorkspaceId, itvId, itmId, dvId, now)
      db.prepare("insert into index_state (workspace_id, document_version_id, index_name, generation, keyword_state, vector_state, image_state, indexed_docs, updated_at) values (?, ?, 'default', 1, 'ready', 'ready', 'disabled', 1, ?)").run(prep.defaultWorkspaceId, dvId, now)
    })()
    db.close()

    const queryVec = new Float32Array(768)
    queryVec[0] = 1
    const idx = createSqliteSearchIndex({
      dbPath: path.join(dataRoot, "index/index.db"),
      corpusId: prep.corpus.corpusId,
      generation: 1,
      dims: 768,
      modelFingerprint: "local/nomic-embed-text:768",
      useWorkerThread: false,
    })
    await idx.ensure()
    await idx.upsert([
      {
        docId: itvId,
        workspaceId: prep.defaultWorkspaceId,
        corpusId: prep.corpus.corpusId,
        documentId: docId,
        documentVersionId: dvId,
        itemId: itmId,
        kind: "chart",
        title: "Worker Thread Vector Hit",
        text: "worker thread vector hit",
        vector: queryVec,
      },
    ])
    await idx.close()

    // Local stub OpenAI-compatible embeddings server on loopback
    let embedRequests = 0
    const stub = createServer((req, res) => {
      embedRequests += 1
      req.resume()
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json")
        res.end(
          JSON.stringify({
            model: "local/nomic-embed-text",
            data: [{ embedding: Array.from(queryVec) }],
            usage: { prompt_tokens: 5 },
          }),
        )
      })
    })
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve))
    const addr = stub.address() as { port: number }

    try {
      const server = await startBuiltServer({
        appDir: process.cwd(),
        dataRoot,
        env: {
          CS_PRIVACY_LEVEL: "local_only",
          CS_MODEL_BASE_URL: `http://127.0.0.1:${String(addr.port)}`,
        },
      })
      servers.push(server)

      const res = await fetch(`${server.url}/v1/search`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${server.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ q: "semantic only phrase unmatched by fts", mode: "hybrid" }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        data: { itemVersionId: string; matchedOn: string[] }[]
        meta: { mode: string; degraded: boolean }
      }
      expect(embedRequests).toBe(1)
      expect(body.meta.mode).toBe("hybrid")
      expect(body.meta.degraded).toBe(false)
      expect(body.data.map((d) => d.itemVersionId)).toEqual([itvId])
      expect(body.data[0].matchedOn).toContain("vector")
    } finally {
      await new Promise<void>((resolve) => { stub.close(() => { resolve() }) })
    }
  })
})
