import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { parseArgs } from "node:util"
import { z } from "zod"
import { createRecordedGatewayTransport } from "../../core/adapters/gateway-recorded"
import { nodeHasher } from "../../core/adapters/hash"
import { createNodeIdGen } from "../../core/adapters/idgen"
import { loadRuleTableFromFs } from "../../core/adapters/rule-table-fs/load"
import { createGateway } from "../../core/application/ai/gateway"
import type { LocalUserPrincipal } from "../../core/application/local/principal"
import { createMemoryUsageStore, createUsageMeter } from "../../core/application/usage/meter"
import { GoldRefSchema } from "../../eval/charts/gold"
import { resolveGoldRef } from "../../eval/gold/refs"
import { checkRecordingRows, loadRecordings } from "../../eval/report/recordings"
import { formatStatsReport } from "../../eval/report/write"

const region = GoldRefSchema.omit({ titleFingerprint: true }).extend({ id: z.string(), title: z.string() })
const casesSchema = z.array(z.object({
  id: z.string(), query: z.string(), queryClass: z.string(), shape: z.string(),
  catalog: z.array(region).min(1), gold: GoldRefSchema,
})).min(1)
const ranked = z.object({ results: z.array(z.object({ index: z.number().int().nonnegative(), relevance_score: z.number() })).min(1) })

const principal: LocalUserPrincipal = {
  kind: "user", userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV", workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV", role: "owner", via: "local",
}

async function run() {
  const { values } = parseArgs({ options: { input: { type: "string", default: "eval/public/t1.json" }, out: { type: "string" } } })
  const cases = casesSchema.parse(JSON.parse(readFileSync(values.input, "utf8")))
  const table = loadRuleTableFromFs("config")
  const records = loadRecordings("eval/recordings")
  checkRecordingRows(records, table)
  const recorded = createRecordedGatewayTransport({ recordings: records })
  const keys = new Set(records.map(rec => rec.cacheKey))
  const clock = { now: () => new Date() }
  const idGen = createNodeIdGen(clock)
  const meter = createUsageMeter({ store: createMemoryUsageStore(), clock, idGen })
  const gateway = createGateway({ table, clock, idGen, hasher: nodeHasher, meter, transport: {
    send(req, signal) {
      if (!keys.has(req.cacheKey)) throw new Error(`Missing T1 recording for ${req.cacheKey}`)
      return recorded.send(req, signal)
    },
  } })
  const results = []
  for (const example of cases) {
    const expected = resolveGoldRef(example.gold, example.catalog)
    const reservation = await meter.reserve(principal, null, "rerank", 5000)
    if (!reservation.ok) throw new Error("T1 reservation refused")
    const response = await gateway.call({
      workspaceId: principal.workspaceId, task: "rerank", inputs: {}, constraints: { privacy: "no_train", maxCostUsd: 0.005 }, jobId: null,
    }, { kind: "rerank", query: example.query, documents: example.catalog.map(item => item.title) }, raw => ranked.parse(raw),
    { reservation: reservation.reservation, signal: new AbortController().signal, source: "job", requestId: example.id })
    const top = response.value.results.toSorted((a, b) => b.relevance_score - a.relevance_score)[0]
    results.push({ id: example.id, shape: example.shape, queryClass: example.queryClass, hit: example.catalog[top.index]?.id === expected })
  }
  const hits = results.filter(row => row.hit).length
  const summary = { tier: "T1", tableVersion: table.tableVersion, queries: cases.length, hits, results }
  const report = `# T1 retrieval replay\n\nTable ${table.tableVersion}\n\n` + formatStatsReport("Hit@1", ["wilson", String(hits), String(cases.length)])
  if (values.out) {
    writeFileSync(values.out, JSON.stringify(summary, null, 2) + "\n")
    writeFileSync(join(dirname(values.out), "report.md"), report)
  } else {
    process.stdout.write(report)
  }
  if (hits !== cases.length) process.exitCode = 1
}

await run()
