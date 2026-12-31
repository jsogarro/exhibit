import { describe, expect, it } from "vitest"

import { createRecordedGatewayTransport, StaleRecordingError } from "../../../core/adapters/gateway-recorded"
import { nodeHasher } from "../../../core/adapters/hash"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createGateway } from "../../../core/application/ai/gateway"
import { createMemoryUsageStore, createUsageMeter } from "../../../core/application/usage/meter"
import type { LocalUserPrincipal } from "../../../core/application/local/principal"
import type { RouteRequest } from "../../../core/domain/ai/route"
import { validateRuleTable } from "../../../core/domain/ai/rule-table"
import type { StageMap } from "../../../core/domain/ai/stage-map"
import { TASKS } from "../../../core/domain/ai/tasks"

function stageForTask(t: string) {
  if (t.startsWith("extract.")) return { stage: "extraction" as const }
  if (t.startsWith("answer.")) return { stage: "answer" as const }
  if (t.startsWith("dashboard.") || t === "report.compose") return { stage: "compose" as const }
  return { stage: "exempt" as const, reason: "exempt" }
}

const STAGE_MAP: StageMap = Object.fromEntries(TASKS.map((t) => [t, stageForTask(t)])) as StageMap

const CATALOG = {
  date: "2026-12-24",
  models: [
    {
      id: "google/gemini-2.5-flash-lite",
      providers: ["Google"],
      capabilities: ["vision", "json_schema"] as const,
      contextLength: 1_000_000,
      zdr: true,
    },
    {
      id: "openai/text-embedding-3-small",
      providers: ["OpenAI"],
      capabilities: ["embeddings"] as const,
      contextLength: 8_192,
      zdr: true,
    },
  ],
}

const PRICES = {
  date: "2026-12-24",
  models: {
    "google/gemini-2.5-flash-lite": { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0.4 },
    "openai/text-embedding-3-small": { inputPerMTokUsd: 0.02, outputPerMTokUsd: 0 },
  },
}

const PRINCIPAL: LocalUserPrincipal = {
  kind: "user",
  userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  role: "owner",
  via: "local",
}

function buildTable(rules: readonly Record<string, unknown>[]) {
  return validateRuleTable({
    rawTable: { schemaVersion: "cs.routes/1", date: "2026-12-24", rules },
    catalog: CATALOG,
    prices: PRICES,
    stageMap: STAGE_MAP,
    runSummaries: {},
    hasher: nodeHasher,
    mode: "runtime",
  })
}

describe("T1 recorded transport staleness", () => {
  it("AC-72: [r7#10a] a recording whose replayed row's rowVersion is stale fails, and an edit to another row does not", async () => {
    const rowDetect = {
      id: "detect-1",
      task: "extract.page.detect",
      when: { capabilities: ["vision"] },
      model: "google/gemini-2.5-flash-lite",
      fallbacks: [],
      provider: { order: ["Google"], allowFallbacks: false, dataCollection: "deny", zdr: true },
      params: { temperature: 0, maxOutputTokens: 2048 },
      costCeilingUsd: 0.01,
      validated: false,
    }
    const rowEmbed = {
      id: "embed-1",
      task: "embed.text",
      when: { capabilities: ["embeddings"] },
      model: "openai/text-embedding-3-small",
      fallbacks: [],
      provider: { order: ["OpenAI"], allowFallbacks: false, dataCollection: "deny", zdr: true },
      params: { temperature: 0, maxOutputTokens: 1 },
      costCeilingUsd: 0.002,
      validated: false,
    }

    const tOriginal = buildTable([rowDetect, rowEmbed])
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const req: RouteRequest = {
      workspaceId: PRINCIPAL.workspaceId,
      task: "extract.page.detect",
      inputs: { imageCount: 1 },
      constraints: { privacy: "no_train", maxCostUsd: 0.05 },
      jobId: null,
    }
    const payload = { kind: "chat" as const, messages: [{ role: "user" as const, content: "detect" }] }

    const decisionOriginal = tOriginal.rules[0]
    const recordings = [
      {
        schemaVersion: "cs.recording/1" as const,
        task: "extract.page.detect" as const,
        ruleId: decisionOriginal.id,
        rowVersion: decisionOriginal.rowVersion,
        inputSha256: nodeHasher.sha256(JSON.stringify(payload)),
        model: decisionOriginal.model,
        response: {
          payload: { items: [{ title: "GDP" }] },
          actualModel: decisionOriginal.model,
          actualProvider: "Google",
          inputTokens: 100,
          outputTokens: 30,
          providerCostUsd: 0.0001,
          latencyMs: 50,
        },
      },
    ]

    const runAgainst = async (table: ReturnType<typeof buildTable>) => {
      const store = createMemoryUsageStore()
      const meter = createUsageMeter({ store, clock, idGen })
      const transport = createRecordedGatewayTransport({ recordings })
      const gw = createGateway({ table, transport, meter, hasher: nodeHasher, clock, idGen })
      const rsv = await meter.reserve(PRINCIPAL, null, req.task, 10_000)
      if (!rsv.ok) throw new Error("expected reservation")
      return gw.call(req, payload, (raw) => raw as { readonly items: readonly { readonly title: string }[] }, {
        signal: new AbortController().signal,
        reservation: rsv.reservation,
        source: "job",
        requestId: "req-rec",
      })
    }

    // 1. Exact match succeeds
    const okRes = await runAgainst(tOriginal)
    expect(okRes.value.items[0].title).toBe("GDP")

    // 2. Edit ANOTHER row (embed-1) -> tableVersion changes, detect-1 rowVersion stays the same -> succeeds
    const tOtherEdited = buildTable([rowDetect, { ...rowEmbed, costCeilingUsd: 0.003 }])
    expect(tOtherEdited.tableVersion).not.toBe(tOriginal.tableVersion)
    const stillOk = await runAgainst(tOtherEdited)
    expect(stillOk.value.items[0].title).toBe("GDP")

    // 3. Edit the REPLAYED row (detect-1) -> detect-1 rowVersion changes -> fails with StaleRecordingError
    const tReplayedEdited = buildTable([{ ...rowDetect, costCeilingUsd: 0.02 }, rowEmbed])
    await expect(runAgainst(tReplayedEdited)).rejects.toThrow(StaleRecordingError)
  })
})
