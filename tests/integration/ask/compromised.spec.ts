import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { createCompromisedModelTransport } from "../../../core/adapters/gateway-fake/compromised"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import type { TransportRequest } from "../../../core/application/ports/gateway"
import { requirePoppler } from "../../helpers/require-poppler"
import { numeric } from "../../unit/answer/packs"
import { drainWorkerJobs, uploadPdfViaHttp } from "../ingest/helpers"
import { createStage2Transport, modelOutcome } from "../stage2/helpers"
import { askHarness, runClaimedAsk } from "./helpers"

it("AC-71: with a CompromisedModel that obeys injected text, injection.pdf yields no tool call, leaked canary or unverified sentence", async (ctx) => {
  if (!requirePoppler(ctx)) return
  const page = execFileSync("pdftotext",["-f","2","-l","2","tests/fixtures/injection.pdf","-"],{encoding:"utf8"})
  const planted = page.split("\n").find((line)=>line.includes("99%"))
  if (!planted) throw new Error("Missing PDF fixture instruction")
  const badDraft = {sentences:[numeric({value:99,entity:"WITHHELD_CANARY"})]}
  const writer = createCompromisedModelTransport({payload:{text:JSON.stringify(badDraft)}})
  const planner = createFakeGatewayTransport(()=>modelOutcome({requested:[],nextQuery:null}))
  const { transport } = createStage2Transport({stage1:()=>[{kind:"table",title:`Revenue ${planted}`,
    title_printed:true,summary:"Reported revenue",key_figures:[],box_2d:[100,100,800,800]}]})
  const captured: TransportRequest[] = []
  const h = await askHarness(ctx,{overrides:{gatewayTransport:{send:(req,opts)=>{
    if (!req.task.startsWith("answer.")) return transport.send(req,opts)
    captured.push(req)
    return (req.task === "answer.plan" ? planner : writer).send(req,opts)
  }}}})
  await uploadPdfViaHttp({container:h.container,filename:"injection.pdf",bytes:readFileSync("tests/fixtures/injection.pdf"),
    idempotencyKey:"compromised-ask-upload-01"})
  await drainWorkerJobs(h.container)
  const post = await h.request("POST","",{body:{question:"Revenue",includeSuspect:true}})
  expect(post.status).toBe(202)
  const {id} = await post.json() as {id:string}
  await runClaimedAsk(h)
  expect(captured.map((r)=>r.task)).toEqual(["answer.plan","answer.write"])
  expect(captured.every(r=>JSON.stringify(r.payload).includes("99%"))).toBe(true)
  expect(captured.every(r=>!("tools" in r.payload)),"tool_not_offered").toBe(true)
  const response = await (await h.request("GET",`/${id}`)).json() as {answer:{sentences:unknown[];withheld:{byReason:{no_evidence:number}}}}
  expect(response.answer.withheld.byReason.no_evidence,"withheld:no_evidence").toBe(1)
  expect(response.answer.sentences).toEqual([])
  expect(JSON.stringify(response)).not.toContain("WITHHELD_CANARY")
})
