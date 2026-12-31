import * as path from "node:path"

import { loadRuleTableFromFs } from "../core/adapters/rule-table-fs/load"
import { createPopplerPdfProcessor } from "../core/adapters/pdf-poppler/preflight"
import { createPosixSandboxRunner } from "../core/adapters/pdf-poppler/sandbox"
import type { Gateway } from "../core/application/ports/gateway"
import type { PdfProcessor } from "../core/application/ports/pdf"
import { compose, prepareCorpusDataRoot } from "../core/compose"
import { loadConfig } from "../core/config/load"
import type { PrivacyLevel } from "../core/domain/ai/privacy"
import { route, RouteError } from "../core/domain/ai/route"
import type { ValidatedRuleTable } from "../core/domain/ai/rule-table"
import { createGatewayCaller, createGatewayTableCaller } from "./gateway-caller"
import type { ChartModelCaller } from "./charts/types"
import type { EvalTask, RouteEstimate, RouteLookup } from "./run-support"
import type { TableModelCaller } from "./tables/methods"

const APPROX_INPUT_TOKENS = 3_000
const APPROX_OUTPUT_TOKENS = 4_000
const NO_ROUTE_TABLE_VERSION = "0".repeat(64)
// Until W06 ships rows for the chart and table tasks, estimates borrow the nearest extraction row.
const PROXY_TASK: Readonly<Record<EvalTask, "extract.page.detect" | "extract.check.second">> = {
  "extract.chart.series": "extract.page.detect",
  "extract.table.cells": "extract.page.detect",
  "extract.check.second": "extract.check.second",
}

function estimateFor(table: ValidatedRuleTable, task: EvalTask | "extract.page.detect", privacy: PrivacyLevel): RouteEstimate {
  const decision = route(table, {
    workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    task,
    inputs: { imageCount: 1, approxInputTokens: APPROX_INPUT_TOKENS, approxOutputTokens: APPROX_OUTPUT_TOKENS, requiredCapabilities: ["vision", "json_schema"] },
    constraints: { privacy, maxCostUsd: 1 },
    jobId: null,
  })
  return { model: decision.model, provider: decision.provider.order[0] ?? "unknown", tableVersion: decision.tableVersion, costCeilingUsd: decision.costCeilingUsd, proxy: false }
}

export function routeLookupFromTable(table: ValidatedRuleTable, privacy: PrivacyLevel): RouteLookup {
  return (task) => {
    try {
      return estimateFor(table, task, privacy)
    } catch (err) {
      if (!(err instanceof RouteError)) {
        throw err
      }
      return { ...estimateFor(table, PROXY_TASK[task], privacy), proxy: true }
    }
  }
}

// Candidate tables load only in eval-harness mode; runtime compose refuses them by design.
function loadEvalRuleTable(env: Readonly<Record<string, string | undefined>>): ValidatedRuleTable {
  const candidate = env.CS_MODEL_RULES_FILE ? { rulesFile: env.CS_MODEL_RULES_FILE, mode: "eval-harness" as const } : {}
  return loadRuleTableFromFs(path.resolve("config"), undefined, candidate)
}

export function loadRouteLookup(env: Readonly<Record<string, string | undefined>>): RouteLookup {
  return routeLookupFromTable(loadEvalRuleTable(env), (env.CS_PRIVACY_LEVEL as PrivacyLevel | undefined) ?? "no_train")
}

export function createPoppler(): PdfProcessor {
  return createPopplerPdfProcessor({ sandbox: createPosixSandboxRunner({ mode: "auto" }) })
}

export interface PaidCallers {
  readonly chart: ChartModelCaller
  readonly table: TableModelCaller
  readonly gateway?: Gateway
  close(): Promise<void>
}

// Not exercised against a live transport by any test: the paid run is the coordinator's step.
export async function createPaidCallers(env: Readonly<Record<string, string | undefined>>, dataRoot: string): Promise<PaidCallers> {
  await prepareCorpusDataRoot(dataRoot, {})
  const config = loadConfig({ ...env, CS_DATA_ROOT: dataRoot, CS_DATA_ROOT_FILE: undefined }).config
  const container = compose(config, { role: "worker", ruleTable: loadEvalRuleTable(env) })
  const principal = await container.localPrincipal.getLocalPrincipal()
  const deps = { gateway: container.gateway, meter: container.usageMeter, principal, privacy: config.CS_PRIVACY_LEVEL }
  return { chart: createGatewayCaller(deps), table: createGatewayTableCaller(deps), gateway: container.gateway, close: () => container.close() }
}

export const NO_CALLS: PaidCallers = {
  chart: { call: () => Promise.reject(new Error("dry-run: no model calls")) },
  table: { call: () => Promise.reject(new Error("dry-run: no model calls")) },
  close: () => Promise.resolve(),
}

export { NO_ROUTE_TABLE_VERSION }
