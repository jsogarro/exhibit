import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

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

describe("graceful SIGTERM shutdown", () => {
  it("AC-23: SIGTERM stops claiming, finishes or releases running jobs within 25 s and exits 0", { timeout: 60_000 }, async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-shutdown-"))
    try {
      const clock = { now: () => new Date() }
      const idGen = createIdGen(clock, seededEntropy(151))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const scope = {
        workspaceId: prep.defaultWorkspaceId,
        actor: { kind: "system" as const, component: "test" },
        requestId: "req-shutdown",
      }

      // Enqueue:
      // 1. quick job (finishes within grace)
      // 2. slow job (exceeds short test grace -> released back to queued)
      // 3. waiting job (queued -> must NOT be claimed after SIGTERM)
      const seedStore = createSqliteCatalogStore({
        dbPath: prep.catalogPath,
        clock,
        idGen,
        role: "worker",
      })
      let quickJobId = ""
      let slowJobId = ""
      let untouchedJobId = ""
      try {
        const q = createSqliteJobQueue({
          writer: seedStore.writer,
          clock,
          idGen,
          maxRunningPerWorkspace: 10,
        })
        quickJobId = (
          await q.enqueue(scope, {
            type: "test.quick",
            idempotencyKey: "q:1",
            payloadJson: "{}",
            priority: 100,
          })
        ).job.id
        slowJobId = (
          await q.enqueue(scope, {
            type: "test.slow",
            idempotencyKey: "s:1",
            payloadJson: "{}",
            priority: 90,
          })
        ).job.id
        untouchedJobId = (
          await q.enqueue(scope, {
            type: "test.quick",
            idempotencyKey: "q:2",
            payloadJson: "{}",
            priority: 10,
          })
        ).job.id
      } finally {
        seedStore.close()
      }

      const workerScript = path.join(tmp, "worker-shutdown.mts")
      writeFileSync(
        workerScript,
        `
        import { loadConfig } from ${JSON.stringify(path.resolve(process.cwd(), "core/config/load.ts"))};
        import { compose } from ${JSON.stringify(path.resolve(process.cwd(), "core/compose.ts"))};
        import { createHandlerRegistry, createWorkerJobLoop } from ${JSON.stringify(path.resolve(process.cwd(), "worker/index.ts"))};

        const { config } = loadConfig({
          CS_DATA_ROOT: process.argv[2],
          CS_WORKER_CONCURRENCY: "2",
          CS_JOB_MAX_RUNNING_PER_WORKSPACE: "10",
        });
        const container = compose(config, { role: "worker" });
        const registry = createHandlerRegistry();
        let startedCount = 0;
        const notifyStarted = () => {
          startedCount += 1;
          if (startedCount === 2) process.stdout.write("TWO_RUNNING\\n");
        };
        let onSigterm: (() => void) | undefined;
        const sigtermReceived = new Promise<void>((resolve) => {
          onSigterm = resolve;
        });

        registry.register("test.quick", async (ctx) => {
          notifyStarted();
          await Promise.race([
            sigtermReceived,
            new Promise<void>((resolve) => {
              ctx.signal.addEventListener("abort", () => resolve(), { once: true });
            }),
          ]);
          if (ctx.signal.aborted) throw new Error("aborted");
          await new Promise((r) => setTimeout(r, 80));
          if (ctx.signal.aborted) throw new Error("aborted");
          return { finished: true };
        });
        registry.register("test.slow", async (ctx) => {
          notifyStarted();
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 60_000);
            ctx.signal.addEventListener("abort", () => { clearTimeout(t); resolve(undefined); }, { once: true });
          });
          throw new Error("aborted");
        });

        const loop = createWorkerJobLoop({
          workerId: "worker-sigterm",
          queue: container.sqliteJobs!,
          registry,
          concurrency: 2,
          leaseMs: 60_000,
          pollIntervalMs: 15,
          heartbeatIntervalMs: 5_000,
        });

        process.on("SIGTERM", async () => {
          onSigterm?.();
          await loop.stop(2_000);
          await container.close();
          process.exit(0);
        });

        loop.start();
        `,
        "utf8",
      )

      const child = spawnGuardedAsync(process.execPath, ["--import", "tsx", workerScript, tmp], {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
      })

      let stdout = ""
      let stderr = ""
      child.stderr?.on("data", (c: Buffer) => {
        stderr += c.toString("utf8")
      })

      try {
        await new Promise<void>((resolve, reject) => {
          child.stdout?.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8")
            if (stdout.includes("TWO_RUNNING")) {
              resolve()
            }
          })
          child.on("error", reject)
          child.on("exit", (code) => {
            reject(new Error(`worker exited before TWO_RUNNING: code=${String(code)} ${stderr}`))
          })
        })

        const termSentAt = Date.now()
        child.kill("SIGTERM")

        const exitCode = await new Promise<number | null>((resolve, reject) => {
          child.on("error", reject)
          child.on("exit", (code) => { resolve(code) })
        })
        const elapsedMs = Date.now() - termSentAt
        expect(exitCode, `stderr: ${stderr}`).toBe(0)
        expect(elapsedMs).toBeLessThan(25_000)
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL")
          await new Promise<void>((resolve) => {
            child.once("exit", () => { resolve() })
          })
        }
      }

      const db = new BetterSqlite3(prep.catalogPath, { readonly: true })
      try {
        const quickRow = db.prepare("select state from job where id = ?").get(quickJobId) as { state: string }
        const slowRow = db.prepare("select state, lease_owner from job where id = ?").get(slowJobId) as {
          state: string
          lease_owner: string | null
        }
        const untouchedRow = db
          .prepare("select state, attempts from job where id = ?")
          .get(untouchedJobId) as { state: string; attempts: number }

        expect(quickRow.state).toBe("succeeded")
        expect(slowRow.state).toBe("queued")
        expect(slowRow.lease_owner).toBeNull()
        expect(untouchedRow.state).toBe("queued")
        expect(untouchedRow.attempts).toBe(0)
      } finally {
        db.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
