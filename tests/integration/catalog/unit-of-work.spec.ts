import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { CatalogBusyError, NestedUnitOfWorkError } from "../../../core/adapters/catalog-sqlite/writer"
import { TxnGuardError, txnGuard } from "../../../core/adapters/txn-guard"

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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe("CatalogStore unitOfWork and CatalogWriter", () => {
  it("AC-16: two concurrent unitOfWork calls with an await inside never interleave, and a rollback of one leaves the other's commit", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-uow-"))
    try {
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(31))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const store = createSqliteCatalogStore({
        dbPath: prep.catalogPath,
        clock,
        idGen,
        busyTimeoutMs: 200,
      })

      try {
        const scope: WorkspaceScope = {
          workspaceId: prep.defaultWorkspaceId,
          actor: { kind: "user", userId: prep.localUserId },
          requestId: "req-uow",
        }
        const events: string[] = []

        const pA = store
          .unitOfWork(scope, async (tx) => {
            events.push("A:start")
            await tx.sources.create(scope, { kind: "upload", name: "source-A", configJson: "{}" })
            await delay(40)
            events.push("A:throw")
            throw new Error("boom-A")
          })
          .catch(() => "rolled-back")

        await delay(5)

        const pB = store.unitOfWork(scope, async (tx) => {
          events.push("B:start")
          const src = await tx.sources.create(scope, { kind: "upload", name: "source-B", configJson: "{}" })
          await delay(10)
          events.push("B:end")
          return src
        })

        const [resA, resB] = await Promise.all([pA, pB])
        expect(resA).toBe("rolled-back")
        expect(resB.name).toBe("source-B")
        // Strict serialization: B starts only after A ends
        expect(events).toEqual(["A:start", "A:throw", "B:start", "B:end"])

        // A's rows absent, B's present
        const allSources = await store.read.sources.list(scope)
        expect(allSources.map((s) => s.name)).toEqual(["source-B"])
      } finally {
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-16: a unitOfWork started inside fn throws nested_unit_of_work, and a mutex wait beyond CS_DB_BUSY_TIMEOUT_MS fails busy", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-uow-nest-"))
    try {
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(32))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const store = createSqliteCatalogStore({
        dbPath: prep.catalogPath,
        clock,
        idGen,
        busyTimeoutMs: 80,
      })

      try {
        const scope: WorkspaceScope = {
          workspaceId: prep.defaultWorkspaceId,
          actor: { kind: "user", userId: prep.localUserId },
          requestId: "req-nest",
        }

        await expect(
          store.unitOfWork(scope, async (tx) => {
            await tx.sources.create(scope, { kind: "upload", name: "outer", configJson: "{}" })
            await store.unitOfWork(scope, () => Promise.resolve("inner"))
          }),
        ).rejects.toThrow(NestedUnitOfWorkError)
        expect(await store.read.sources.list(scope)).toEqual([])

        // Mutex wait beyond CS_DB_BUSY_TIMEOUT_MS fails busy; A's commit unaffected
        let releaseA!: () => void
        const holdA = new Promise<void>((r) => {
          releaseA = r
        })
        const pA = store.unitOfWork(scope, async (tx) => {
          await tx.sources.create(scope, { kind: "upload", name: "holder", configJson: "{}" })
          await holdA
        })

        await delay(10)
        await expect(
          store.unitOfWork(scope, () => Promise.resolve("waiter")),
        ).rejects.toThrow(CatalogBusyError)

        releaseA()
        await pA
        expect((await store.read.sources.list(scope)).map((s) => s.name)).toEqual(["holder"])
      } finally {
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 3_000)

  it("AC-16: a CatalogWriter write issued while a unitOfWork is parked waits without blocking the event loop and commits in its own transaction", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-writer-"))
    try {
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(33))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const store = createSqliteCatalogStore({
        dbPath: prep.catalogPath,
        clock,
        idGen,
        busyTimeoutMs: 200,
      })

      try {
        const scope: WorkspaceScope = {
          workspaceId: prep.defaultWorkspaceId,
          actor: { kind: "user", userId: prep.localUserId },
          requestId: "req-writer",
        }

        let ticks = 0
        const timer = setInterval(() => {
          ticks += 1
        }, 20)

        let releaseA!: () => void
        const parkA = new Promise<void>((r) => {
          releaseA = r
        })

        const pA = store
          .unitOfWork(scope, async (tx) => {
            await tx.sources.create(scope, { kind: "upload", name: "will-rollback", configJson: "{}" })
            await parkA
            throw new Error("rollback-A")
          })
          .catch(() => "rolled-back")

        await delay(15)

        // Lease-renew-shaped write through exported CatalogWriter while A is parked
        const pLease = store.writer.write((db) => {
          const now = clock.now().toISOString()
          db.prepare(
            `insert into lease (name, workspace_id, owner_id, epoch, expires_at, heartbeat_at)
             values ('blobs', null, 'job_1:1', 1, ?, ?)`,
          ).run(now, now)
          return true
        })

        await delay(80)
        expect(ticks).toBeGreaterThanOrEqual(2)

        releaseA()
        expect(await pA).toBe("rolled-back")
        expect(await pLease).toBe(true)
        clearInterval(timer)

        // A's rollback did not remove the lease write, and A's source is gone
        expect(await store.read.sources.list(scope)).toEqual([])
        const leaseRow = store.writer.readOnly((db) =>
          db.prepare("select name, owner_id, epoch from lease where name = 'blobs'").get(),
        )
        expect(leaseRow).toEqual({ name: "blobs", owner_id: "job_1:1", epoch: 1 })
      } finally {
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-16: a guarded call from inside fn throws, the same call from an unrelated async context while fn is open does not", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-als-"))
    try {
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(34))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const store = createSqliteCatalogStore({
        dbPath: prep.catalogPath,
        clock,
        idGen,
        busyTimeoutMs: 200,
      })

      try {
        const scope: WorkspaceScope = {
          workspaceId: prep.defaultWorkspaceId,
          actor: { kind: "user", userId: prep.localUserId },
          requestId: "req-als",
        }
        const guarded = txnGuard({ ping: () => Promise.resolve("pong") }, { name: "ExternalPort" })

        let entered!: () => void
        const enteredP = new Promise<void>((r) => {
          entered = r
        })
        let release!: () => void
        const releaseP = new Promise<void>((r) => {
          release = r
        })

        const uowP = store.unitOfWork(scope, async () => {
          entered()
          await expect(guarded.ping()).rejects.toThrow(TxnGuardError)
          await releaseP
        })

        await enteredP
        // Unrelated async context while fn is open succeeds
        await expect(guarded.ping()).resolves.toBe("pong")

        release()
        await uowP
        // After commit, calling outside still succeeds
        await expect(guarded.ping()).resolves.toBe("pong")
      } finally {
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-16: a job enqueued and an idempotency row written on the unit's CatalogTx commit and roll back with the unit", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-tx-jobs-"))
    try {
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(35))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const store = createSqliteCatalogStore({
        dbPath: prep.catalogPath,
        clock,
        idGen,
        busyTimeoutMs: 200,
      })

      try {
        const scope: WorkspaceScope = {
          workspaceId: prep.defaultWorkspaceId,
          actor: { kind: "user", userId: prep.localUserId },
          requestId: "req-tx-jobs",
        }

        // Seed lease epoch = 1
        await store.writer.write((db) => {
          const now = clock.now().toISOString()
          db.prepare(
            `insert into lease (name, workspace_id, owner_id, epoch, expires_at, heartbeat_at)
             values ('blobs', null, 'job_1:1', 1, ?, ?)`,
          ).run(now, now)
        })

        // Rollback removes both enqueued job and idempotency done row
        await expect(
          store.unitOfWork(scope, async (tx) => {
            await tx.lease.checkEpoch("blobs", 1)
            await tx.jobs.enqueue({
              type: "ingest.preflight",
              idempotencyKey: "k-rollback",
              payloadJson: "{}",
            })
            await tx.idempotency.done({
              principalId: prep.localUserId,
              key: "idem-rollback",
              requestHash: new Uint8Array([1, 2, 3]),
              status: 202,
              responseJson: '{"ok":true}',
              expiresAt: "2026-12-25T12:00:00.000Z",
            })
            throw new Error("abort")
          }),
        ).rejects.toThrow("abort")

        expect(await store.read.jobs.list(scope)).toEqual([])
        const idemAfterRb = store.writer.readOnly((db) =>
          db.prepare("select * from idempotency_key where key = 'idem-rollback'").get(),
        )
        expect(idemAfterRb).toBeUndefined()

        // Commit persists both, and standalone CatalogWriter write inside fn throws nested_unit_of_work
        const committed = await store.unitOfWork(scope, async (tx) => {
          await tx.lease.checkEpoch("blobs", 1)
          const enq = await tx.jobs.enqueue({
            type: "ingest.preflight",
            idempotencyKey: "k-commit",
            payloadJson: '{"v":1}',
          })
          // Dedup on same (type, key) inside tx
          const dup = await tx.jobs.enqueue({
            type: "ingest.preflight",
            idempotencyKey: "k-commit",
            payloadJson: '{"v":2}',
          })
          expect(dup.created).toBe(false)
          expect(dup.job.id).toBe(enq.job.id)

          await tx.idempotency.done({
            principalId: prep.localUserId,
            key: "idem-commit",
            requestHash: new Uint8Array([4, 5, 6]),
            status: 201,
            responseJson: '{"created":true}',
            expiresAt: "2026-12-25T12:00:00.000Z",
          })

          // Standalone writer call inside fn throws nested_unit_of_work
          await expect(store.writer.write(() => "nope")).rejects.toThrow(NestedUnitOfWorkError)
          return enq.job
        })

        expect(await store.read.jobs.get(scope, committed.id)).not.toBeNull()
        const idemCommitted = store.writer.readOnly((db) =>
          db.prepare("select state, status from idempotency_key where key = 'idem-commit'").get(),
        )
        expect(idemCommitted).toEqual({ state: "done", status: 201 })
      } finally {
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-16: a write waiting on another process's lock does not block the event loop", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-proclock-"))
    try {
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(36))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const store = createSqliteCatalogStore({
        dbPath: prep.catalogPath,
        clock,
        idGen,
        role: "web",
        busyTimeoutMs: 300,
      })

      const lockerScript = `
        import Database from "better-sqlite3";
        const db = new Database(process.argv[1]);
        db.pragma("journal_mode = WAL");
        db.exec("BEGIN IMMEDIATE");
        process.stdout.write("LOCKED\\n");
        setTimeout(() => {
          if (db.inTransaction) db.exec("ROLLBACK");
          db.close();
          process.exit(0);
        }, 1200);
      `
      const child = spawn(process.execPath, ["--input-type=module", "-e", lockerScript, prep.catalogPath], {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
      })

      try {
        await new Promise<void>((resolve, reject) => {
          child.stdout.on("data", (chunk: Buffer) => {
            if (chunk.toString("utf8").includes("LOCKED")) {
              resolve()
            }
          })
          child.on("error", reject)
          child.on("exit", (code) => {
            reject(new Error(`locker exited early: ${String(code)}`))
          })
        })

        // A synchronous wait shows zero ticks while the write waits and one gap of about busyTimeoutMs; load
        // only stretches individual ticks, so assert on ticks during the wait and on lag relative to the timeout.
        let lastTick = Date.now()
        let maxLag = 0
        let tickCount = 0
        const timer = setInterval(() => {
          const now = Date.now()
          const lag = now - lastTick - 20
          if (lag > maxLag) maxLag = lag
          lastTick = now
          tickCount += 1
        }, 20)

        const scope: WorkspaceScope = {
          workspaceId: prep.defaultWorkspaceId,
          actor: { kind: "user", userId: prep.localUserId },
          requestId: "req-lock",
        }

        await expect(
          store.unitOfWork(scope, async (tx) => {
            await tx.sources.create(scope, { kind: "upload", name: "blocked", configJson: "{}" })
          }),
        ).rejects.toThrow(CatalogBusyError)

        clearInterval(timer)
        expect(tickCount).toBeGreaterThanOrEqual(1)
        expect(maxLag).toBeLessThan(300 * 0.9)
      } finally {
        child.kill("SIGKILL")
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
