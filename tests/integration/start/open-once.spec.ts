import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { spawnGuardedAsync } from "../../helpers/spawn"

describe("concurrent start open-once convergence", () => {
  it("AC-16: two start processes on an empty root create one corpus row, one corpus.json, one user and one workspace", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-open-once-"))
    try {
      const startDriver = path.join(tmp, "start-driver.mts")
      writeFileSync(
        startDriver,
        `
        import { runStartSupervisor } from ${JSON.stringify(path.resolve(process.cwd(), "cli/start.ts"))};

        const dataRoot = process.argv[2];
        const sup = await runStartSupervisor({
          dataRoot,
          role: "web",
          host: "127.0.0.1",
          port: 0,
          spawnWeb: () => ({
            command: process.execPath,
            args: ["-e", "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);"],
          }),
          waitForWebReady: () => Promise.resolve(),
        });
        await sup.shutdown("SIGTERM");
        `,
        "utf8",
      )

      const tsxBin = path.resolve(process.cwd(), "node_modules/.bin/tsx")
      const runOne = () =>
        new Promise<void>((resolve, reject) => {
          const child = spawnGuardedAsync(tsxBin, [startDriver, tmp], {
            cwd: process.cwd(),
            stdio: ["ignore", "pipe", "pipe"],
          })
          let stderr = ""
          child.stderr?.on("data", (c: Buffer) => {
            stderr += c.toString("utf8")
          })
          child.on("error", reject)
          child.on("exit", (code) => {
            if (code === 0) resolve()
            else reject(new Error(`start-driver exited ${String(code)}: ${stderr}`))
          })
        })

      const settled = await Promise.allSettled([runOne(), runOne()])
      const failures = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected")
      if (failures.length > 0) {
        throw failures[0].reason
      }

      const db = new BetterSqlite3(path.join(tmp, "catalog.db"), { readonly: true })
      try {
        const corpora = db.prepare("select corpus_id, schema_version, created_at from corpus").all() as {
          corpus_id: string
          schema_version: number
          created_at: string
        }[]
        const users = db.prepare("select id from app_user").all()
        const workspaces = db.prepare("select id from workspace").all()

        expect(corpora).toHaveLength(1)
        expect(users).toHaveLength(1)
        expect(workspaces).toHaveLength(1)

        const corpusJson = JSON.parse(readFileSync(path.join(tmp, "corpus.json"), "utf8")) as {
          corpus_id: string
          schema_version: number
          created_at: string
        }
        expect(corpusJson.corpus_id).toBe(corpora[0].corpus_id)
        expect(corpusJson.schema_version).toBe(corpora[0].schema_version)
      } finally {
        db.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })
})
