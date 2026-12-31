import { describe, expect, it } from "vitest"

import { createConnectionBudget } from "../../../../ui/sse"
import {
  uploadFileBatch,
  type UploadFileProgress,
  type XhrFactory,
  type XhrLike,
  type XhrUploadProgressEvent,
} from "../../../../ui/sources/upload"

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.toString()
  return input.url
}

class FakeXhr implements XhrLike {
  private progressListeners: ((e: XhrUploadProgressEvent) => void)[] = []
  private loadListeners: (() => void)[] = []
  private abortListeners: (() => void)[] = []
  readonly upload = {
    addEventListener: (_type: "progress", listener: (e: XhrUploadProgressEvent) => void): void => {
      this.progressListeners.push(listener)
    },
  }
  status = 200
  statusText = "OK"
  responseText = ""
  private responseHeaders = new Map<string, string>()

  constructor(private readonly onSend: (xhr: FakeXhr, body: Blob | ArrayBuffer | Uint8Array) => void) {}

  addEventListener(type: "load" | "error" | "abort", listener: () => void): void {
    if (type === "load") this.loadListeners.push(listener)
    if (type === "abort") this.abortListeners.push(listener)
  }

  emitProgress(ev: XhrUploadProgressEvent): void {
    for (const fn of this.progressListeners) fn(ev)
  }

  emitLoad(): void {
    for (const fn of this.loadListeners) fn()
  }

  open(): void {
    // No-op in fake XHR
  }

  setRequestHeader(): void {
    // No-op in fake XHR
  }

  getResponseHeader(name: string): string | null {
    return this.responseHeaders.get(name.toLowerCase()) ?? null
  }

  setMockResponse(status: number, body: unknown, headers: Record<string, string> = {}): void {
    this.status = status
    this.responseText = typeof body === "string" ? body : JSON.stringify(body)
    this.responseHeaders = new Map(
      Object.entries({ "content-type": "application/json", ...headers }).map(([k, v]) => [k.toLowerCase(), v]),
    )
  }

  send(body: Blob | ArrayBuffer | Uint8Array): void {
    this.onSend(this, body)
  }

  abort(): void {
    for (const fn of this.abortListeners) fn()
  }
}

describe("Sources upload pipeline", () => {
  it("upload: the content PUT reports progress through XMLHttpRequest upload events; without crypto.subtle the file shows a per-file error and the others continue", async () => {
    const progressEvents: UploadFileProgress[] = []
    let xhrCount = 0
    const fetchPutUrls: string[] = []

    const createXhr: XhrFactory = () =>
      new FakeXhr((xhr, body) => {
        xhrCount += 1
        const total = body instanceof Blob ? body.size : body.byteLength
        xhr.emitProgress({ loaded: Math.floor(total / 2), total, lengthComputable: true })
        xhr.emitProgress({ loaded: total, total, lengthComputable: true })
        xhr.setMockResponse(200, { id: "up_01TEST", sha256: "a".repeat(64), sizeBytes: total, state: "hashing" })
        xhr.emitLoad()
      })

    const fakeFetch: typeof fetch = (input, init) => {
      const url = requestUrl(input)
      const method = init?.method ?? "GET"
      if (method === "PUT") fetchPutUrls.push(url)
      if (url === "/v1/uploads" && method === "POST") {
        return Promise.resolve(
          new Response(
            JSON.stringify({ id: "up_01TEST", batchId: "upb_01TEST", uploadUrl: "/v1/uploads/up_01TEST/content", method: "PUT", expiresAt: "2026-12-26T00:00:00Z" }),
            { status: 201, headers: { "Content-Type": "application/json" } },
          ),
        )
      }
      if (url === "/v1/uploads/up_01TEST/complete" && method === "POST") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              inboxItemId: "up_01TEST",
              jobId: "job_01TEST",
              duplicate: false,
              estimate: { pages: 10, calls: 12, costMicrosLow: 50_000, costMicrosHigh: 100_000, lowUsd: 0.05, highUsd: 0.1, densityVersion: "placeholder-v1", placeholder: true },
            }),
            { status: 202, headers: { "Content-Type": "application/json" } },
          ),
        )
      }
      return Promise.resolve(new Response("{}", { status: 404 }))
    }

    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25])
    const fileA = new File([pdfBytes], "report-a.pdf", { type: "application/pdf" })
    const fileB = new File([pdfBytes], "report-b.pdf", { type: "application/pdf" })

    const results1 = await uploadFileBatch([fileA], {
      fetchImpl: fakeFetch,
      createXhr,
      budget: createConnectionBudget(),
      digestSha256: () => Promise.resolve("a".repeat(64)),
      onProgress: (p) => { progressEvents.push(p) },
    })

    expect(xhrCount).toBe(1)
    expect(fetchPutUrls).toEqual([])
    expect(results1[0]?.status).toBe("completed")
    expect(progressEvents.some((p) => p.phase === "uploading" && p.percent === 50)).toBe(true)
    expect(progressEvents.some((p) => p.phase === "uploading" && p.percent === 100)).toBe(true)

    let callIdx = 0
    const results2 = await uploadFileBatch([fileA, fileB], {
      fetchImpl: fakeFetch,
      createXhr,
      budget: createConnectionBudget(),
      getSubtleCrypto: () => {
        callIdx += 1
        if (callIdx === 1) return
        return {
          digest: () => Promise.resolve(new Uint8Array(32).fill(0xaa).buffer),
        } as unknown as SubtleCrypto
      },
    })

    expect(results2).toHaveLength(2)
    expect(results2[0]?.status).toBe("error")
    expect(results2[0]?.errorMessage).toMatch(/hash|crypto\.subtle|unavailable/i)
    expect(results2[1]?.status).toBe("completed")
  })
})
