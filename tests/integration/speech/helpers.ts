import { readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import type { TestContext } from "vitest"
import { findHighestRouteTableFile } from "../../../core/adapters/rule-table-fs/load"
import type { TransportRequest } from "../../../core/application/ports/gateway"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import tones from "../../fixtures/audio/tones.json"
import { askHarness } from "../ask/helpers"
import { authHeaders, TEST_TOKEN } from "../ingest/helpers"

export function audioForm(
  kind: keyof typeof tones = "webm",
  mime = kind === "mp4" ? "audio/mp4" : "audio/webm;codecs=opus",
) {
  const form = new FormData()
  form.append("audio", new Blob([Buffer.from(tones[kind], "base64")], { type: mime }), "tone")
  return form
}

function recordedResponse(req: TransportRequest) {
  const record = JSON.parse(readFileSync(path.join("tests/fixtures/recordings/p0", req.task + ".json"), "utf8")) as {body:string}
  const payload: unknown = req.task === "stt" ? JSON.parse(record.body) : {audioBase64:record.body,contentType:"audio/wav"}
  return {payload, actualProvider:"fixture", actualModel:req.model, providerCostUsd:null, inputTokens:null, outputTokens:null, latencyMs:1}
}

export async function voiceHarness(ctx: TestContext, disabled: readonly string[] = []) {
  const calls: TransportRequest[] = []
  const h = await askHarness(ctx, {
    setupConfig(dir) {
      const file = findHighestRouteTableFile(path.join(dir, "routes"))
      const table = JSON.parse(readFileSync(file, "utf8")) as { rules: { task: string }[] }
      table.rules = table.rules.filter((row) => !disabled.includes(row.task))
      writeFileSync(file, JSON.stringify(table))
    },
    overrides: {
      gatewayTransport: {
        send(req) {
          calls.push(req)
          return Promise.resolve(recordedResponse(req))
        },
      },
    },
  })
  const dispatch = createV1Dispatcher({
    routes: V1_ROUTES,
    container: h.container,
    port: "3000",
    getLocalToken: () => TEST_TOKEN,
  })
  const post = (endpoint: string, body: BodyInit, headers: Record<string, string> = {}) =>
    dispatch(
      new Request("http://127.0.0.1:3000/v1/voice/" + endpoint, {
        method: "POST",
        body,
        headers: authHeaders(headers),
      }),
    )
  const speak = (subject: unknown, headers: Record<string, string> = {}) =>
    post("speech", JSON.stringify({ subject }), { "content-type": "application/json", ...headers })
  const seedAnswer = () =>
    h.seed(h.principal.workspaceId, {
      sentences: [
        { id: "s1", text: 'You asked: "revenue rose 300 %"', refs: [], estimated: false },
        { id: "s2", text: "Each statement links to the crop it cites.", refs: [], estimated: false },
      ],
    })
  return { ...h, calls, post, speak, seedAnswer, dispatch }
}
