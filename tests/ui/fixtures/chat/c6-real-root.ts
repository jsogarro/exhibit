import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { prepareDataRoot } from "../../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../../core/adapters/catalog-sqlite/store"
import type { SqlDbLike } from "../../../../core/application/deletion/types"
import { ensureLocalToken } from "../../../../core/application/local/token"
import { compose } from "../../../../core/compose"
import { loadConfig } from "../../../../core/config/load"
import type { Id } from "../../../../core/domain/ids"
import {
  C6_MISSING_GEOM_TEXT,
  C6_NOW,
  C6_PAGE1_LINE1,
  C6_PAGE1_LINE2,
  C6_REPEATED_PHRASE,
  seedC6SyntheticCorpus,
  type C6SeededCorpus,
} from "../../../integration/chat/c6-synthetic-corpus"
import { addSyntheticChatProofsToTempConfig } from "../../../integration/chat/helpers"
import {
  buildBrowserPdfA,
  CHART_BBOX,
  extractCropFromPagePng,
  PAGE_H_PX,
  PAGE_W_PX,
  renderPdfPagePng,
  TABLE_BBOX,
} from "./c6-render"

const MIME_PDF = "application/pdf"
const MIME_PNG = "image/png"

export interface RealWorkerChatFixture {
  readonly templateRoot: string
  readonly configDir: string
  readonly recordingsFile: string
  readonly docAId: string
  readonly docADvId: string
  readonly docBId: string
  readonly chartItemId: string
  readonly chartItvId: string
  readonly tableItemId: string
  readonly tableItvId: string
  readonly cleanup: () => void
}

interface StoredArtworkRefs {
  readonly corpus: C6SeededCorpus
  readonly page2AssetId: Id<"ast">
  readonly pdfSha: string
  readonly pdfSize: number
  readonly p1Sha: string
  readonly p2Sha: string
  readonly p3Sha: string
  readonly chartSha: string
  readonly tableSha: string
}

function updateArtworkRows(db: SqlDbLike, wsId: Id<"ws">, refs: StoredArtworkRefs): void {
  const { corpus } = refs
  db.prepare("update document_version set pdf_sha256 = ?, size_bytes = ? where workspace_id = ? and id = ?").run(
    refs.pdfSha, refs.pdfSize, wsId, corpus.docA.dvId,
  )
  db.prepare("update asset set sha256 = ?, width = ?, height = ? where workspace_id = ? and id = ?").run(
    refs.p1Sha, PAGE_W_PX, PAGE_H_PX, wsId, corpus.docA.page1AssetId,
  )
  db.prepare(
    "insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, width, height, dpi, created_at) values (?, ?, ?, 'page', ?, ?, 2, ?, ?, 120, ?)",
  ).run(wsId, refs.page2AssetId, corpus.docA.dvId, refs.p2Sha, MIME_PNG, PAGE_W_PX, PAGE_H_PX, C6_NOW)
  db.prepare(
    "update asset set sha256 = ?, width = ?, height = ? where workspace_id = ? and document_version_id = ? and kind = 'page' and page_no = 3",
  ).run(refs.p3Sha, PAGE_W_PX, PAGE_H_PX, wsId, corpus.docA.dvId)
  const pageSql = "update page set image_sha256 = ? where workspace_id = ? and document_version_id = ? and page_no = ?"
  db.prepare(pageSql).run(refs.p1Sha, wsId, corpus.docA.dvId, 1)
  db.prepare(pageSql).run(refs.p2Sha, wsId, corpus.docA.dvId, 2)
  db.prepare(pageSql).run(refs.p3Sha, wsId, corpus.docA.dvId, 3)
  const itemSql =
    "update item_version set crop_sha256 = ?, bbox_x = ?, bbox_y = ?, bbox_w = ?, bbox_h = ? where workspace_id = ? and id = ?"
  db.prepare(itemSql).run(refs.chartSha, CHART_BBOX.x, CHART_BBOX.y, CHART_BBOX.w, CHART_BBOX.h, wsId, corpus.docA.chartItvId)
  db.prepare(itemSql).run(refs.tableSha, TABLE_BBOX.x, TABLE_BBOX.y, TABLE_BBOX.w, TABLE_BBOX.h, wsId, corpus.docA.tableItvId)
}

async function replaceArtworkBlobs(params: {
  readonly container: ReturnType<typeof compose>
  readonly writer: SqliteCatalogStore["writer"]
  readonly workspaceId: Id<"ws">
  readonly userId: Id<"usr">
  readonly corpus: C6SeededCorpus
}): Promise<void> {
  const { container, writer, corpus, workspaceId: wsId, userId: uid } = params
  const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: uid }, requestId: "c6-ui-art" }
  const pdfA = await buildBrowserPdfA({
    page1Lines: [{ y: 720, text: C6_PAGE1_LINE1 }, { y: 220, text: C6_PAGE1_LINE2 }],
    page3Quote: C6_MISSING_GEOM_TEXT,
  })
  const page1Png = renderPdfPagePng(pdfA, 1)
  const page2Png = renderPdfPagePng(pdfA, 2)
  const page3Png = renderPdfPagePng(pdfA, 3)
  const [chartPng, tablePng] = await Promise.all([
    extractCropFromPagePng(page2Png, CHART_BBOX),
    extractCropFromPagePng(page2Png, TABLE_BBOX),
  ])
  const lease = await container.leases.acquire("blobs", "c6-ui-art:1", 60_000)
  if (!lease) throw new Error("Expected blobs lease")
  try {
    const put = (bytes: Uint8Array, mime: string) =>
      container.blobs.put(scope, lease, bytes, { mime, maxBytes: 4 * 1024 * 1024 })
    const pdfRef = await put(pdfA, MIME_PDF)
    const p1Ref = await put(page1Png, MIME_PNG)
    const p2Ref = await put(page2Png, MIME_PNG)
    const p3Ref = await put(page3Png, MIME_PNG)
    const chartRef = await put(chartPng, MIME_PNG)
    const tableRef = await put(tablePng, MIME_PNG)
    const page2AssetId = container.idGen.next("ast")
    await writer.write((db) => {
      updateArtworkRows(db, wsId, {
        corpus,
        page2AssetId,
        pdfSha: pdfRef.sha256,
        pdfSize: pdfA.byteLength,
        p1Sha: p1Ref.sha256,
        p2Sha: p2Ref.sha256,
        p3Sha: p3Ref.sha256,
        chartSha: chartRef.sha256,
        tableSha: tableRef.sha256,
      })
    })
  } finally {
    await container.leases.release("blobs", "c6-ui-art:1", lease.epoch)
  }
}

function writeChatRecordingsFile(recordingsFile: string, corpus: C6SeededCorpus): void {
  const p1 = corpus.docA.page1Span
  const secondIdx = p1.text.indexOf(C6_REPEATED_PHRASE, p1.text.indexOf(C6_REPEATED_PHRASE) + 1)
  const p3 = corpus.docA.page3Span
  const payload = {
    "answer.plan": { requested: [], nextQuery: null },
    "answer.write": {
      sentences: [
        {
          kind: "quote",
          sentenceId: "q_repeat",
          quote: C6_REPEATED_PHRASE,
          spanRef: {
            spanId: p1.spanId,
            documentVersionId: corpus.docA.dvId,
            pageNo: 1,
            textSha256: corpus.docA.textA1Sha,
            normStart: p1.normStart + secondIdx,
            normEnd: p1.normStart + secondIdx + C6_REPEATED_PHRASE.length,
          },
        },
        {
          kind: "quote",
          sentenceId: "q_missing",
          quote: C6_MISSING_GEOM_TEXT,
          spanRef: {
            spanId: p3.spanId,
            documentVersionId: corpus.docA.dvId,
            pageNo: 3,
            textSha256: corpus.docA.textA3Sha,
            normStart: p3.normStart,
            normEnd: p3.normEnd,
          },
        },
      ],
      exhibits: [
        { itemVersionId: corpus.docA.chartItvId, documentVersionId: corpus.docA.dvId, kind: "chart" },
        { itemVersionId: corpus.docA.tableItvId, documentVersionId: corpus.docA.dvId, kind: "table" },
      ],
      requestedExhibitTypes: ["chart", "table"],
    },
  }
  writeFileSync(recordingsFile, JSON.stringify(payload, null, 2), "utf8")
}

export async function prepareRealWorkerChatFixture(repoRoot = process.cwd()): Promise<RealWorkerChatFixture> {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-c6-browser-"))
  const templateRoot = path.join(baseDir, "data")
  const configDir = path.join(baseDir, "config")
  const recordingsFile = path.join(baseDir, "chat-recordings.json")

  await prepareDataRoot(templateRoot, { migrationsDir: path.join(repoRoot, "migrations") })
  ensureLocalToken(templateRoot)
  cpSync(path.join(repoRoot, "config"), configDir, { recursive: true })
  addSyntheticChatProofsToTempConfig(configDir, path.join(baseDir, "eval", "runs"))

  const { config } = loadConfig({
    CS_DATA_ROOT: templateRoot,
    CS_CONFIG_DIR: configDir,
    OPENROUTER_API_KEY: "test-placeholder-token-1234",
    CS_CHAT_MAX_USD_PER_TURN: "0.25",
    CS_CHAT_MAX_USD_PER_THREAD: "1.00",
  })
  const setup = compose(config, {
    role: "worker",
    gatewayTransport: { send: () => Promise.reject(new Error("Setup must not call gateway")) },
  })
  const principal = await setup.localPrincipal.getLocalPrincipal()
  const writer = (setup.catalog as SqliteCatalogStore).writer
  const corpus = await seedC6SyntheticCorpus({ container: setup, principal, writer })
  await replaceArtworkBlobs({ container: setup, writer, workspaceId: principal.workspaceId, userId: principal.userId, corpus })
  await setup.close()

  writeChatRecordingsFile(recordingsFile, corpus)
  return {
    templateRoot,
    configDir,
    recordingsFile,
    docAId: corpus.docA.docId,
    docADvId: corpus.docA.dvId,
    docBId: corpus.docB.docId,
    chartItemId: corpus.docA.chartItemId,
    chartItvId: corpus.docA.chartItvId,
    tableItemId: corpus.docA.tableItemId,
    tableItvId: corpus.docA.tableItvId,
    cleanup: () => { rmSync(baseDir, { recursive: true, force: true }) },
  }
}
