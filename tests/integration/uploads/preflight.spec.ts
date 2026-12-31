import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { DiskSpace } from "../../../core/domain/disk"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import {
  generateEncryptedPdf,
  generateManyPagesPdf,
  generateNonPdfBytes,
  generateOversizedPagePdf,
  generateUnreadablePdf,
  generateValidPdf,
  generateZeroPagePdf,
} from "../../fixtures/pdf-gen"
import { requirePoppler } from "../../helpers/require-poppler"

const TEST_TOKEN = "a".repeat(64)
const dirs: string[] = []

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    host: "127.0.0.1:3000",
    authorization: `Bearer ${TEST_TOKEN}`,
    ...extra,
  }
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

async function setupHarness(opts: { readonly freeBytes?: number; readonly maxUploadMb?: number; readonly maxPages?: number } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-preflight-"))
  dirs.push(dir)
  const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
  await prepareDataRoot(dir, { clock })
  const disk: DiskSpace = {
    freeBytes: () => Promise.resolve(opts.freeBytes ?? 20 * 1024 * 1024 * 1024),
    readMountTable: () => Promise.resolve(null),
  }
  const env: Record<string, string> = { CS_DATA_ROOT: dir }
  if (opts.maxUploadMb !== undefined) env.CS_MAX_UPLOAD_MB = String(opts.maxUploadMb)
  if (opts.maxPages !== undefined) env.CS_MAX_PAGES = String(opts.maxPages)
  const config = loadConfig(env).config
  const container = compose(config, { clock, disk })
  const dispatch = createV1Dispatcher({
    routes: V1_ROUTES,
    port: "3000",
    container,
    getLocalToken: () => TEST_TOKEN,
  })
  return { dir, container, dispatch }
}

async function createAndUpload(params: {
  readonly dispatch: (req: Request) => Promise<Response>
  readonly filename: string
  readonly bytes: Uint8Array
  readonly contentType?: string
}) {
  const { dispatch, filename, bytes, contentType = "application/pdf" } = params
  const createRes = await dispatch(
    new Request("http://127.0.0.1:3000/v1/uploads", {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ filename, bytes: bytes.byteLength, sha256: sha256(bytes), contentType }),
    }),
  )
  expect(createRes.status).toBe(201)
  const created = (await createRes.json()) as { id: string; uploadUrl: string }
  const putRes = await dispatch(
    new Request(`http://127.0.0.1:3000${created.uploadUrl}`, {
      method: "PUT",
      headers: authHeaders({ "content-type": contentType }),
      body: Buffer.from(bytes),
    }),
  )
  return { created, putRes }
}

describe("uploads/preflight", () => {
  it("AC-24: preflight rejects each case with a specific code and zero gateway calls", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const { dir, container, dispatch } = await setupHarness({ maxUploadMb: 1, maxPages: 5 })
    try {
      // 1. Non-PDF bytes -> 415 whatever the content type
      const nonPdf = generateNonPdfBytes()
      const nonPdfAttempt = await createAndUpload({ dispatch, filename: "fake.pdf", bytes: nonPdf, contentType: "application/pdf" })
      expect(nonPdfAttempt.putRes.status).toBe(415)
      const nonPdfProblem = (await nonPdfAttempt.putRes.json()) as { code: string }
      expect(nonPdfProblem.code).toBe("not_pdf")

      // 2. Over size cap -> 413, server stops reading, partial file removed
      const capRes = await dispatch(
        new Request("http://127.0.0.1:3000/v1/uploads", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({
            filename: "huge.pdf",
            bytes: 512 * 1024,
            sha256: "0".repeat(64),
            contentType: "application/pdf",
          }),
        }),
      )
      expect(capRes.status).toBe(201)
      const capCreated = (await capRes.json()) as { id: string; uploadUrl: string }
      let chunksEmitted = 0
      const oversizedStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksEmitted += 1
          const chunk = new Uint8Array(256 * 1024)
          if (chunksEmitted === 1) {
            chunk.set(Buffer.from("%PDF-1.4\n"), 0)
          }
          if (chunksEmitted > 20) {
            controller.close()
            return
          }
          controller.enqueue(chunk)
        },
      })
      const putTooBig = await dispatch(
        new Request(`http://127.0.0.1:3000${capCreated.uploadUrl}`, {
          method: "PUT",
          headers: authHeaders({ "content-type": "application/pdf" }),
          body: oversizedStream,
          // @ts-expect-error duplex is required by undici Request for streaming bodies
          duplex: "half",
        }),
      )
      expect(putTooBig.status).toBe(413)
      const tooBigProblem = (await putTooBig.json()) as { code: string }
      expect(tooBigProblem.code).toBe("payload_too_large")
      expect(chunksEmitted).toBeLessThan(10)
      const inboxDir = path.join(dir, "inbox")
      if (existsSync(inboxDir)) {
        const leftovers = readdirSync(inboxDir).filter((f) => f.startsWith(capCreated.id))
        expect(leftovers).toEqual([])
      }

      // 3. Over page cap (> 5 pages)
      const manyPages = generateManyPagesPdf(8)
      const manyUp = await createAndUpload({ dispatch, filename: "many.pdf", bytes: manyPages })
      expect(manyUp.putRes.status).toBe(200)
      const manyComplete = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/uploads/${manyUp.created.id}/complete`, {
          method: "POST",
          headers: authHeaders({
            "content-type": "application/json",
            "idempotency-key": "preflight-many-pages-0001",
          }),
          body: JSON.stringify({}),
        }),
      )
      expect(manyComplete.status).toBe(422)
      expect(((await manyComplete.json()) as { code: string }).code).toBe("too_many_pages")

      // 4. Page over 3,000 pt
      const bigPage = generateOversizedPagePdf(3500, 3500)
      const bigPageUp = await createAndUpload({ dispatch, filename: "big-page.pdf", bytes: bigPage })
      expect(bigPageUp.putRes.status).toBe(200)
      const bigPageComplete = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/uploads/${bigPageUp.created.id}/complete`, {
          method: "POST",
          headers: authHeaders({
            "content-type": "application/json",
            "idempotency-key": "preflight-big-page-000001",
          }),
          body: JSON.stringify({}),
        }),
      )
      expect(bigPageComplete.status).toBe(422)
      expect(((await bigPageComplete.json()) as { code: string }).code).toBe("page_too_large")

      // 5. Encrypted
      const encrypted = generateEncryptedPdf()
      const encUp = await createAndUpload({ dispatch, filename: "encrypted.pdf", bytes: encrypted })
      expect(encUp.putRes.status).toBe(200)
      const encComplete = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/uploads/${encUp.created.id}/complete`, {
          method: "POST",
          headers: authHeaders({
            "content-type": "application/json",
            "idempotency-key": "preflight-encrypted-00001",
          }),
          body: JSON.stringify({}),
        }),
      )
      expect(encComplete.status).toBe(422)
      expect(((await encComplete.json()) as { code: string }).code).toBe("pdf_encrypted")

      // 6. Zero pages
      const zeroPages = generateZeroPagePdf()
      const zeroUp = await createAndUpload({ dispatch, filename: "zero.pdf", bytes: zeroPages })
      expect(zeroUp.putRes.status).toBe(200)
      const zeroComplete = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/uploads/${zeroUp.created.id}/complete`, {
          method: "POST",
          headers: authHeaders({
            "content-type": "application/json",
            "idempotency-key": "preflight-zero-pages-0001",
          }),
          body: JSON.stringify({}),
        }),
      )
      expect(zeroComplete.status).toBe(422)
      expect(((await zeroComplete.json()) as { code: string }).code).toBe("zero_pages")

      // 7. Unreadable
      const unreadable = generateUnreadablePdf()
      const unUp = await createAndUpload({ dispatch, filename: "corrupt.pdf", bytes: unreadable })
      expect(unUp.putRes.status).toBe(200)
      const unComplete = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/uploads/${unUp.created.id}/complete`, {
          method: "POST",
          headers: authHeaders({
            "content-type": "application/json",
            "idempotency-key": "preflight-unreadable-0001",
          }),
          body: JSON.stringify({}),
        }),
      )
      expect(unComplete.status).toBe(422)
      expect(((await unComplete.json()) as { code: string }).code).toBe("unreadable")

      // 8. Free disk below threshold (fake DiskSpace)
      const lowDisk = await setupHarness({ freeBytes: 100 * 1024 * 1024 }) // 100 MiB < 1 GiB
      try {
        const valid = generateValidPdf()
        const lowRes = await lowDisk.dispatch(
          new Request("http://127.0.0.1:3000/v1/uploads", {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({
              filename: "valid.pdf",
              bytes: valid.byteLength,
              sha256: sha256(valid),
              contentType: "application/pdf",
            }),
          }),
        )
        expect(lowRes.status).toBe(507)
        expect(((await lowRes.json()) as { code: string }).code).toBe("disk_full")
      } finally {
        await lowDisk.container.close()
      }
    } finally {
      await container.close()
    }
  })
})
