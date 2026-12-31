import { readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import {
  validateCanonicalManifest,
  validateCanonicalPage,
  validateCatalogIdParity,
} from "../../../core/domain/canonical/validate"
import type { CanonicalPage } from "../../../core/domain/canonical/page.schema"

const FIXTURES_DIR = path.resolve(process.cwd(), "tests/fixtures/canonical")

function loadFixture(name: string): unknown {
  return JSON.parse(readFileSync(path.join(FIXTURES_DIR, name), "utf8")) as unknown
}

function loadPage(name: string): CanonicalPage {
  return loadFixture(name) as CanonicalPage
}

function omitKey(obj: Readonly<Record<string, unknown>>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key))
}

function firstValueCell(page: CanonicalPage) {
  const cell = page.items[0].table?.cells.find((c) => c.value !== null)
  if (!cell) throw new Error("fixture missing value-bearing cell")
  return cell
}

function firstObservation(page: CanonicalPage) {
  const obs = page.items[0].chart?.series[0].observations[0]
  if (!obs) throw new Error("fixture missing observation")
  return obs
}

describe("canonical JSON validation", () => {
  it("AC-63: a value-bearing cell or observation without prov.method or bbox is rejected; one from a model also needs callId, ruleId and modelActual", () => {
    const tablePage = loadPage("table-page.json")
    const chartPage = loadPage("chart-page.json")
    const partialPage = loadPage("partial-page.json")
    const refusedPage = loadPage("refused-page.json")

    expect(validateCanonicalPage(tablePage).ok).toBe(true)
    expect(validateCanonicalPage(chartPage).ok).toBe(true)
    expect(validateCanonicalPage(partialPage).ok).toBe(true)
    expect(validateCanonicalPage(refusedPage).ok).toBe(true)

    const cellNoMethod = structuredClone(tablePage)
    ;(firstValueCell(cellNoMethod) as { prov?: unknown }).prov = {}
    expect(validateCanonicalPage(cellNoMethod).ok).toBe(false)

    const cellNoBbox = structuredClone(tablePage)
    ;(firstValueCell(cellNoBbox) as { bbox?: unknown }).bbox = null
    expect(validateCanonicalPage(cellNoBbox).ok).toBe(false)

    const baseModelCellProv = {
      method: "vlm",
      callId: "ldg_01J00000000000000000000001",
      ruleId: "extract.table.cells.default",
      modelActual: "openrouter/test-v1",
    }
    for (const missingField of ["callId", "ruleId", "modelActual"] as const) {
      const cellModel = structuredClone(tablePage)
      ;(firstValueCell(cellModel) as { prov?: unknown }).prov = omitKey(baseModelCellProv, missingField)
      expect(validateCanonicalPage(cellModel).ok).toBe(false)
    }

    const obsNoMethod = structuredClone(chartPage)
    ;(firstObservation(obsNoMethod) as { prov?: unknown }).prov = null
    expect(validateCanonicalPage(obsNoMethod).ok).toBe(false)

    const obsNoBbox = structuredClone(chartPage)
    ;(firstObservation(obsNoBbox) as { bbox?: unknown }).bbox = null
    expect(validateCanonicalPage(obsNoBbox).ok).toBe(false)

    for (const missingField of ["callId", "ruleId", "modelActual"] as const) {
      const obsModel = structuredClone(chartPage)
      const obs = firstObservation(obsModel)
      ;(obs as { prov?: unknown }).prov = omitKey(obs.prov as Record<string, unknown>, missingField)
      expect(validateCanonicalPage(obsModel).ok).toBe(false)
    }

    const cellOutOfBounds = structuredClone(tablePage)
    if (cellOutOfBounds.items[0].table) cellOutOfBounds.items[0].table.cells[0].row = 99
    expect(validateCanonicalPage(cellOutOfBounds).ok).toBe(false)

    const badAxis = structuredClone(chartPage)
    if (badAxis.items[0].chart) badAxis.items[0].chart.series[0].axisId = "missing_axis"
    expect(validateCanonicalPage(badAxis).ok).toBe(false)

    const badBbox = structuredClone(tablePage)
    badBbox.items[0].bbox = { x: 0.9, y: 0.1, w: 0.2, h: 0.2 }
    expect(validateCanonicalPage(badBbox).ok).toBe(false)

    expect(validateCanonicalManifest(loadFixture("manifest.json")).ok).toBe(true)
  })

  it("AC-63: ids in canonical JSON equal catalog ids", () => {
    const tablePage = loadPage("table-page.json")
    const chartPage = loadPage("chart-page.json")
    const seriesId = chartPage.items[0].chart?.series[0].id
    if (!seriesId) throw new Error("fixture missing series")

    expect(
      validateCatalogIdParity(tablePage, {
        workspaceId: tablePage.workspaceId,
        documentId: tablePage.documentId,
        documentVersionId: tablePage.documentVersionId,
        items: [{ itemId: tablePage.items[0].itemId, itemVersionId: tablePage.items[0].itemVersionId, seriesIds: [] }],
      }).ok,
    ).toBe(true)

    expect(
      validateCatalogIdParity(chartPage, {
        workspaceId: chartPage.workspaceId,
        documentId: chartPage.documentId,
        documentVersionId: chartPage.documentVersionId,
        items: [{ itemId: chartPage.items[0].itemId, itemVersionId: chartPage.items[0].itemVersionId, seriesIds: [seriesId] }],
      }).ok,
    ).toBe(true)

    expect(
      validateCatalogIdParity(tablePage, {
        workspaceId: tablePage.workspaceId,
        documentId: tablePage.documentId,
        documentVersionId: tablePage.documentVersionId,
        items: [{ itemId: tablePage.items[0].itemId, itemVersionId: "itv_01J00000000000000000000999", seriesIds: [] }],
      }).ok,
    ).toBe(false)

    expect(
      validateCatalogIdParity(chartPage, {
        workspaceId: chartPage.workspaceId,
        documentId: chartPage.documentId,
        documentVersionId: chartPage.documentVersionId,
        items: [{ itemId: chartPage.items[0].itemId, itemVersionId: chartPage.items[0].itemVersionId, seriesIds: ["ser_01J00000000000000000000999"] }],
      }).ok,
    ).toBe(false)
  })

  it("rejects duplicate ids, schema mismatches, invalid headers, and parity discrepancies", () => {
    const tablePage = loadPage("table-page.json")
    const chartPage = loadPage("chart-page.json")
    const manifest = loadFixture("manifest.json") as Record<string, unknown>

    expect(validateCanonicalPage({ bad: true }).ok).toBe(false)
    expect(validateCanonicalPage({ ...tablePage, schema: "cs.extraction.page/2" }).ok).toBe(false)
    expect(validateCanonicalManifest({ bad: true }).ok).toBe(false)
    expect(validateCanonicalManifest({ ...manifest, schema: "cs.extraction.doc/2" }).ok).toBe(false)
    expect(
      validateCanonicalManifest({ ...manifest, pages: [(manifest.pages as unknown[])[0], (manifest.pages as unknown[])[0]] }).ok,
    ).toBe(false)

    const dupItems = structuredClone(tablePage)
    dupItems.items.push(structuredClone(tablePage.items[0]))
    expect(validateCanonicalPage(dupItems).ok).toBe(false)

    const wrongPageNo = structuredClone(tablePage)
    wrongPageNo.items[0].pageNo = 9
    expect(validateCanonicalPage(wrongPageNo).ok).toBe(false)

    const badHeaderRef = structuredClone(tablePage)
    firstValueCell(badHeaderRef).rowHeaderIds = ["missing_header"]
    expect(validateCanonicalPage(badHeaderRef).ok).toBe(false)

    const badCellBbox = structuredClone(tablePage)
    firstValueCell(badCellBbox).bbox = { x: 0.95, y: 0.1, w: 0.2, h: 0.1 }
    expect(validateCanonicalPage(badCellBbox).ok).toBe(false)

    const badObsAxis = structuredClone(chartPage)
    firstObservation(badObsAxis).axisId = "missing_axis"
    expect(validateCanonicalPage(badObsAxis).ok).toBe(false)

    expect(
      validateCatalogIdParity(tablePage, {
        workspaceId: "ws_01J00000000000000000000999",
        documentId: "doc_01J00000000000000000000999",
        documentVersionId: "dv_01J00000000000000000000999",
        items: [],
      }).ok,
    ).toBe(false)
    expect(
      validateCatalogIdParity(tablePage, {
        workspaceId: tablePage.workspaceId,
        documentId: tablePage.documentId,
        documentVersionId: tablePage.documentVersionId,
        items: [{ itemId: "itm_01J00000000000000000000999", itemVersionId: tablePage.items[0].itemVersionId, seriesIds: [] }],
      }).ok,
    ).toBe(false)
  })
})
