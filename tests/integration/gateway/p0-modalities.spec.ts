import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { createOpenRouterTransport } from "../../../core/adapters/gateway-openrouter/client"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { LocalUserPrincipal } from "../../../core/application/local/principal"

interface P0Capture {
  readonly endpoint: string
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly bodyEncoding: "utf8" | "base64"
  readonly body: string
}

function loadP0Capture(name: string): P0Capture {
  return JSON.parse(
    readFileSync(path.join(process.cwd(), "tests/fixtures/recordings/p0", name), "utf8"),
  ) as P0Capture
}

describe("P0 recorded OpenRouter modalities and SQLite usage store", () => {
  it("AC-57: embeddings, rerank, STT and TTS replays from P0 captures write SQLite usage_ledger rows and fall back to price ceiling for TTS", async () => {
    const captures = new Map<string, P0Capture>([
      ["/embeddings", loadP0Capture("embeddings.json")],
      ["/rerank", loadP0Capture("rerank.json")],
      ["/audio/transcriptions", loadP0Capture("stt.json")],
      ["/audio/speech", loadP0Capture("tts.json")],
    ])

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (c: Buffer) => chunks.push(c))
      req.on("end", () => {
        const cap = captures.get(req.url ?? "")
        if (!cap) {
          res.writeHead(404)
          res.end("not found")
          return
        }
        const contentType = cap.headers["content-type"] ?? "application/json"
        res.writeHead(cap.status, { "Content-Type": contentType })
        if (cap.bodyEncoding === "base64") {
          res.end(Buffer.from(cap.body, "base64"))
        } else {
          res.end(cap.body)
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as AddressInfo).port
    const baseUrl = `http://127.0.0.1:${String(port)}`
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-p0-gw-"))

    try {
      const prep = await prepareDataRoot(tmp)
      const { config } = loadConfig({ CS_DATA_ROOT: tmp, CS_MODEL_BASE_URL: baseUrl })
      const container = compose(config, {
        role: "worker",
        gatewayTransport: createOpenRouterTransport({ baseUrl, apiKey: "test-key" }),
      })

      try {
        const principal: LocalUserPrincipal = {
          kind: "user",
          userId: prep.localUserId,
          workspaceId: prep.defaultWorkspaceId,
          role: "owner",
          via: "local",
        }

        // 1. Embeddings (provider cost 2.4e-7, 1536 dims)
        const rsvEmb = await container.usageMeter.reserve(principal, null, "embed.text", 2_000)
        if (!rsvEmb.ok) throw new Error("expected reservation")
        const emb = await container.gateway.call(
          {
            workspaceId: principal.workspaceId,
            task: "embed.text",
            inputs: { approxInputTokens: 12 },
            constraints: { privacy: "no_train", maxCostUsd: 0.01 },
            jobId: null,
          },
          { kind: "embeddings", input: "Quarterly GDP growth" },
          (raw) => raw as { readonly embeddings: readonly (readonly number[])[] },
          { signal: new AbortController().signal, reservation: rsvEmb.reservation, source: "job", requestId: "p0-emb" },
        )
        expect(emb.value.embeddings[0]).toHaveLength(1536)
        expect(emb.record.costSource).toBe("provider")

        // 2. Rerank (provider cost 0.002 = 2000 micros)
        const rsvRerank = await container.usageMeter.reserve(principal, null, "rerank", 5_000)
        if (!rsvRerank.ok) throw new Error("expected reservation")
        const rerank = await container.gateway.call(
          {
            workspaceId: principal.workspaceId,
            task: "rerank",
            inputs: {},
            constraints: { privacy: "no_train", maxCostUsd: 0.01 },
            jobId: null,
          },
          { kind: "rerank", query: "GDP", documents: ["doc1", "doc2"] },
          (raw) => raw as { readonly results: readonly { readonly index: number }[] },
          { signal: new AbortController().signal, reservation: rsvRerank.reservation, source: "api", requestId: "p0-rerank" },
        )
        expect(rerank.value.results).toHaveLength(2)
        expect(rerank.record.costSource).toBe("provider")
        expect(rerank.record.costMicros).toBe(2_000)

        // 3. STT (provider cost 0.0001 = 100 micros)
        const rsvStt = await container.usageMeter.reserve(principal, null, "stt", 10_000)
        if (!rsvStt.ok) throw new Error("expected reservation")
        const stt = await container.gateway.call(
          {
            workspaceId: principal.workspaceId,
            task: "stt",
            inputs: { audioSeconds: 1 },
            constraints: { privacy: "no_train", maxCostUsd: 0.02 },
            jobId: null,
          },
          { kind: "stt", audioBytes: new Uint8Array([82, 73, 70, 70]) },
          (raw) => raw as { readonly text: string },
          { signal: new AbortController().signal, reservation: rsvStt.reservation, source: "web", requestId: "p0-stt" },
        )
        expect(stt.value.text).toBe("You")
        expect(stt.record.costSource).toBe("provider")
        expect(stt.record.costMicros).toBe(100)

        // 4. TTS (audio/wav, no cost field -> estimated fallback to price ceiling 0.02 = 20_000 micros)
        const rsvTts = await container.usageMeter.reserve(principal, null, "tts", 20_000)
        if (!rsvTts.ok) throw new Error("expected reservation")
        const tts = await container.gateway.call(
          {
            workspaceId: principal.workspaceId,
            task: "tts",
            inputs: {},
            constraints: { privacy: "no_train", maxCostUsd: 0.05 },
            jobId: null,
          },
          { kind: "tts", input: "Revenue rose." },
          (raw) => raw as { readonly audioBase64: string; readonly contentType: string },
          { signal: new AbortController().signal, reservation: rsvTts.reservation, source: "web", requestId: "p0-tts" },
        )
        expect(tts.value.contentType).toContain("audio/wav")
        expect(tts.value.audioBase64.length).toBeGreaterThan(100)
        expect(tts.record.costSource).toBe("estimated")
        expect(tts.record.costMicros).toBe(20_000)
      } finally {
        await container.close()
      }
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
