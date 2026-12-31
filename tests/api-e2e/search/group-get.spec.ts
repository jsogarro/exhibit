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

function dumpCatalog(dbPath: string): string {
  const db = new BetterSqlite3(dbPath, { readonly: true })
  try {
    const tables = db
      .prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name")
      .all() as { name: string }[]
    const out: Record<string, unknown[]> = {}
    for (const { name } of tables) out[name] = db.prepare(`select * from "${name}"`).all()
    return JSON.stringify(out)
  } finally {
    db.close()
  }
}

describe("built server GET keyword search with groupBy=document", () => {
  it("AC-44: GET /v1/search?mode=keyword&groupBy=document groups by document with no gateway call and no write", async () => {
    const dataRoot = mkdtempSync(path.join(os.tmpdir(), "exhibit-e2e-grp-"))
    dirs.push(dataRoot)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(441))
    const prep = await prepareDataRoot(dataRoot, { clock, idGen })

    const db = new BetterSqlite3(path.join(dataRoot, "catalog.db"))
    const now = clock.now().toISOString()
    const srcId = idGen.next("src")
    const doc1 = idGen.next("doc")
    const doc2 = idGen.next("doc")
    const dv1 = idGen.next("dv")
    const dv2 = idGen.next("dv")
    const itm1 = idGen.next("itm")
    const itm2 = idGen.next("itm")
    const itm3 = idGen.next("itm")
    const itv1 = idGen.next("itv")
    const itv2 = idGen.next("itv")
    const itv3 = idGen.next("itv")
    const sha1 = "a".repeat(64)
    const sha2 = "b".repeat(64)

    db.transaction(() => {
      db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', 'k1', ?), (?, ?, 1, 'application/pdf', 'k2', ?)").run(prep.defaultWorkspaceId, sha1, now, prep.defaultWorkspaceId, sha2, now)
      db.prepare("insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'U', '{}', 'active', ?, ?)").run(prep.defaultWorkspaceId, srcId, prep.localUserId, now)
      db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'a.pdf', 'Doc A', ?, ?), (?, ?, ?, 'b.pdf', 'Doc B', ?, ?)").run(prep.defaultWorkspaceId, doc1, srcId, prep.localUserId, now, prep.defaultWorkspaceId, doc2, srcId, prep.localUserId, now)
      db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 1, 1, 'published', 1, ?, ?, ?), (?, ?, ?, 1, ?, 1, 1, 'published', 2, ?, ?, ?)").run(prep.defaultWorkspaceId, dv1, doc1, sha1, prep.localUserId, now, now, prep.defaultWorkspaceId, dv2, doc2, sha2, prep.localUserId, now, now)
      db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dv1, prep.defaultWorkspaceId, doc1)
      db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dv2, prep.defaultWorkspaceId, doc2)
      db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok'), (?, ?, 1, 'ok')").run(prep.defaultWorkspaceId, dv1, prep.defaultWorkspaceId, dv2)
      db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?), (?, ?, ?, 'table', ?), (?, ?, ?, 'chart', ?)").run(prep.defaultWorkspaceId, itm1, doc1, now, prep.defaultWorkspaceId, itm2, doc2, now, prep.defaultWorkspaceId, itm3, doc1, now)
      db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 0, 'chart', 'GDP A1', 1, 's', 'gdp growth forecast a1', 'vlm', 'live', ?), (?, ?, ?, ?, 1, 0, 'table', 'GDP B1', 1, 's', 'gdp growth forecast b1', 'vlm', 'live', ?), (?, ?, ?, ?, 1, 1, 'chart', 'GDP A2', 1, 's', 'gdp growth forecast a2', 'vlm', 'live', ?)").run(prep.defaultWorkspaceId, itv1, itm1, dv1, now, prep.defaultWorkspaceId, itv2, itm2, dv2, now, prep.defaultWorkspaceId, itv3, itm3, dv1, now)
    })()
    db.close()

    const idx = createSqliteSearchIndex({
      dbPath: path.join(dataRoot, "index/index.db"),
      corpusId: prep.corpus.corpusId,
      generation: 1,
      dims: 256,
      modelFingerprint: "openai/text-embedding-3-small:256",
      useWorkerThread: false,
    })
    await idx.ensure()
    await idx.upsert([
      { docId: itv1, workspaceId: prep.defaultWorkspaceId, corpusId: prep.corpus.corpusId, documentId: doc1, documentVersionId: dv1, itemId: itm1, kind: "chart", title: "GDP A1", text: "gdp growth forecast a1" },
      { docId: itv2, workspaceId: prep.defaultWorkspaceId, corpusId: prep.corpus.corpusId, documentId: doc2, documentVersionId: dv2, itemId: itm2, kind: "table", title: "GDP B1", text: "gdp growth forecast b1" },
      { docId: itv3, workspaceId: prep.defaultWorkspaceId, corpusId: prep.corpus.corpusId, documentId: doc1, documentVersionId: dv1, itemId: itm3, kind: "chart", title: "GDP A2", text: "gdp growth forecast a2" },
    ])
    await idx.close()

    const server = await startBuiltServer({ appDir: process.cwd(), dataRoot })
    servers.push(server)

    const before = dumpCatalog(path.join(dataRoot, "catalog.db"))
    const res = await fetch(`${server.url}/v1/search?q=gdp&mode=keyword&groupBy=document`, {
      method: "GET",
      headers: { authorization: `Bearer ${server.token}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      groups: readonly { documentId: string; hits: readonly { itemVersionId: string }[] }[]
      meta: { mode: string }
    }
    expect(body.meta.mode).toBe("keyword")
    expect(body.groups).toHaveLength(2)
    const g1 = body.groups.find((g) => g.documentId === doc1)
    const g2 = body.groups.find((g) => g.documentId === doc2)
    expect(g1?.hits).toHaveLength(2)
    expect(g2?.hits).toHaveLength(1)
    expect(dumpCatalog(path.join(dataRoot, "catalog.db"))).toBe(before)
  })
})
