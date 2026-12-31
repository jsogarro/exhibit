import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"

import { createFakeGatewayTransport } from "../../../../core/adapters/gateway-fake"
import { compose } from "../../../../core/compose"
import { loadConfig } from "../../../../core/config/load"
import type { Id } from "../../../../core/domain/ids"

const [dataRoot, workspaceId, userId] = process.argv.slice(2)

async function main(): Promise<void> {
  const transport = createFakeGatewayTransport((req) => ({
    kind: "ok",
    payload: { ok: true, task: req.task },
    actualModel: req.model,
    actualProvider: req.provider.order[0] ?? "fake",
    inputTokens: 1,
    outputTokens: 1,
    providerCostUsd: 0,
    latencyMs: 1,
  }))
  const container = compose(loadConfig({ CS_DATA_ROOT: dataRoot }).config, { role: "worker", gatewayTransport: transport })
  const index = container.services.index
  if (!index) throw new Error("index service missing")
  const scope = { workspaceId: workspaceId as Id<"ws">, actor: { kind: "user" as const, userId: userId as Id<"usr"> }, requestId: "req-results-seed" }
  const db = new BetterSqlite3(path.join(dataRoot, "catalog.db"))
  const versions = db.prepare("select id from document_version where state = 'published' order by publish_seq").all() as { readonly id: Id<"dv"> }[]
  db.close()
  for (const version of versions) await index.indexKeywordForVersion(scope, version.id, { vectorPending: false })
  await container.close()
}

main().catch((err: unknown) => {
  console.error(err)
  process.exit(1)
})
