import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createSqliteJobQueue } from "../../../core/adapters/queue-sqlite"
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

describe("exactly-once job claiming across connections and processes", () => {
  it("AC-18: 1,000 jobs with 4 claimers and 30 jobs with 3 worker processes each complete exactly once", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-exact-once-"))
    try {
      const clock = { now: () => new Date() }
      const idGen = createIdGen(clock, seededEntropy(81))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const scope: WorkspaceScope = {
        workspaceId: prep.defaultWorkspaceId,
        actor: { kind: "system", component: "test" },
        requestId: "req-exact",
      }

      // Part 1: 1,000 jobs with 4 claimers on separate SQLite connections (4 concurrent OS worker processes)
      const seed1 = createSqliteCatalogStore({
        dbPath: prep.catalogPath,
        clock,
        idGen,
        role: "worker",
        busyTimeoutMs: 15_000,
      })
      const batch1Ids: string[] = []
      try {
        await seed1.writer.write((db) => {
          const nowIso = clock.now().toISOString()
          const ins = db.prepare(
            `insert into job (workspace_id, id, type, state, priority, run_after, max_attempts, idempotency_key, payload_json, created_at, updated_at)
             values (?, ?, 'ingest.preflight', 'queued', 50, ?, 5, ?, ?, ?, ?)`,
          )
          for (let i = 0; i < 1000; i += 1) {
            const jid = idGen.next("job")
            batch1Ids.push(jid)
            ins.run(scope.workspaceId, jid, nowIso, `batch1:${String(i)}`, `{"i":${String(i)}}`, nowIso, nowIso)
          }
        })
      } finally {
        seed1.close()
      }

      const claimerLog = path.join(tmp, "claimers.log")
      writeFileSync(claimerLog, "", "utf8")
      const claimerScript = path.join(tmp, "claimer-proc.mts")
      writeFileSync(
        claimerScript,
        `
        import { appendFileSync } from "node:fs";
        import { createSqliteCatalogStore } from ${JSON.stringify(path.resolve(process.cwd(), "core/adapters/catalog-sqlite/store.ts"))};
        import { createSqliteJobQueue } from ${JSON.stringify(path.resolve(process.cwd(), "core/adapters/queue-sqlite/index.ts"))};
        import { createNodeIdGen } from ${JSON.stringify(path.resolve(process.cwd(), "core/adapters/idgen/index.ts"))};
        import { systemClock } from ${JSON.stringify(path.resolve(process.cwd(), "core/adapters/clock/index.ts"))};

        const [dbPath, workerId, logPath] = process.argv.slice(2);
        const idGen = createNodeIdGen(systemClock);
        const store = createSqliteCatalogStore({ dbPath, clock: systemClock, idGen, role: "worker", busyTimeoutMs: 15_000 });
        const queue = createSqliteJobQueue({ writer: store.writer, clock: systemClock, idGen, maxRunningPerWorkspace: 100 });
        const doneIds: string[] = [];
        try {
          while (true) {
            const job = await queue.claim(workerId, ["ingest.preflight"], 60_000);
            if (!job) break;
            const ok = await queue.complete(job.id, workerId, job.attempts, { workerId });
            if (!ok) throw new Error("complete failed for " + job.id);
            doneIds.push(job.id);
          }
          if (doneIds.length > 0) appendFileSync(logPath, doneIds.join("\\n") + "\\n", "utf8");
        } finally {
          store.close();
        }
        `,
        "utf8",
      )

      const tsxBin = path.resolve(process.cwd(), "node_modules/.bin/tsx")
      const claimerProcs = [0, 1, 2, 3].map((idx) =>
        spawnGuardedAsync(tsxBin, [claimerScript, prep.catalogPath, `claimer-${String(idx)}`, claimerLog], {
          cwd: process.cwd(),
          stdio: ["ignore", "pipe", "pipe"],
        }),
      )
      await Promise.all(
        claimerProcs.map(
          (child) =>
            new Promise<void>((resolve, reject) => {
              let stderr = ""
              child.stderr?.on("data", (c: Buffer) => {
                stderr += c.toString("utf8")
              })
              child.on("error", reject)
              child.on("exit", (code) => {
                if (code === 0) resolve()
                else reject(new Error(`claimer exited ${String(code)}: ${stderr}`))
              })
            }),
        ),
      )

      const completedIds = readFileSync(claimerLog, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      expect(completedIds).toHaveLength(1000)
      expect(new Set(completedIds)).toEqual(new Set(batch1Ids))

      // Part 2: 30 jobs with 3 separate worker processes on a real file
      const seedStore = createSqliteCatalogStore({
        dbPath: prep.catalogPath,
        clock,
        idGen,
        role: "worker",
        busyTimeoutMs: 15_000,
      })
      const logFile = path.join(tmp, "completed.log")
      writeFileSync(logFile, "", "utf8")
      const procJobIds: string[] = []
      try {
        const seedQ = createSqliteJobQueue({
          writer: seedStore.writer,
          clock,
          idGen,
          maxRunningPerWorkspace: 100,
        })
        for (let i = 0; i < 30; i += 1) {
          const { job } = await seedQ.enqueue(scope, {
            type: "index.keyword",
            idempotencyKey: `proc:${String(i)}`,
            payloadJson: `{"i":${String(i)}}`,
          })
          procJobIds.push(job.id)
        }
      } finally {
        seedStore.close()
      }

      const workerScript = path.join(tmp, "worker-proc.mts")
      writeFileSync(
        workerScript,
        `
        import { appendFileSync } from "node:fs";
        import { createSqliteCatalogStore } from ${JSON.stringify(path.resolve(process.cwd(), "core/adapters/catalog-sqlite/store.ts"))};
        import { createSqliteJobQueue } from ${JSON.stringify(path.resolve(process.cwd(), "core/adapters/queue-sqlite/index.ts"))};
        import { createNodeIdGen } from ${JSON.stringify(path.resolve(process.cwd(), "core/adapters/idgen/index.ts"))};
        import { systemClock } from ${JSON.stringify(path.resolve(process.cwd(), "core/adapters/clock/index.ts"))};

        const dbPath = process.argv[2];
        const workerId = process.argv[3];
        const logPath = process.argv[4];
        const idGen = createNodeIdGen(systemClock);
        const store = createSqliteCatalogStore({ dbPath, clock: systemClock, idGen, role: "worker", busyTimeoutMs: 15_000 });
        const queue = createSqliteJobQueue({ writer: store.writer, clock: systemClock, idGen, maxRunningPerWorkspace: 100 });
        try {
          let empty = 0;
          while (empty < 3) {
            const job = await queue.claim(workerId, ["index.keyword"], 60_000);
            if (!job) {
              empty += 1;
              await new Promise((r) => setTimeout(r, 15));
              continue;
            }
            empty = 0;
            await new Promise((r) => setTimeout(r, 5));
            const ok = await queue.complete(job.id, workerId, job.attempts, { workerId });
            if (ok) appendFileSync(logPath, job.id + "\\n", "utf8");
          }
        } finally {
          store.close();
        }
        `,
        "utf8",
      )

      const procs = [0, 1, 2].map((idx) =>
        spawnGuardedAsync(tsxBin, [workerScript, prep.catalogPath, `proc-worker-${String(idx)}`, logFile], {
          cwd: process.cwd(),
          stdio: ["ignore", "pipe", "pipe"],
        }),
      )

      await Promise.all(
        procs.map(
          (child) =>
            new Promise<void>((resolve, reject) => {
              let stderr = ""
              child.stderr?.on("data", (c: Buffer) => {
                stderr += c.toString("utf8")
              })
              child.on("error", reject)
              child.on("exit", (code) => {
                if (code === 0) resolve()
                else reject(new Error(`worker process exited ${String(code)}: ${stderr}`))
              })
            }),
        ),
      )

      const logged = readFileSync(logFile, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      expect(logged).toHaveLength(30)
      expect(new Set(logged)).toEqual(new Set(procJobIds))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
