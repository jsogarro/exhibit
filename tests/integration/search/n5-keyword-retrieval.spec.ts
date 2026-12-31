import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createIdGen, type EntropySource, type Id } from "../../../core/domain/ids"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { createApiClient } from "../../../ui/api/client"
import { createSearchController, type SearchController } from "../../../ui/results/search-controller"
import { RESULTS_FIXTURE, resultsDocs } from "../../ui/fixtures/results/seed"

const TEST_TOKEN = "d".repeat(64)
const DUMMY_KEY = "dummy-key-n5-keyword-retrieval"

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

async function waitForState(
  controller: SearchController,
  predicate: (state: ReturnType<SearchController["getState"]>) => boolean,
  timeoutMs = 5_000,
): Promise<ReturnType<SearchController["getState"]>> {
  const current = controller.getState()
  if (predicate(current)) return current
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub()
      reject(new Error(`Timed out waiting for controller state: ${JSON.stringify(controller.getState())}`))
    }, timeoutMs)
    const unsub = controller.subscribe(() => {
      const next = controller.getState()
      if (predicate(next)) {
        clearTimeout(timer)
        unsub()
        resolve(next)
      }
    })
  })
}

function seedFrozenResultsCorpus(params: {
  readonly dbPath: string
  readonly workspaceId: Id<"ws">
  readonly userId: Id<"usr">
  readonly nowIso: string
  readonly idGen: ReturnType<typeof createIdGen>
}): { readonly versionIds: readonly Id<"dv">[]; readonly publisherIds: Record<string, Id<"pub">>; readonly documentIds: Record<string, Id<"doc">> } {
  const db = new BetterSqlite3(params.dbPath)
  const sourceId = params.idGen.next("src")
  const versionIds: Id<"dv">[] = []
  const publisherIds: Record<string, Id<"pub">> = {}
  const documentIds: Record<string, Id<"doc">> = {}

  try {
    db.transaction(() => {
      db.prepare("insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'local_folder', 'frozen-results', '{}', 'active', ?, ?)").run(
        params.workspaceId,
        sourceId,
        params.userId,
        params.nowIso,
      )

      let seq = 0
      for (const spec of resultsDocs()) {
        const existingPub = db.prepare("select id from publisher where workspace_id = ? and slug = ?").get(params.workspaceId, spec.publisher.slug) as { readonly id: Id<"pub"> } | undefined
        const publisherId = existingPub?.id ?? params.idGen.next("pub")
        if (!existingPub) {
          db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, ?, ?)").run(params.workspaceId, publisherId, spec.publisher.name, spec.publisher.slug)
        }
        publisherIds[spec.publisher.slug] = publisherId

        const existingSeries = db.prepare("select id from publication_series where workspace_id = ? and slug = ?").get(params.workspaceId, spec.series.slug) as { readonly id: Id<"pser"> } | undefined
        const seriesId = existingSeries?.id ?? params.idGen.next("pser")
        if (!existingSeries) {
          db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug, cadence, detect_rules_json) values (?, ?, ?, ?, ?, 'semiannual', '[]')").run(
            params.workspaceId,
            seriesId,
            publisherId,
            spec.series.name,
            spec.series.slug,
          )
        }

        const editionId = params.idGen.next("edn")
        db.prepare("insert into edition (workspace_id, id, series_id, label, period_date, published_date) values (?, ?, ?, ?, ?, ?)").run(
          params.workspaceId,
          editionId,
          seriesId,
          spec.period.slice(0, 7),
          spec.period,
          spec.period,
        )

        const documentId = params.idGen.next("doc")
        const versionId = params.idGen.next("dv")
        versionIds.push(versionId)
        documentIds[`${spec.publisher.slug}:${spec.period.slice(0, 7)}`] = documentId

        db.prepare(
          `insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, metadata_source, published_version_id, created_by, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, 'user', null, ?, ?)`,
        ).run(params.workspaceId, documentId, sourceId, spec.locator, spec.documentTitle, publisherId, seriesId, editionId, params.userId, params.nowIso)

        seq += 1
        const sha = `sha256-${versionId}`
        db.prepare("insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1024, 'application/pdf', ?, ?)").run(
          params.workspaceId,
          sha,
          `blobs/${sha}.pdf`,
          params.nowIso,
        )
        db.prepare(
          `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at)
           values (?, ?, ?, 1, ?, 1024, ?, 'published', ?, ?, ?, ?)`,
        ).run(params.workspaceId, versionId, documentId, sha, spec.items.length, seq, params.userId, params.nowIso, params.nowIso)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(versionId, params.workspaceId, documentId)

        spec.items.forEach((item, i) => {
          const itemId = params.idGen.next("itm")
          const itemVersionId = params.idGen.next("itv")
          db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, ?, ?)").run(
            params.workspaceId,
            itemId,
            documentId,
            item.kind,
            params.nowIso,
          )
          db.prepare("insert into page (workspace_id, document_version_id, page_no, rotation, has_text, status, items_dropped, warnings_json) values (?, ?, ?, 0, 1, 'ok', 0, '[]')").run(
            params.workspaceId,
            versionId,
            i + 1,
          )
          db.prepare(
            `insert into item_version (
               workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, caption, summary,
               bbox_x, bbox_y, bbox_w, bbox_h, crop_is_page_fallback, search_text, flags_json, extraction_method, extraction_status,
               injection_suspect, status, created_at
             ) values (?, ?, ?, ?, ?, 1, ?, ?, ?, null, ?, 0.1, 0.1, 0.8, 0.4, 0, ?, '{}', 'fixture', 'complete', 0, 'live', ?)`,
          ).run(
            params.workspaceId,
            itemVersionId,
            itemId,
            versionId,
            i + 1,
            item.kind,
            item.title,
            item.titlePrinted ? 1 : 0,
            item.summary,
            `${item.title} ${item.summary}`,
            params.nowIso,
          )
        })
      }
    })()
  } finally {
    db.close()
  }
  return { versionIds, publisherIds, documentIds }
}

describe("N5 keyword retrieval against the frozen results fixture", () => {
  it("matches by institution, report, title and year on page one, enforces filter membership, recovers from no matches, and makes zero gateway calls", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-n5-kw-fixture-"))
    const clock = { now: () => new Date("2026-12-31T05:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(505))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const transport = createFakeGatewayTransport((req) => ({
      kind: "ok",
      payload: { embeddings: [Array.from({ length: 256 }, () => 0.01)] },
      actualModel: req.model,
      actualProvider: req.provider.order[0] ?? "recording",
      inputTokens: 8,
      outputTokens: 0,
      providerCostUsd: 0,
      latencyMs: 1,
    }))
    const { config } = loadConfig({ CS_DATA_ROOT: tmp, OPENROUTER_API_KEY: DUMMY_KEY })
    const container = compose(config, { clock, idGen, role: "worker", gatewayTransport: transport })

    try {
      const { versionIds, publisherIds, documentIds } = seedFrozenResultsCorpus({
        dbPath: path.join(tmp, "catalog.db"),
        workspaceId: prep.defaultWorkspaceId,
        userId: prep.localUserId,
        nowIso: clock.now().toISOString(),
        idGen,
      })
      const index = container.services.index
      if (!index) throw new Error("index service missing")
      for (const dvId of versionIds) {
        await index.indexKeywordForVersion(
          { workspaceId: prep.defaultWorkspaceId, actor: { kind: "user", userId: prep.localUserId }, requestId: `n5-${dvId}` },
          dvId,
          { vectorPending: false },
        )
      }

      const dispatch = createV1Dispatcher({
        routes: V1_ROUTES,
        port: "3000",
        container,
        getLocalToken: () => TEST_TOKEN,
      })

      let failNext = false
      const postCalls: string[] = []
      const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = input instanceof Request ? input.url : String(input)
        const fullUrl = new URL(rawUrl, "http://127.0.0.1:3000")
        const method = init?.method ?? "GET"
        if (method === "POST" && fullUrl.pathname === "/v1/search") postCalls.push(fullUrl.toString())
        if (failNext && fullUrl.pathname === "/v1/search") {
          failNext = false
          return new Response(
            JSON.stringify({ type: "about:blank", title: "Injected", status: 500, code: "internal", requestId: "n5-err" }),
            { status: 500, headers: { "Content-Type": "application/problem+json" } },
          )
        }
        const headers = new Headers(init?.headers)
        headers.set("host", "127.0.0.1:3000")
        headers.set("authorization", `Bearer ${TEST_TOKEN}`)
        return dispatch(new Request(fullUrl.toString(), { method, headers, body: init?.body }))
      }) as typeof fetch

      const controller = createSearchController({ client: createApiClient({ fetchImpl }) })
      const runEnter = async (req: Parameters<SearchController["enter"]>[0]) => {
        const prev = controller.getState().resultVersion
        controller.enter(req)
        return waitForState(controller, (s) => s.resultVersion > prev && s.phase === "ready")
      }

      try {
        // 1. Institution queries put expected institution items on page one
        const boe = await runEnter({ q: "BoE" })
        expect(boe.data?.hits.length).toBeGreaterThan(0)
        expect(boe.data?.hits.every((h) => h.publisherName === "BoE")).toBe(true)

        const fed = await runEnter({ q: "Fed" })
        expect(fed.data?.hits.length).toBe(24)
        expect(fed.data?.hits.every((h) => h.publisherName === "Fed")).toBe(true)

        // 2. Report queries put expected report items on page one
        const ccr = await runEnter({ q: "Credit Conditions Review" })
        expect(ccr.data?.hits.length).toBeGreaterThan(0)
        expect(ccr.data?.hits.every((h) => h.documentTitle === "Credit Conditions Review")).toBe(true)

        const fsr = await runEnter({ q: "Financial Stability Report" })
        expect(fsr.data?.hits.length).toBe(24)
        expect(fsr.data?.hits.every((h) => h.documentTitle === "Financial Stability Report")).toBe(true)

        // 3. Exact title queries rank the expected item on page one
        const arrears = await runEnter({ q: RESULTS_FIXTURE.tableTitle })
        expect(arrears.data?.hits[0]?.title).toBe(RESULTS_FIXTURE.tableTitle)

        const unprinted = await runEnter({ q: RESULTS_FIXTURE.unprintedTitle })
        expect(unprinted.data?.hits.some((h) => h.title === RESULTS_FIXTURE.unprintedTitle)).toBe(true)

        const boe15 = await runEnter({ q: "Mortgage lending outlook 15" })
        expect(boe15.data?.hits[0]?.title).toBe("Mortgage lending outlook 15")

        // 4. Year queries + edition filters return matching-year items on page one
        const year2024 = await runEnter({ q: "household debt", from: "2024-01", to: "2024-12" })
        expect(year2024.data?.hits).toHaveLength(12)
        expect(year2024.data?.hits.every((h) => h.editionPeriod?.startsWith("2024-"))).toBe(true)
        expect(year2024.data?.hits.some((h) => h.title === RESULTS_FIXTURE.tableTitle)).toBe(true)

        const yearText2023 = await runEnter({ q: "Fed 2023" })
        expect(yearText2023.data?.hits.length).toBeGreaterThanOrEqual(12)
        expect(yearText2023.data?.hits.slice(0, 12).every((h) => h.publisherName === "Fed" && h.editionPeriod?.startsWith("2023-"))).toBe(true)

        const yearFiltered2023 = await runEnter({ q: "Fed", from: "2023-01", to: "2023-12" })
        expect(yearFiltered2023.data?.hits).toHaveLength(12)
        expect(yearFiltered2023.data?.hits.every((h) => h.publisherName === "Fed" && h.editionPeriod?.startsWith("2023-"))).toBe(true)

        // 5. Filter membership: kind=table, publisher=BoE + 2025, and single documentId
        const tableOnly = await runEnter({ q: "household debt", kind: "table" })
        expect(tableOnly.data?.hits.map((h) => h.title)).toEqual([RESULTS_FIXTURE.tableTitle])

        const boe2025 = await runEnter({ q: "mortgage", publisher: publisherIds.boe, from: "2025-01", to: "2025-12" })
        expect(boe2025.data?.hits).toHaveLength(15)
        expect(boe2025.data?.hits.every((h) => h.publisherName === "BoE" && h.editionPeriod?.startsWith("2025-"))).toBe(true)

        const singleDocId = documentIds["fed:2024-05"]
        const singleDoc = await runEnter({ q: "household debt", doc: singleDocId })
        expect(singleDoc.data?.hits).toHaveLength(6)
        expect(singleDoc.data?.hits.every((h) => h.documentId === singleDocId)).toBe(true)

        // 6. Recovery from no matches (filtered empty -> clear filters; unmatched query -> valid query)
        const filteredEmpty = await runEnter({ q: "mortgage", kind: "table", from: "2020-01", to: "2020-12" })
        expect(filteredEmpty.data?.hits).toHaveLength(0)
        const recoveredFiltered = await runEnter({ q: "mortgage" })
        expect(recoveredFiltered.data?.hits).toHaveLength(24)

        const queryEmpty = await runEnter({ q: "zzzzqx" })
        expect(queryEmpty.data?.hits).toHaveLength(0)
        const recoveredQuery = await runEnter({ q: RESULTS_FIXTURE.tableTitle })
        expect(recoveredQuery.data?.hits[0]?.title).toBe(RESULTS_FIXTURE.tableTitle)

        // 7. Regression: typing, retry, paging (24 -> 30) and history with zero gateway calls
        controller.typing({ q: "household debt" })
        const typed = await waitForState(controller, (s) => (s.data?.hits.length ?? 0) === 24 && s.source === "keyword")
        expect(typed.data?.nextCursor).toBeTruthy()

        failNext = true
        controller.enter({ q: "household debt" })
        await waitForState(controller, (s) => s.problem?.code === "internal")
        const beforeRetry = controller.getState().resultVersion
        controller.retry()
        const retried = await waitForState(controller, (s) => s.resultVersion > beforeRetry && s.problem === null)
        expect(retried.data?.hits).toHaveLength(24)

        controller.more()
        const paged = await waitForState(controller, (s) => (s.data?.hits.length ?? 0) === 30)
        expect(paged.data?.nextCursor).toBeNull()

        const beforeBrowse = controller.getState().resultVersion
        controller.browse({})
        await waitForState(controller, (s) => s.resultVersion > beforeBrowse && s.source === "browse")
        await runEnter({ q: "household debt" })

        expect(postCalls).toEqual([])
        expect(transport.requests).toHaveLength(0)
      } finally {
        controller.dispose()
      }
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
