import type { TestContext } from "vitest"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import type { ComposeOverrides } from "../../../core/compose"
import type { ReleasedAnswer } from "../../../core/domain/answer/release"
import type { AskJob } from "../../../core/application/ask/store"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { authHeaders, TEST_TOKEN } from "../ingest/helpers"
import { composeStage2, createStage2Env } from "../stage2/helpers"

export async function askHarness(ctx: TestContext, options: {
  readonly overrides?: ComposeOverrides
  readonly config?: Record<string, string>
  readonly setupConfig?: (dir: string) => void
} = {}) {
  const env = await createStage2Env({ fixtureDirs: ["routes-answer"], selection: false })
  ctx.onTestFinished(env.cleanup)
  options.setupConfig?.(env.configDir)
  const container = composeStage2(env, {
    gatewayTransport: { send: () => Promise.reject(new Error("Unexpected model request")) },
    ...options.overrides,
  }, options.config)
  ctx.onTestFinished(() => container.close())
  const principal = await container.localPrincipal.getLocalPrincipal()
  const writer = (container.catalog as SqliteCatalogStore).writer
  const dispatch = createV1Dispatcher({ routes: V1_ROUTES, container, port: "3000", getLocalToken: () => TEST_TOKEN })
  const request = (method: string, suffix = "", input: {body?:unknown;headers?:Record<string,string>} = {}) =>
    dispatch(new Request(`http://127.0.0.1:3000/v1/asks${suffix}`, {
      method, headers: authHeaders({ "content-type": "application/json", "idempotency-key": crypto.randomUUID(), ...input.headers }),
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
    }))
  const seed = async (workspaceId = principal.workspaceId, answer?: unknown) => {
    const id = container.idGen.next("ask")
    await writer.write((db) => db.prepare(`insert into ask
      (workspace_id,id,created_by,principal_json,question,state,released_json,created_at)
      values (?,?,?,'{}','private question','completed',?,?)`).run(workspaceId, id, principal.userId,
      answer ? JSON.stringify(answer) : null, container.clock.now().toISOString()))
    return id
  }
  const get = async (id:string) => (await (await request("GET",`/${id}`)).json()) as {state:string;answer:ReleasedAnswer|null}
  return { env, container, principal, writer, request, get, seed }
}

export async function runClaimedAsk(h: Awaited<ReturnType<typeof askHarness>>) {
  const job = await h.container.jobs.claim("test-ask", ["ask.run"], 60_000)
  const service = h.container.services.asks
  if (!job || !service) throw new Error("Missing ask job")
  await service.run(
    { workspaceId: job.workspaceId, jobId: job.id, signal: new AbortController().signal },
    JSON.parse(job.payloadJson) as AskJob,
  )
}
