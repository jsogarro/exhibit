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
import { routeKey } from "../../../ui/keyboard/route-key"
import { createInitialShortcutState, reduceShortcutKey } from "../../../ui/keyboard/shortcuts"
import { createSearchController, type SearchController } from "../../../ui/results/search-controller"
import { detectMode, resolveQueryMode } from "../../../ui/search/detect-mode"

const TEST_TOKEN = "b".repeat(64)
const DUMMY_KEY = "dummy-key-zero-gateway-test"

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

function seedPaginatedCorpus(params: {
  readonly dbPath: string
  readonly workspaceId: Id<"ws">
  readonly userId: Id<"usr">
  readonly nowIso: string
  readonly idGen: ReturnType<typeof createIdGen>
  readonly count: number
}): Id<"dv"> {
  const db = new BetterSqlite3(params.dbPath)
  const srcId = params.idGen.next("src")
  const docId = params.idGen.next("doc")
  const dvId = params.idGen.next("dv")
  const sha = "c".repeat(64)

  try {
    db.transaction(() => {
      db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1024, 'application/pdf', 'k', ?)").run(params.workspaceId, sha, params.nowIso)
      db.prepare("insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'MVP Paginated', '{}', 'active', ?, ?)").run(params.workspaceId, srcId, params.userId, params.nowIso)
      db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'fsr.pdf', 'Financial Stability Report', ?, ?)").run(params.workspaceId, docId, srcId, params.userId, params.nowIso)
      db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 1024, ?, 'published', 1, ?, ?, ?)").run(params.workspaceId, dvId, docId, sha, params.count, params.userId, params.nowIso, params.nowIso)
      db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, params.workspaceId, docId)

      for (let i = 1; i <= params.count; i += 1) {
        const itmId = params.idGen.next("itm")
        const itvId = params.idGen.next("itv")
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, ?, 'ok')").run(params.workspaceId, dvId, i)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(params.workspaceId, itmId, docId, params.nowIso)
        db.prepare(
          `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at)
           values (?, ?, ?, ?, ?, 0, 'chart', ?, 1, ?, ?, 'fixture', 'live', ?)`,
        ).run(
          params.workspaceId,
          itvId,
          itmId,
          dvId,
          i,
          `Household debt series ${String(i).padStart(2, "0")}`,
          `Household debt overview ${String(i)}`,
          `household debt series ${String(i)}`,
          params.nowIso,
        )
      }
    })()
  } finally {
    db.close()
  }
  return dvId
}

describe("N2 MVP zero-gateway invariant with dummy key and local recording transport", () => {
  it("typing, Enter, question-shaped queries, shortcuts, retry, paging and history make zero gateway attempts while preserving POST /v1/search hybrid API", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-n2-zero-gw-"))
    const clock = { now: () => new Date("2026-12-30T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(92))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const transport = createFakeGatewayTransport((req) => ({
      kind: "ok",
      payload: { embeddings: [Array.from({ length: 1536 }, () => 0.01)] },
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
      const dvId = seedPaginatedCorpus({
        dbPath: path.join(tmp, "catalog.db"),
        workspaceId: prep.defaultWorkspaceId,
        userId: prep.localUserId,
        nowIso: clock.now().toISOString(),
        idGen,
        count: 30,
      })
      const index = container.services.index
      if (!index) throw new Error("index service missing")
      await index.indexKeywordForVersion(
        { workspaceId: prep.defaultWorkspaceId, actor: { kind: "user", userId: prep.localUserId }, requestId: "n2-seed" },
        dvId,
        { vectorPending: false },
      )

      const dispatch = createV1Dispatcher({
        routes: V1_ROUTES,
        port: "3000",
        container,
        getLocalToken: () => TEST_TOKEN,
      })

      let failNextSearch = false
      const recordedHttp: { readonly method: string; readonly path: string }[] = []
      const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = input instanceof Request ? input.url : String(input)
        const fullUrl = new URL(rawUrl, "http://127.0.0.1:3000")
        const method = init?.method ?? "GET"
        recordedHttp.push({ method, path: fullUrl.pathname })
        if (failNextSearch && fullUrl.pathname === "/v1/search") {
          failNextSearch = false
          return new Response(
            JSON.stringify({ type: "about:blank", title: "Injected", status: 500, code: "internal", requestId: "inj" }),
            { status: 500, headers: { "Content-Type": "application/problem+json" } },
          )
        }
        const headers = new Headers(init?.headers)
        headers.set("host", "127.0.0.1:3000")
        headers.set("authorization", `Bearer ${TEST_TOKEN}`)
        return dispatch(new Request(fullUrl.toString(), { method, headers, body: init?.body }))
      }) as typeof fetch

      const controller = createSearchController({ client: createApiClient({ fetchImpl }) })
      try {
        // 1. Typing + 300 ms pause settles with zero gateway calls
        controller.typing({ q: "ho" })
        await new Promise((r) => setTimeout(r, 40))
        controller.typing({ q: "household debt" })
        const typedState = await waitForState(controller, (s) => s.phase === "ready" && (s.data?.hits.length ?? 0) === 24)
        expect(typedState.source).toBe("keyword")
        expect(typedState.data?.nextCursor).toBeTruthy()
        await new Promise((r) => setTimeout(r, 350))

        // 2. Enter (keyword + question-shaped input)
        expect(detectMode("What happened to household debt?")).toBe("search")
        expect(resolveQueryMode("What happened to household debt?", "ask")).toBe("search")
        const beforeEnter = controller.getState().resultVersion
        controller.enter({ q: "household debt" })
        await waitForState(controller, (s) => s.resultVersion > beforeEnter && (s.data?.hits.length ?? 0) === 24)

        const beforeQuestion = controller.getState().resultVersion
        controller.enter({ q: "What happened to household debt?" })
        await waitForState(controller, (s) => s.resultVersion > beforeQuestion && s.phase === "ready")

        // 3. Shortcuts (MVP routes + suppressed Ctrl/Cmd+Enter & hidden G-routes)
        const base = createInitialShortcutState()
        for (const [key, href] of [["l", "/library"], ["s", "/sources"]] as const) {
          const g = reduceShortcutKey(base, { key: "g", nowMs: 100, enabled: true, inTextField: false, modalOpen: false })
          expect(reduceShortcutKey(g.state, { key, nowMs: 200, enabled: true, inTextField: false, modalOpen: false }).action).toEqual({ type: "navigate", href })
        }
        for (const hidden of ["c", "d"]) {
          const g2 = reduceShortcutKey(base, { key: "g", nowMs: 100, enabled: true, inTextField: false, modalOpen: false })
          expect(reduceShortcutKey(g2.state, { key: hidden, nowMs: 200, enabled: true, inTextField: false, modalOpen: false }).action).toBeNull()
        }
        expect(
          routeKey(
            { key: "Enter", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
            { targetTag: "INPUT", targetRole: "combobox", isTextField: true, isInteractive: false, modalOpen: false, inGrid: false, inStage: false, stageZoomPercent: 100, shortcutsEnabled: true },
          ),
        ).toBe("pass")

        // 4. Retry after 500 error on paginated keyword query
        failNextSearch = true
        controller.enter({ q: "household debt" })
        await waitForState(controller, (s) => s.problem?.code === "internal")

        const beforeRetry = controller.getState().resultVersion
        controller.retry()
        const recovered = await waitForState(controller, (s) => s.resultVersion > beforeRetry && s.problem === null)
        expect(recovered.data?.hits).toHaveLength(24)
        expect(recovered.data?.nextCursor).toBeTruthy()

        // 5. Paging (Show more -> 24 + 6 = 30 hits)
        controller.more()
        const paged = await waitForState(controller, (s) => (s.data?.hits.length ?? 0) === 30)
        expect(paged.data?.nextCursor).toBeNull()

        // 6. History (browse -> back to search)
        const beforeBrowse = controller.getState().resultVersion
        controller.browse({})
        await waitForState(controller, (s) => s.resultVersion > beforeBrowse && s.source === "browse")
        const beforeHistorySearch = controller.getState().resultVersion
        controller.enter({ q: "household debt" })
        await waitForState(controller, (s) => s.resultVersion > beforeHistorySearch && s.source === "keyword")

        // Core invariant: ZERO gateway attempts and ZERO POST /v1/search across every MVP operation
        expect(transport.requests).toHaveLength(0)
        expect(recordedHttp.filter((r) => r.method === "POST" && r.path === "/v1/search")).toHaveLength(0)
      } finally {
        controller.dispose()
      }

      // Positive control: advanced POST /v1/search hybrid API remains intact and exercises the recording transport
      const hybridRes = await dispatch(
        new Request("http://127.0.0.1:3000/v1/search", {
          method: "POST",
          headers: {
            host: "127.0.0.1:3000",
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ q: "household debt", mode: "hybrid" }),
        }),
      )
      expect(hybridRes.status).toBe(200)
      expect(transport.requests.length).toBeGreaterThan(0)
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
