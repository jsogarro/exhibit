import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  runP0Capabilities,
  type P0Transport,
  type P0TransportResponse,
} from "../../../scripts/p0-capabilities"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe("scripts/p0-capabilities", () => {
  it("P0: records each modality as available or missing from recorded responses", async () => {
    const dir = makeTempDir("exhibit-p0-")
    const dataRoot = path.join(dir, "data")
    const outPath = path.join(dir, "p0.json")
    const captureDir = path.join(dir, "capture")

    const recordedResponses: Record<string, P0TransportResponse> = {
      "/embeddings": {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-request-id": "req-emb-1",
          "set-cookie": "secret=should-be-redacted",
        },
        body: JSON.stringify({
          data: [{ embedding: [0.1, 0.2, 0.3, 0.4] }],
          usage: { prompt_tokens: 8, cost: 0.000012 },
        }),
      },
      "/rerank": {
        status: 404,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ error: { message: "Not Found" } }),
      },
      "/audio/transcriptions": {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: "synthetic test audio",
          usage: { total_cost: 0.0001 },
        }),
      },
      "/audio/speech": {
        status: 404,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ error: { message: "TTS endpoint not supported" } }),
      },
    }

    const fakeTransport: P0Transport = (req) => {
      const url = new URL(req.url)
      const matched = Object.entries(recordedResponses).find(([suffix]) =>
        url.pathname.endsWith(suffix),
      )
      if (!matched) {
        return Promise.reject(new Error(`Unexpected URL in fake transport: ${req.url}`))
      }
      return Promise.resolve(matched[1])
    }

    const logLines: string[] = []
    const report = await runP0Capabilities({
      maxUsd: 1.0,
      budget: "p0-test",
      dataRoot,
      outPath,
      captureDir,
      apiKey: "test-openrouter-secret-token",
      transport: fakeTransport,
      log: (line) => {
        logLines.push(line)
      },
    })

    expect(report.modalities.embeddings.status).toBe("available")
    expect(report.modalities.embeddings.costField).toBe("usage.cost")
    expect(report.modalities.embeddings.observedCostUsd).toBe(0.000012)
    expect(report.modalities.embeddings.dims).toBe(4)

    expect(report.modalities.rerank.status).toBe("missing")
    expect(report.modalities.stt.status).toBe("available")
    expect(report.modalities.stt.costField).toBe("usage.total_cost")
    expect(report.modalities.tts.status).toBe("missing")

    expect(report.ulidCheck.passed).toBe(true)
    expect(report.ulidCheck.length).toBe(30)

    expect(existsSync(outPath)).toBe(true)
    const capturedEmb = readFileSync(path.join(captureDir, "embeddings.json"), "utf8")
    expect(capturedEmb).not.toContain("test-openrouter-secret-token")
    expect(capturedEmb).not.toContain("should-be-redacted")

    // Default transport must fail closed under the offline test guard (no live network call).
    await expect(
      runP0Capabilities({
        maxUsd: 1.0,
        budget: "p0-offline-check",
        dataRoot,
        apiKey: "test-openrouter-secret-token",
        log: (line) => {
          logLines.push(line)
        },
      }),
    ).rejects.toThrow(/Offline test guard blocked fetch/)
  })
})

describe("P0 committed captures", () => {
  it("P0: the committed live captures answer every planned modality with HTTP 200", () => {
    const dir = path.resolve(process.cwd(), "tests/fixtures/recordings/p0")
    for (const modality of ["embeddings", "rerank", "stt", "tts"] as const) {
      const capture = JSON.parse(readFileSync(path.join(dir, `${modality}.json`), "utf8")) as { readonly status: number; readonly body: string }
      expect(capture.status, `${modality}: ${capture.body.slice(0, 200)}`).toBe(200)
    }
  })

  it("P0: committed captures strip live request headers and use deterministic synthetic body IDs", () => {
    const dir = path.resolve(process.cwd(), "tests/fixtures/recordings/p0")
    for (const modality of ["embeddings", "rerank", "stt", "tts"] as const) {
      const capture = JSON.parse(readFileSync(path.join(dir, `${modality}.json`), "utf8")) as {
        readonly headers: Readonly<Record<string, string>>
        readonly bodyEncoding: "utf8" | "base64"
        readonly body: string
      }
      expect(Object.keys(capture.headers), `${modality} headers`).toEqual(["content-type"])
      if (capture.bodyEncoding === "utf8") {
        const parsed = JSON.parse(capture.body) as { readonly id?: unknown }
        if (parsed.id !== undefined) {
          expect(parsed.id, `${modality} body id`).toMatch(/^gen-p0-fixture-[a-z]+-\d{3}$/)
        }
      } else {
        const buf = Buffer.from(capture.body, "base64")
        expect(buf.subarray(0, 4).toString("latin1")).toBe("RIFF")
        const chunkIds: string[] = []
        let off = 12
        while (off + 8 <= buf.length) {
          chunkIds.push(buf.subarray(off, off + 4).toString("latin1"))
          const size = buf.readUInt32LE(off + 4)
          off += 8 + size + (size % 2)
        }
        expect(chunkIds).toEqual(["fmt ", "data"])
      }
    }
  })
})
