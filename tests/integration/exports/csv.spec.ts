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
import { V1_ROUTES } from "../../../http/routes"

const TEST_TOKEN = "a".repeat(64)
const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

describe("exports/csv", () => {
  it("AC-79: CSV and TSV prefix formula-leading characters, put units and periods in headers, end with a source row and carry each value's status", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-csv-export-"))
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
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId }, requestId: "seed-csv" }

      const rawTablePage = JSON.parse(
        readFileSync(path.join(process.cwd(), "tests/fixtures/canonical/table-page.json"), "utf8"),
      ) as CanonicalPage

      const srcId = idGen.next("src")
      const pubId = idGen.next("pub")
      const pserId = idGen.next("pser")
      const ednId = idGen.next("edn")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      const itemId = idGen.next("itm")
      const itvId = idGen.next("itv")
      const artId = idGen.next("art")

      // Add formula-leading characters (=, +, -, @, tab, CR) and mixed statuses to the canonical table
      const tableItem = rawTablePage.items[0]
      const baseTable = tableItem.table
      if (!baseTable) throw new Error("expected table fixture")
      const formulaTablePage: CanonicalPage = {
        ...rawTablePage,
        workspaceId: wsId,
        documentId: docId,
        documentVersionId: dvId,
        items: [
          {
            ...tableItem,
            itemId,
            itemVersionId: itvId,
            provenanceBadge: "mixed",
            table: {
              ...baseTable,
              nRows: 7,
              nCols: 3,
              cells: [
                ...baseTable.cells.slice(0, 3),
                { ...baseTable.cells[3], id: `${itvId}.r1c0`, row: 1, col: 0, text: "=CMD('calc')" },
                { ...baseTable.cells[4], id: `${itvId}.r1c1`, row: 1, col: 1, text: "=1+1", value: 2, status: "labelled" },
                { ...baseTable.cells[5], id: `${itvId}.r1c2`, row: 1, col: 2, text: "+2+2", value: 4, status: "interpolated" },
                { ...baseTable.cells[3], id: `${itvId}.r2c0`, row: 2, col: 0, text: "-3-3" },
                { ...baseTable.cells[4], id: `${itvId}.r2c1`, row: 2, col: 1, text: "@SUM(A1:A2)", value: null, sign: "na", status: "unresolved" },
                { ...baseTable.cells[5], id: `${itvId}.r2c2`, row: 2, col: 2, text: "\t=HYPERLINK()", value: null, sign: "na", status: "labelled" },
                { ...baseTable.cells[3], id: `${itvId}.r3c0`, row: 3, col: 0, text: "\r=EVIL()" },
                { ...baseTable.cells[4], id: `${itvId}.r3c1`, row: 3, col: 1, text: "100.0", value: 100, status: "labelled" },
                { ...baseTable.cells[5], id: `${itvId}.r3c2`, row: 3, col: 2, text: "-15.0", value: -15, sign: "neg", status: "interpolated" },
              ],
            },
          },
        ],
      }

      const lease = await container.leases.acquire("blobs", "seed:csv", 60_000)
      if (!lease) throw new Error("expected blobs lease")
      const pdfBytes = new TextEncoder().encode("%PDF-1.4\ncsv\n%%EOF")
      const pdfRef = await container.blobs.put(scope, lease, pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      const pageBytes = new TextEncoder().encode(JSON.stringify(formulaTablePage))
      const pageRef = await container.blobs.put(scope, lease, pageBytes, { mime: "application/json", maxBytes: 1024 * 1024 })
      await container.leases.release("blobs", "seed:csv", lease.epoch)

      await store.writer.write((db) => {
        db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, 'Central Bank', 'central-bank')").run(wsId, pubId)
        db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug) values (?, ?, ?, 'FSR', 'fsr')").run(wsId, pserId, pubId)
        db.prepare("insert into edition (workspace_id, id, series_id, label, period_date, published_date) values (?, ?, ?, '2025-Q1', '2025-03-31', '2025-04-15')").run(wsId, ednId, pserId)
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, nowIso)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_at) values (?, ?, ?, 'fsr.pdf', 'Financial Stability Report', ?, ?, ?, ?)").run(wsId, docId, srcId, pubId, pserId, ednId, nowIso)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at) values (?, ?, ?, 1, ?, ?, 1, 'published', ?, ?)").run(wsId, dvId, docId, pdfRef.sha256, pdfBytes.byteLength, nowIso, nowIso)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
        db.prepare("insert into extraction_artifact (workspace_id, id, extractor_fingerprint, render_sha256, schema_version, blob_sha256, status, created_at) values (?, ?, 'fp1', ?, 1, ?, 'ok', ?)").run(wsId, artId, pageRef.sha256, pageRef.sha256, nowIso)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status, artifact_id) values (?, ?, 1, 'ok', ?)").run(wsId, dvId, artId)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)").run(wsId, itemId, docId, nowIso)
        db.prepare(
          `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
           values (?, ?, ?, ?, 1, 0, 'table', 'Consolidated Revenue and Operating Income', 1, 'sum', 'rev', 'text_layer', 'complete', 'mixed', 'live', ?)`,
        ).run(wsId, itvId, itemId, dvId, nowIso)
      })

      const dispatch = createV1Dispatcher({
        routes: V1_ROUTES,
        port: "3000",
        container,
        getLocalToken: () => TEST_TOKEN,
      })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      for (const fmt of ["csv", "tsv"] as const) {
        const res = await dispatch(
          new Request(`http://127.0.0.1:3000/v1/items/${itemId}/export?format=${fmt}`, { headers: hdrs }),
        )
        expect(res.status).toBe(200)
        const body = await res.text()
        const lines = body.trimEnd().split("\n")
        expect(lines.length).toBeGreaterThanOrEqual(5)

        // Header puts units and periods in headers
        const header = lines[0]
        expect(header).toContain("2024")
        expect(header).toContain("2025")
        expect(header).toMatch(/\$|USD/i)

        // Formula-leading characters (=, +, -, @, tab, CR) prefixed with '
        expect(body).toContain("'=CMD('calc')")
        expect(body).toContain("'=1+1")
        expect(body).toContain("'+2+2")
        expect(body).toContain("'-3-3")
        expect(body).toContain("'@SUM(A1:A2)")
        expect(body).toContain("'\t=HYPERLINK()")
        expect(body).toContain("'\r=EVIL()")
        expect(body).toContain("'-15.0")

        // Carries each value's status
        expect(body).toContain("labelled")
        expect(body).toContain("interpolated")
        expect(body).toContain("unresolved")

        // Ends with a source row holding the citation
        const lastLine = lines[lines.length - 1]
        expect(lastLine.startsWith("Source")).toBe(true)
        expect(lastLine).toContain("Financial Stability Report")
        expect(lastLine).toContain("Central Bank")
        expect(lastLine).toContain("2025-04-15")
      }
    } finally {
      await container.close()
      store.close()
    }
  })
})
