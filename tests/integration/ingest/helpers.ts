import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { createFakeGatewayTransport, type FakeGatewayTransport, type FakeTransportOutcome } from "../../../core/adapters/gateway-fake"
import type { PdfProcessor, RenderedPageFile } from "../../../core/application/ports/pdf"
import type { SandboxRunner } from "../../../core/application/ports/sandbox"
import type { TransportRequest } from "../../../core/application/ports/gateway"
import type { AppContainer } from "../../../core/compose"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { createHandlerRegistry, registerMaintenanceHandlers } from "../../../worker/handlers"
import { createWorkerJobLoop } from "../../../worker/job-loop"

export const TEST_TOKEN = "a".repeat(64)

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    host: "127.0.0.1:3000",
    authorization: `Bearer ${TEST_TOKEN}`,
    ...extra,
  }
}

/**
 * Generates a valid multi-page PDF where each page has its own distinct text stream.
 * Changing one page's text changes only that page's rendered JPEG bytes.
 */
export function generateDistinctPagesPdf(pageTexts: readonly string[]): Uint8Array {
  const widthPt = 612
  const heightPt = 792
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]
  const kids: string[] = []
  for (const text of pageTexts) {
    const safe = text.replace(/[()\\]/g, " ")
    const streamBody = `BT /F1 14 Tf 72 720 Td (${safe}) Tj ET`
    const contentObjNum = objects.length + 1
    objects.push(`<< /Length ${String(streamBody.length)} >>\nstream\n${streamBody}\nendstream`)
    const pageObjNum = objects.length + 1
    kids.push(`${String(pageObjNum)} 0 R`)
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${String(widthPt)} ${String(heightPt)}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${String(contentObjNum)} 0 R >>`,
    )
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${String(pageTexts.length)} >>`

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n%\xff\xff\xff\xff\n", "latin1")]
  const offsets: number[] = [0]
  let cursor = chunks[0].byteLength
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(cursor)
    const objBuf = Buffer.from(`${String(i + 1)} 0 obj\n${objects[i]}\nendobj\n`, "latin1")
    chunks.push(objBuf)
    cursor += objBuf.byteLength
  }
  const xrefOffset = cursor
  const xrefLines = [`xref`, `0 ${String(objects.length + 1)}`, `0000000000 65535 f `]
  for (let i = 1; i <= objects.length; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, "0")} 00000 n `)
  }
  chunks.push(
    Buffer.from(
      [
        ...xrefLines,
        "trailer",
        `<< /Size ${String(objects.length + 1)} /Root 1 0 R >>`,
        "startxref",
        String(xrefOffset),
        "%%EOF\n",
      ].join("\n"),
      "latin1",
    ),
  )
  return new Uint8Array(Buffer.concat(chunks))
}

const MINIMAL_1X1_JPEG = Buffer.from(
  "/9j/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AAA//2Q==",
  "base64",
)

function buildSyntheticPageJpeg(pageText: string): Buffer {
  const tag = Buffer.from(`SYNTHETIC-RENDER:${pageText}`, "utf8").subarray(0, 65_000)
  const segLen = tag.byteLength + 2
  const com = Buffer.concat([Buffer.from([0xff, 0xfe, (segLen >> 8) & 0xff, segLen & 0xff]), tag])
  return Buffer.concat([MINIMAL_1X1_JPEG.subarray(0, 2), com, MINIMAL_1X1_JPEG.subarray(2)])
}

/**
 * Fast deterministic SandboxRunner for synthetic ingest tests that already use a fake PdfProcessor.
 * Avoids spawning per-item pdftoppm subprocesses during stage-1 crop fallback.
 */
export function createFastDeterministicSandboxRunner(): SandboxRunner {
  return {
    probe: () => Promise.resolve("limited"),
    exec: () => Promise.resolve({ stdout: "", stderr: "", exitCode: 0, sandboxLevel: "limited" }),
    execBuffer: () =>
      Promise.resolve({ stdout: new Uint8Array(), stderr: "", exitCode: 0, sandboxLevel: "limited" }),
  }
}

/**
 * Fast deterministic fake PdfProcessor for 100-page tests without spawning pdftoppm 100 times.
 * Derives each page's JPEG bytes directly from that page's PDF content stream text so unchanged
 * pages produce identical render_sha256 even when shifted to another page number.
 */
export function createFastDeterministicPdfProcessor(
  pageTextsByPdfSha: ReadonlyMap<string, readonly string[]>,
): PdfProcessor {
  const resolvePages = (pdfPath: string): readonly string[] => {
    const bytes = new Uint8Array(readFileSync(pdfPath))
    const sha = sha256Hex(bytes)
    const mapped = pageTextsByPdfSha.get(sha)
    if (mapped) return mapped
    const text = Buffer.from(bytes).toString("latin1")
    const matches = Array.from(text.matchAll(/\(([^)]+)\)\s*Tj/g), (m) => m[1])
    return matches.length > 0 ? matches : ["Default Page 1"]
  }
  return {
    preflight(pdfPath) {
      const pages = resolvePages(pdfPath)
      const sizes = new Map<number, { readonly w: number; readonly h: number }>()
      for (let p = 1; p <= pages.length; p += 1) sizes.set(p, { w: 612, h: 792 })
      return Promise.resolve({
        pageCount: pages.length,
        encrypted: false,
        pageSizes: sizes,
        sandboxLevel: "limited",
      })
    },
    renderPages(pdfPath, outDir, options = {}) {
      mkdirSync(outDir, { recursive: true })
      const pages = resolvePages(pdfPath)
      const first = options.firstPage ?? 1
      const last = Math.min(pages.length, options.lastPage ?? pages.length)
      const files: RenderedPageFile[] = []
      for (let p = first; p <= last; p += 1) {
        const jpegPath = path.join(outDir, `page-${String(p).padStart(3, "0")}.jpg`)
        const payload = buildSyntheticPageJpeg(pages[p - 1])
        if (!existsSync(jpegPath)) writeFileSync(jpegPath, payload)
        files.push({ page: p, jpegPath, sizeBytes: payload.byteLength })
      }
      return Promise.resolve(files)
    },
    extractText(pdfPath) {
      return Promise.resolve([...resolvePages(pdfPath)])
    },
    renderPageGrayPixels() {
      // High variance -> never blank
      return Promise.resolve(new Uint8Array([0, 255, 0, 255, 10, 240, 20, 230]))
    },
  }
}

export function makeStage1OkOutcome(
  items: readonly Record<string, unknown>[],
  opts: { readonly costUsd?: number; readonly model?: string } = {},
): FakeTransportOutcome {
  return {
    kind: "ok",
    payload: { choices: [{ message: { content: JSON.stringify({ items }) }, finish_reason: "stop" }] },
    actualModel: opts.model ?? "google/gemini-2.5-flash-lite",
    actualProvider: "Google",
    inputTokens: 400,
    outputTokens: 120,
    providerCostUsd: opts.costUsd ?? 0.001,
    latencyMs: 10,
  }
}

export function createSimpleStage1Transport(
  itemsForCall: (req: TransportRequest, idx: number) => FakeTransportOutcome | Promise<FakeTransportOutcome>,
): FakeGatewayTransport {
  let stage1Idx = 0
  return createFakeGatewayTransport(
    (req) => {
      if (req.payload.kind === "embeddings") {
        const inputs = typeof req.payload.input === "string" ? [req.payload.input] : req.payload.input
        return {
          kind: "ok",
          payload: { embeddings: inputs.map(() => Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : 0))) },
          actualModel: req.model,
          actualProvider: "OpenAI",
          inputTokens: 10,
          outputTokens: 0,
          providerCostUsd: 0.0001,
          latencyMs: 5,
        }
      }
      const idx = stage1Idx
      stage1Idx += 1
      return itemsForCall(req, idx)
    },
    { retryAttempts: 1 },
  )
}

export async function uploadPdfViaHttp(params: {
  readonly container: AppContainer
  readonly filename: string
  readonly bytes: Uint8Array
  readonly idempotencyKey: string
  readonly autoStart?: boolean
}): Promise<{ readonly status: number; readonly inboxItemId: string; readonly body: Record<string, unknown> }> {
  const dispatch = createV1Dispatcher({
    routes: V1_ROUTES,
    port: "3000",
    container: params.container,
    getLocalToken: () => TEST_TOKEN,
  })
  const createRes = await dispatch(
    new Request("http://127.0.0.1:3000/v1/uploads", {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({
        filename: params.filename,
        bytes: params.bytes.byteLength,
        sha256: sha256Hex(params.bytes),
        contentType: "application/pdf",
      }),
    }),
  )
  const created = (await createRes.json()) as { id: string; uploadUrl: string }
  await dispatch(
    new Request(`http://127.0.0.1:3000${created.uploadUrl}`, {
      method: "PUT",
      headers: authHeaders({ "content-type": "application/pdf" }),
      body: Buffer.from(params.bytes),
    }),
  )
  const completeRes = await dispatch(
    new Request(`http://127.0.0.1:3000/v1/uploads/${created.id}/complete`, {
      method: "POST",
      headers: authHeaders({
        "content-type": "application/json",
        "idempotency-key": params.idempotencyKey,
      }),
      body: JSON.stringify(params.autoStart === undefined ? {} : { autoStart: params.autoStart }),
    }),
  )
  const body = (await completeRes.json()) as Record<string, unknown>
  return { status: completeRes.status, inboxItemId: created.id, body }
}

export async function drainWorkerJobs(container: AppContainer, maxTicks = 50): Promise<number> {
  const registry = createHandlerRegistry()
  registerMaintenanceHandlers(registry)
  const loop = createWorkerJobLoop({
    workerId: "w-test-drain",
    queue: container.sqliteJobs ?? container.jobs,
    registry,
    services: container.services,
    concurrency: 1,
  })
  let ran = 0
  for (let i = 0; i < maxTicks; i += 1) {
    const claimed = await loop.tickOnce()
    if (!claimed) break
    ran += 1
  }
  return ran
}
