import { mkdtempSync, rmSync, statSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import {
  mapGoldQueriesToCatalog,
  runG6Eval,
  type R32GoldQuery,
} from "../../../bench/vector/g6-runner"
import { createSqliteSearchIndex } from "../../../core/adapters/search-sqlite"
import type { Id } from "../../../core/domain/ids"
import { wilson } from "../../../core/domain/stats"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function seedSyntheticCatalog(dbPath: string): void {
  const db = new BetterSqlite3(dbPath)
  db.exec(`
    CREATE TABLE document (
      workspace_id TEXT NOT NULL,
      id TEXT NOT NULL,
      locator TEXT NOT NULL,
      published_version_id TEXT,
      deleted_at TEXT
    );
    CREATE TABLE document_version (
      workspace_id TEXT NOT NULL,
      id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      pdf_sha256 TEXT NOT NULL,
      state TEXT NOT NULL
    );
    CREATE TABLE item_version (
      workspace_id TEXT NOT NULL,
      id TEXT NOT NULL,
      document_version_id TEXT NOT NULL,
      page_no INTEGER NOT NULL,
      ordinal INTEGER NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL
    );
  `)
  db.prepare("INSERT INTO document VALUES ('ws_1', 'doc_1', 'bank-a.pdf', 'dv_1', NULL)").run()
  db.prepare("INSERT INTO document VALUES ('ws_1', 'doc_del', 'deleted.pdf', 'dv_del', '2026-01-01T00:00:00Z')").run()
  db.prepare("INSERT INTO document_version VALUES ('ws_1', 'dv_1', 'doc_1', 'sha_a', 'published')").run()
  db.prepare("INSERT INTO document_version VALUES ('ws_1', 'dv_old', 'doc_1', 'sha_a', 'superseded')").run()
  db.prepare("INSERT INTO document_version VALUES ('ws_1', 'dv_del', 'doc_del', 'sha_del', 'published')").run()

  const insItem = db.prepare("INSERT INTO item_version VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
  insItem.run("ws_1", "itv_a0", "dv_1", 10, 0, "table", "Overview Table", "live")
  insItem.run("ws_1", "itv_a1", "dv_1", 10, 1, "table", "Alpha Capital Ratios", "live")
  insItem.run("ws_1", "itv_a2", "dv_1", 12, 2, "chart", "Beta Revenue Growth 2023", "live")
  insItem.run("ws_1", "itv_old", "dv_old", 10, 1, "table", "Alpha Capital Ratios", "superseded")
  insItem.run("ws_1", "itv_del", "dv_del", 5, 0, "table", "Deleted Doc Table", "live")
  db.close()
}

async function seedSyntheticIndex(dbPath: string, itemCount: number): Promise<void> {
  const idx = createSqliteSearchIndex({
    dbPath,
    corpusId: "cor_01J00000000000000000000001",
    generation: 1,
    dims: 4,
    modelFingerprint: "test:4",
    useWorkerThread: false,
  })
  await idx.ensure()
  const docs = []
  for (let i = 1; i <= itemCount; i += 1) {
    const suffix = String(i).padStart(2, "0")
    docs.push({
      docId: `itv_01J000000000000000000000${suffix}` as Id<"itv">,
      workspaceId: "ws_01J00000000000000000000001" as Id<"ws">,
      corpusId: "cor_01J00000000000000000000001",
      documentId: "doc_01J00000000000000000000001" as Id<"doc">,
      documentVersionId: "dv_01J00000000000000000000001" as Id<"dv">,
      itemId: `itm_01J000000000000000000000${suffix}` as Id<"itm">,
      kind: "table" as const,
      title: `Metric Schedule ${suffix}`,
      text: `Metric Schedule ${suffix} value ${String(1000 + i)},500 ratio ${String(i)}.25%`,
    })
  }
  await idx.upsert(docs)
  await idx.close()
}

function makeG6Queries(hitCount: number) {
  return Array.from({ length: 10 }, (_, idx) => {
    const n = idx + 1
    const suffix = String(n).padStart(2, "0")
    const isHit = n <= hitCount
    return {
      id: `q${suffix}`,
      query: isHit ? `Schedule ${suffix} ${String(1000 + n)},500 ${String(n)}.25%` : "nonexistent token xyz 99999",
      expectedItemVersionIds: [`itv_01J000000000000000000000${suffix}`],
      unmapped: false,
      matchMethods: ["exact_title"],
    }
  })
}

describe("bench/vector/g6-runner", () => {
  it("maps R32 gold references to live catalog items by ordinal and title fallback, flagging unmapped refs", () => {
    const dir = makeTempDir("exhibit-g6-map-")
    const catalogPath = path.join(dir, "catalog.db")
    seedSyntheticCatalog(catalogPath)

    const gold: readonly R32GoldQuery[] = [
      {
        id: "q01",
        query: "Alpha capital 13.37%",
        gold_refs: [{ docSha256: "sha_a", page: 10, regionOrdinal: 1, titleFingerprint: "alpha capital ratios" }],
      },
      {
        id: "q02",
        query: "Beta revenue 2023",
        gold_refs: [{ docSha256: "sha_a", page: 12, regionOrdinal: 0, titleFingerprint: "beta revenue growth 2023" }],
      },
      {
        id: "q03",
        query: "Deleted doc item",
        gold_refs: [{ docSha256: "sha_del", page: 5, regionOrdinal: 0, titleFingerprint: "deleted doc table" }],
      },
    ]

    const mapped = mapGoldQueriesToCatalog(catalogPath, gold)
    expect(mapped).toHaveLength(3)
    expect(mapped[0].expectedItemVersionIds).toEqual(["itv_a1"])
    expect(mapped[0].unmapped).toBe(false)
    expect(mapped[1].expectedItemVersionIds).toEqual(["itv_a2"])
    expect(mapped[1].unmapped).toBe(false)
    expect(mapped[2].expectedItemVersionIds).toEqual([])
    expect(mapped[2].unmapped).toBe(true)
  })

  it("evaluates G6 hit@1 against the 7/10 floor using decide.ts evaluateG6 without modifying index.db", async () => {
    const dir = makeTempDir("exhibit-g6-eval-")
    const indexPath = path.join(dir, "index.db")
    await seedSyntheticIndex(indexPath, 10)
    const beforeMtimeMs = statSync(indexPath).mtimeMs

    const passRes = runG6Eval({ indexDbPath: indexPath, queries: makeG6Queries(7) })
    expect(passRes.hits).toBe(7)
    expect(passRes.total).toBe(10)
    expect(passRes.passed).toBe(true)
    expect(passRes.hitAt1).toBeCloseTo(0.7, 6)
    expect(passRes.wilsonInterval).toEqual(wilson(7, 10))
    expect(passRes.unmappedCount).toBe(0)
    expect(passRes.perQuery).toHaveLength(10)
    expect(passRes.perQuery[0].hitAt1).toBe(true)
    expect(passRes.perQuery[9].hitAt1).toBe(false)

    const failRes = runG6Eval({ indexDbPath: indexPath, queries: makeG6Queries(6) })
    expect(failRes.hits).toBe(6)
    expect(failRes.total).toBe(10)
    expect(failRes.passed).toBe(false)
    expect(failRes.wilsonInterval).toEqual(wilson(6, 10))

    expect(statSync(indexPath).mtimeMs).toBe(beforeMtimeMs)
  })

  it("scores item hits at ranks one and three and misses for absent or empty gold", async () => {
    const indexDbPath = path.join(makeTempDir("exhibit-g6-ranks-"), "index.db")
    await seedSyntheticIndex(indexDbPath, 3)
    const [first, , third, absent, empty] = makeG6Queries(5)
    const queries = [first, third, absent, { ...empty, expectedItemVersionIds: [] }]
      .map(query => ({ ...query, query: "Metric Schedule" }))
    const { perQuery } = runG6Eval({ indexDbPath, queries })
    expect(perQuery.map(({ rank, hitAt1, hitAt5 }) => ({ rank, hitAt1, hitAt5 }))).toEqual([
      { rank: 1, hitAt1: true, hitAt5: true },
      { rank: 3, hitAt1: false, hitAt5: true },
      { rank: null, hitAt1: false, hitAt5: false },
      { rank: null, hitAt1: false, hitAt5: false },
    ])
  })

  it("uses OR fallback when a multi-token number query has zero AND matches", async () => {
    const dir = makeTempDir("exhibit-g6-or-")
    const indexPath = path.join(dir, "index.db")
    await seedSyntheticIndex(indexPath, 3)

    const res = runG6Eval({
      indexDbPath: indexPath,
      queries: [
        {
          id: "q01",
          query: "PublisherName Schedule 02 1002,500 2.25%",
          expectedItemVersionIds: ["itv_01J00000000000000000000002"],
          unmapped: false,
          matchMethods: ["exact_title"],
        },
      ],
    })
    expect(res.hits).toBe(1)
    expect(res.perQuery[0].matchedVia).toBe("OR")
  })
})
