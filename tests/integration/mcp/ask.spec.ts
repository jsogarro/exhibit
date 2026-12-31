import { expect, it } from "vitest"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { V1_ROUTES } from "../../../http/routes"
import { buildMcpToolRegistry, invokeMcpTool } from "../../../mcp/tools"
import { askHarness } from "../ask/helpers"
import { drainWorkerJobs } from "../ingest/helpers"
import { modelOutcome } from "../stage2/helpers"

it("AC-58@M7: MCP ask writes ledger rows with source mcp and stops at the per-ask caps",async (ctx)=>{
  const transport = createFakeGatewayTransport(() => modelOutcome({requested:[],nextQuery:"revenue"}))
  const h = await askHarness(ctx,{overrides:{gatewayTransport:transport},config:{CS_ASK_MAX_MODEL_CALLS:"1"}})
  const result = await invokeMcpTool({tools:buildMcpToolRegistry(V1_ROUTES),name:"ask",args:{question:"Revenue?"},
    principal:h.principal,services:h.container.services,sseHub:h.container.sseHub,requestId:"mcp_test"})
  const {id} = result.data as {id:string}
  await drainWorkerJobs(h.container)
  expect(h.writer.readOnly(db=>db.prepare("select source from usage_ledger where ask_id=?").all(id))).toEqual([{source:"mcp"}])
  expect((await h.get(id)).answer?.capReached).toBe("model_calls")
})
