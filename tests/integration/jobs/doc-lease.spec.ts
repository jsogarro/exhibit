import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { spawnGuardedAsync } from "../../helpers/spawn"

function seededEntropy(seed: number): EntropySource {
  let state = seed >>> 0
  return {
    randomBytes(count: number): Uint8Array {
      const out = new Uint8Array(count)
      for (let i = 0; i < count; i += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        out[i] = (state >>> 24) & 0xff
      }
      return out
    },
  }
}

interface TraceEvent {
  readonly docId: string
  readonly host: string
  readonly kind: "enter" | "exit"
  readonly atMs: number
}

describe("document lease exclusivity across processes", () => {
  it("AC-20: two jobs on one document never overlap across two processes with different hostnames; different documents run in parallel", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-doc-lease-"))
    try {
      const clock = { now: () => new Date() }
      const idGen = createIdGen(clock, seededEntropy(82))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const tracePath = path.join(tmp, "trace.jsonl")
      writeFileSync(tracePath, "", "utf8")

      const runnerScript = path.join(tmp, "doc-runner.mts")
      writeFileSync(
        runnerScript,
        `
        import { appendFileSync, readFileSync } from "node:fs";
        import { createSqliteCatalogStore } from ${JSON.stringify(path.resolve(process.cwd(), "core/adapters/catalog-sqlite/store.ts"))};
        import { createSqliteLeaseStore, docLeaseName } from ${JSON.stringify(path.resolve(process.cwd(), "core/adapters/queue-sqlite/index.ts"))};
        import { createNodeIdGen } from ${JSON.stringify(path.resolve(process.cwd(), "core/adapters/idgen/index.ts"))};
        import { systemClock } from ${JSON.stringify(path.resolve(process.cwd(), "core/adapters/clock/index.ts"))};

        const [dbPath, wsId, docId, ownerId, hostLabel, holdMsStr, traceFile, peerDocId] = process.argv.slice(2);
        const holdMs = Number(holdMsStr);
        const idGen = createNodeIdGen(systemClock);
        const store = createSqliteCatalogStore({ dbPath, clock: systemClock, idGen, role: "worker", busyTimeoutMs: 15_000 });
        const leases = createSqliteLeaseStore({ writer: store.writer, clock: systemClock });
        const name = docLeaseName(wsId, docId);
        try {
          let handle = null;
          while (!handle) {
            handle = await leases.acquire(name, ownerId, 10_000);
            if (!handle) await new Promise((r) => setTimeout(r, 15));
          }
          appendFileSync(traceFile, JSON.stringify({ docId, host: hostLabel, kind: "enter", atMs: Date.now() }) + "\\n");
          await new Promise((r) => setTimeout(r, holdMs));
          // A parallel peer must enter while this lease is held; give up after 3 s, inside the 10 s lease TTL, so serialization fails the overlap check.
          const peerEntered = () => readFileSync(traceFile, "utf8").split("\\n").filter(Boolean).some((l) => { const e = JSON.parse(l); return e.docId === peerDocId && e.kind === "enter"; });
          for (const deadline = Date.now() + 3000; peerDocId && !peerEntered() && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 15));
          appendFileSync(traceFile, JSON.stringify({ docId, host: hostLabel, kind: "exit", atMs: Date.now() }) + "\\n");
          await leases.release(name, ownerId, handle.epoch);
        } finally {
          store.close();
        }
        `,
        "utf8",
      )

      const tsxBin = path.resolve(process.cwd(), "node_modules/.bin/tsx")
      const runChild = (opts: { readonly docId: string; readonly ownerId: string; readonly hostLabel: string; readonly holdMs: number; readonly peerDocId?: string }) =>
        new Promise<void>((resolve, reject) => {
          const child = spawnGuardedAsync(
            tsxBin,
            [runnerScript, prep.catalogPath, prep.defaultWorkspaceId, opts.docId, opts.ownerId, opts.hostLabel, String(opts.holdMs), tracePath, opts.peerDocId ?? ""],
            {
              cwd: process.cwd(),
              env: { ...process.env, HOSTNAME: opts.hostLabel },
              stdio: ["ignore", "pipe", "pipe"],
            },
          )
          let stderr = ""
          child.stderr?.on("data", (c: Buffer) => {
            stderr += c.toString("utf8")
          })
          child.on("error", reject)
          child.on("exit", (code) => {
            if (code === 0) resolve()
            else reject(new Error(`doc runner exited ${String(code)}: ${stderr}`))
          })
        })

      // Part 1: Same document across two processes with different hostnames -> strictly serialized
      const docSame = idGen.next("doc")
      await Promise.all([
        runChild({ docId: docSame, ownerId: "job_1:1", hostLabel: "host-alpha", holdMs: 150 }),
        runChild({ docId: docSame, ownerId: "job_2:1", hostLabel: "host-beta", holdMs: 150 }),
      ])

      const sameEvents = readFileSync(tracePath, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l) as TraceEvent)
        .filter((e) => e.docId === docSame)
      expect(sameEvents).toHaveLength(4)
      // First job must exit before second enters
      expect(sameEvents[0].kind).toBe("enter")
      expect(sameEvents[1].kind).toBe("exit")
      expect(sameEvents[1].host).toBe(sameEvents[0].host)
      expect(sameEvents[2].kind).toBe("enter")
      expect(sameEvents[2].host).not.toBe(sameEvents[0].host)
      expect(sameEvents[3].kind).toBe("exit")

      // Part 2: Two different documents run in parallel
      const docA = idGen.next("doc")
      const docB = idGen.next("doc")
      writeFileSync(tracePath, "", "utf8")
      await Promise.all([
        runChild({ docId: docA, ownerId: "job_3:1", hostLabel: "host-alpha", holdMs: 250, peerDocId: docB }),
        runChild({ docId: docB, ownerId: "job_4:1", hostLabel: "host-beta", holdMs: 250, peerDocId: docA }),
      ])

      const parEvents = readFileSync(tracePath, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l) as TraceEvent)
      const enterA = parEvents.find((e) => e.docId === docA && e.kind === "enter")
      const exitA = parEvents.find((e) => e.docId === docA && e.kind === "exit")
      const enterB = parEvents.find((e) => e.docId === docB && e.kind === "enter")
      const exitB = parEvents.find((e) => e.docId === docB && e.kind === "exit")
      if (!enterA || !exitA || !enterB || !exitB) {
        throw new Error("Missing expected parallel doc lease trace events")
      }
      // Intervals overlap: both entered before either exited
      expect(Math.max(enterA.atMs, enterB.atMs)).toBeLessThan(Math.min(exitA.atMs, exitB.atMs))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
