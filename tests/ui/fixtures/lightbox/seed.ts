import { execFileSync } from "node:child_process"
import * as path from "node:path"
import { insertPublishedFixtureDocument, type SeedContext } from "../base/seed"

const cases = ["chart", "unsupported", "invalid", "cells", "empty", "older", "gone"] as const

type Fixture = ReturnType<typeof insertPublishedFixtureDocument>

function chart(ctx: SeedContext, ids: Fixture, example: string) {
  const { db, workspaceId } = ctx
  const version = ids.itemVersionId
  const shape = example === "unsupported" ? "other" : "line"
  db.prepare("insert into chart (workspace_id, item_version_id, chart_type, x_kind, extraction_method) values (?, ?, ?, 'category', 'mixed')").run(workspaceId, version, shape)
  if (example !== "chart") return
  const series = ctx.idGen.next("ser")
  db.prepare("insert into chart_axis (workspace_id, item_version_id, axis_id, role, label, scale) values (?, ?, 'y', 'y_left', 'Debt', 'linear')").run(workspaceId, version)
  db.prepare("insert into series (workspace_id, id, item_version_id, ordinal, name, axis_id, mark) values (?, ?, ?, 0, 'Debt', 'y', 'line')").run(workspaceId, series, version)
  db.prepare("insert into observation (workspace_id, series_id, x_ord, x_label, y_num, status, error_abs) values (?, ?, 0, 'Q1', 4, 'labelled', null), (?, ?, 1, 'Q2', 5, 'interpolated', 0.2)").run(workspaceId, series, workspaceId, series)
}

function addCells(ctx: SeedContext, ids: Fixture) {
  ctx.db.prepare("insert into data_table (workspace_id, item_version_id, n_rows, n_cols, header_rows, header_cols, extraction_method) values (?, ?, 1, 1, 0, 0, 'text_layer')").run(ctx.workspaceId, ids.itemVersionId)
  ctx.db.prepare("insert into table_cell (workspace_id, item_version_id, r, c, is_header, text, num, row_path_json, col_path_json, status, source) values (?, ?, 0, 0, 0, '4.0', 4, '[]', '[]', 'labelled', 'text_layer')").run(ctx.workspaceId, ids.itemVersionId)
}

function addEarlierVersion(ctx: SeedContext, ids: Fixture) {
  ctx.db.prepare(`insert into item_version
    (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary,
     search_text, extraction_method, status, created_at)
    select workspace_id, ?, item_id, document_version_id, page_no, 0, kind, title, title_printed, summary,
     search_text, extraction_method, 'superseded', created_at from item_version where id = ?`).run(ctx.idGen.next("itv"), ids.itemVersionId)
}

function addExample(ctx: SeedContext, name: typeof cases[number]) {
  const ids = insertPublishedFixtureDocument(ctx, {
    sourceName: "Lightbox examples", sourceLocator: "samples/" + name + ".pdf",
    documentTitle: "Credit survey", publisherName: "Survey Office", publisherSlug: "survey-office",
    seriesName: "Credit", seriesSlug: "credit", editionLabel: "March", periodDate: "2025-03-01",
    itemTitle: "Household debt " + name, itemSummary: "Debt by quarter.",
    kind: name === "cells" || name === "empty" ? "table" : "chart",
  })
  if (["chart", "invalid", "unsupported"].includes(name)) chart(ctx, ids, name)
  if (name === "cells") addCells(ctx, ids)
  if (name === "older") addEarlierVersion(ctx, ids)
  if (name === "gone") ctx.db.prepare("update document set deleted_at = ? where id = ?").run(ctx.nowIso, ids.documentId)
}

function buildSearchIndex(ctx: SeedContext) {
  execFileSync(path.resolve("node_modules/.bin/tsx"), [path.resolve("tests/ui/fixtures/results/build-index.ts"),
    path.dirname(ctx.db.name), ctx.workspaceId, ctx.userId], { timeout: 60_000 })
}

export function seed(ctx: SeedContext) {
  // Dedicated roots keep the gallery's shared counts stable.
  if (ctx.db.prepare("select id from document limit 1").get()) return
  for (const name of cases) addExample(ctx, name)
  buildSearchIndex(ctx)
}
