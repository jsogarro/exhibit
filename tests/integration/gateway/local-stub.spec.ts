import http from "node:http"
import type { AddressInfo } from "node:net"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { createOpenRouterTransport } from "../../../core/adapters/gateway-openrouter/client"
import { nodeHasher } from "../../../core/adapters/hash"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { loadRuleTableFromFs } from "../../../core/adapters/rule-table-fs/load"
import { createGateway } from "../../../core/application/ai/gateway"
import type { LocalUserPrincipal } from "../../../core/application/local/principal"
import { createMemoryUsageStore, createUsageMeter } from "../../../core/application/usage/meter"

const PRINCIPAL: LocalUserPrincipal = {
  kind: "user",
  userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  role: "owner",
  via: "local",
}

describe("local OpenAI-compatible stub", () => {
  it("AC-60: a local OpenAI-compatible stub serves chat, vision and embeddings with the table's model id", async () => {
    const receivedModels: string[] = []
    const receivedPaths: string[] = []

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (c: Buffer) => chunks.push(c))
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          readonly model: string
          readonly messages?: readonly { readonly content: unknown }[]
        }
        receivedPaths.push(req.url ?? "")
        receivedModels.push(body.model)
        res.writeHead(200, { "Content-Type": "application/json" })
        if (req.url === "/embeddings") {
          res.end(
            JSON.stringify({
              object: "list",
              model: body.model,
              data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] }],
              usage: { prompt_tokens: 5, total_tokens: 5 },
            }),
          )
          return
        }
        res.end(
          JSON.stringify({
            id: "local-1",
            model: body.model,
            choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ ok: true, model: body.model }) } }],
            usage: { prompt_tokens: 20, completion_tokens: 10 },
          }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as AddressInfo).port
    const baseUrl = `http://127.0.0.1:${String(port)}`

    try {
      const table = loadRuleTableFromFs(path.join(process.cwd(), "config"))
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createNodeIdGen(clock)
      const store = createMemoryUsageStore()
      const meter = createUsageMeter({ store, clock, idGen })
      const transport = createOpenRouterTransport({ baseUrl })
      const gateway = createGateway({ table, transport, meter, hasher: nodeHasher, clock, idGen })

      // 1. Chat (no images)
      const rsv1 = await meter.reserve(PRINCIPAL, null, "extract.page.detect", 0)
      if (!rsv1.ok) throw new Error("expected reservation")
      const chatRes = await gateway.call(
        {
          workspaceId: PRINCIPAL.workspaceId,
          task: "extract.page.detect",
          inputs: { imageCount: 0 },
          constraints: { privacy: "local_only", maxCostUsd: 0 },
          jobId: null,
        },
        { kind: "chat", messages: [{ role: "user", content: "hello" }] },
        (raw) => {
          const chat = raw as { readonly text: string; readonly finishReason?: string }
          return { ...(JSON.parse(chat.text) as { readonly ok: boolean; readonly model: string }), finishReason: chat.finishReason }
        },
        { signal: new AbortController().signal, reservation: rsv1.reservation, source: "web", requestId: "req-local-chat" },
      )
      expect(chatRes.value).toEqual({ ok: true, model: "local/llama-3.2-vision", finishReason: "STOP" })

      // 2. Vision (image_url content)
      const rsv2 = await meter.reserve(PRINCIPAL, null, "extract.page.detect", 0)
      if (!rsv2.ok) throw new Error("expected reservation")
      const visionRes = await gateway.call(
        {
          workspaceId: PRINCIPAL.workspaceId,
          task: "extract.page.detect",
          inputs: { imageCount: 1 },
          constraints: { privacy: "local_only", maxCostUsd: 0 },
          jobId: null,
        },
        {
          kind: "chat",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Detect charts" },
                { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
              ],
            },
          ],
        },
        (raw) => {
          const chat = raw as { readonly text: string; readonly finishReason?: string }
          return { ...(JSON.parse(chat.text) as { readonly ok: boolean; readonly model: string }), finishReason: chat.finishReason }
        },
        { signal: new AbortController().signal, reservation: rsv2.reservation, source: "job", requestId: "req-local-vis" },
      )
      expect(visionRes.value).toEqual({ ok: true, model: "local/llama-3.2-vision", finishReason: "STOP" })

      // 3. Embeddings
      const rsv3 = await meter.reserve(PRINCIPAL, null, "embed.text", 0)
      if (!rsv3.ok) throw new Error("expected reservation")
      const embRes = await gateway.call(
        {
          workspaceId: PRINCIPAL.workspaceId,
          task: "embed.text",
          inputs: { approxInputTokens: 5 },
          constraints: { privacy: "local_only", maxCostUsd: 0 },
          jobId: null,
        },
        { kind: "embeddings", input: "GDP growth 2024" },
        (raw) => raw as { readonly embeddings: readonly (readonly number[])[] },
        { signal: new AbortController().signal, reservation: rsv3.reservation, source: "job", requestId: "req-local-emb" },
      )
      expect(embRes.value.embeddings[0]).toEqual([0.1, 0.2, 0.3])

      expect(receivedPaths).toEqual(["/chat/completions", "/chat/completions", "/embeddings"])
      expect(receivedModels).toEqual([
        "local/llama-3.2-vision",
        "local/llama-3.2-vision",
        "local/nomic-embed-text",
      ])
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })
})
