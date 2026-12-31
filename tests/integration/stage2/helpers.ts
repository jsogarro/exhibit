import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"

import type { FakeTransportOutcome } from "../../../core/adapters/gateway-fake"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { TransportRequest } from "../../../core/application/ports/gateway"
import { compose, type ComposeOverrides } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createFixtureConfigDir } from "../../helpers/fixture-config"
import { createSimpleStage1Transport, makeStage1OkOutcome } from "../ingest/helpers"

const FIXTURES = path.join(import.meta.dirname, "../../fixtures")
export const CLOCK = { now: () => new Date("2026-12-28T12:00:00.000Z") }

export function modelOutcome(value: unknown, opts: { readonly costUsd?: number; readonly model?: string } = {}): FakeTransportOutcome {
  return {
    kind: "ok",
    payload: { choices: [{ message: { content: JSON.stringify(value) }, finish_reason: "stop" }] },
    actualModel: opts.model ?? "google/gemini-2.5-flash-lite",
    actualProvider: "Google AI Studio",
    inputTokens: 300,
    outputTokens: 100,
    providerCostUsd: opts.costUsd ?? 0.001,
    latencyMs: 5,
  }
}

// box_2d is [ymin, xmin, ymax, xmax] on a 0-1000 grid.
export function boxFor(b: { readonly x: number; readonly y: number; readonly w: number; readonly h: number }): number[] {
  return [b.y, b.x, b.y + b.h, b.x + b.w].map((v) => Math.round(v * 1000))
}

export interface Stage2Script {
  readonly stage1: (req: TransportRequest, idx: number) => readonly Record<string, unknown>[]
  readonly byTask?: Partial<Record<string, (req: TransportRequest, idx: number) => FakeTransportOutcome>>
  readonly stage1CostUsd?: number
}

export function createStage2Transport(script: Stage2Script) {
  const calls: { task: string; model: string }[] = []
  const counts = new Map<string, number>()
  const transport = createSimpleStage1Transport((req) => {
    calls.push({ task: req.task, model: req.model })
    const n = counts.get(req.task) ?? 0
    counts.set(req.task, n + 1)
    if (req.task === "extract.page.detect") return makeStage1OkOutcome(script.stage1(req, n), { costUsd: script.stage1CostUsd })
    const handler = script.byTask?.[req.task]
    if (!handler) throw new Error(`unexpected ${req.task} call`)
    return handler(req, n)
  })
  return { transport, calls }
}

export interface Stage2Env {
  readonly dir: string
  readonly configDir: string
  readonly cleanup: () => void
}

export async function createStage2Env(options: { readonly fixtureDirs?: readonly string[]; readonly selection?: boolean } = {}): Promise<Stage2Env> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cs-stage2-int-"))
  await prepareDataRoot(dir, { clock: CLOCK })
  const cfg = createFixtureConfigDir({ fixtureDirs: (options.fixtureDirs ?? ["routes-stage2"]).map((d) => path.join(FIXTURES, d)) })
  if (options.selection ?? true) {
    mkdirSync(path.join(cfg.configDir, "extraction"), { recursive: true })
    copyFileSync(path.join(FIXTURES, "stage2/selection.json"), path.join(cfg.configDir, "extraction/selection.json"))
  }
  return {
    dir,
    configDir: cfg.configDir,
    cleanup: () => {
      cfg.cleanup()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export function composeStage2(env: Stage2Env, overrides: ComposeOverrides, extraEnv: Record<string, string> = {}) {
  return compose(loadConfig({ CS_DATA_ROOT: env.dir, CS_CONFIG_DIR: env.configDir, ...extraEnv }).config, { clock: CLOCK, role: "worker", ...overrides })
}

export function queryDb<T>(env: Stage2Env, sql: string, ...args: unknown[]): T[] {
  const db = new BetterSqlite3(path.join(env.dir, "catalog.db"), { readonly: true })
  try {
    return db.prepare(sql).all(...args) as T[]
  } finally {
    db.close()
  }
}
