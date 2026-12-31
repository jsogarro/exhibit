import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import type { DiskSpace } from "../../../core/domain/disk"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { createSqliteCatalogFiles } from "../../../core/adapters/catalog-sqlite/files"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { openDataRoot } from "../../../core/application/dataroot"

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

function hashDirectoryFiles(dir: string): Record<string, string> {
  const result: Record<string, string> = {}
  if (!existsSync(dir)) {
    return result
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    // -wal and -shm are excluded because mode=ro open of a WAL catalog may create them (V5A-19)
    if (entry.name.endsWith("-wal") || entry.name.endsWith("-shm")) {
      continue
    }
    const full = path.join(dir, entry.name)
    if (entry.isFile()) {
      result[entry.name] = createHash("sha256").update(readFileSync(full)).digest("hex")
    }
  }
  return result
}

function readHeaderJournalBytes(dbPath: string): readonly [number, number] {
  const buf = readFileSync(dbPath)
  return [buf[18], buf[19]]
}

function fakeDisk(mountTable: string | null): DiskSpace {
  return {
    freeBytes: () => Promise.resolve(10 * 1024 * 1024 * 1024),
    readMountTable: () => Promise.resolve(mountTable),
  }
}

describe("verify-first data root open", () => {
  it("AC-16: a refused data root keeps its bytes and journal mode", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-verify-first-"))
    try {
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(51))
      const catalogFiles = createSqliteCatalogFiles()
      const okMount = "/dev/disk3s1s1 on / (apfs, local, journaled)\n"

      // Case 1: Root under a fake sync folder (non-WAL db inside Dropbox/)
      const syncRoot = path.join(tmp, "Dropbox", "exhibit")
      mkdirSync(syncRoot, { recursive: true })
      const syncDbPath = path.join(syncRoot, "catalog.db")
      const syncDb = new BetterSqlite3(syncDbPath)
      syncDb.pragma("journal_mode = DELETE")
      syncDb.exec("create table sentinel (v text)")
      syncDb.close()
      const syncBefore = hashDirectoryFiles(syncRoot)
      const syncHeaderBefore = readHeaderJournalBytes(syncDbPath)

      await expect(
        openDataRoot(syncRoot, {
          catalogFiles,
          disk: fakeDisk(okMount),
          prepare: (root) => prepareDataRoot(root, { clock, idGen }),
        }),
      ).rejects.toMatchObject({ code: "sync_folder" })
      expect(hashDirectoryFiles(syncRoot)).toEqual(syncBefore)
      expect(readHeaderJournalBytes(syncDbPath)).toEqual(syncHeaderBefore)

      // Case 2: Root on deny-listed fstype (injected mount-table text)
      const nfsRoot = path.join(tmp, "nfs-root")
      mkdirSync(nfsRoot, { recursive: true })
      const nfsDbPath = path.join(nfsRoot, "catalog.db")
      const nfsDb = new BetterSqlite3(nfsDbPath)
      nfsDb.pragma("journal_mode = DELETE")
      nfsDb.exec("create table sentinel (v text)")
      nfsDb.close()
      const nfsBefore = hashDirectoryFiles(nfsRoot)
      const nfsHeaderBefore = readHeaderJournalBytes(nfsDbPath)
      const nfsReal = path.resolve(nfsRoot)
      const deniedMount = `/dev/disk3s1s1 on / (apfs, local, journaled)\n10.0.0.9:/export on ${nfsReal} (nfs, nodev)\n`
      // Resolve symlinked /var -> /private/var on macOS too
      const realNfs = await import("node:fs").then((fs) => fs.realpathSync(nfsRoot))
      const deniedMountReal = `${deniedMount}10.0.0.9:/export on ${realNfs} (nfs, nodev)\n`

      await expect(
        openDataRoot(nfsRoot, {
          catalogFiles,
          disk: fakeDisk(deniedMountReal),
          prepare: (root) => prepareDataRoot(root, { clock, idGen }),
        }),
      ).rejects.toMatchObject({ code: "denied_filesystem" })
      expect(hashDirectoryFiles(nfsRoot)).toEqual(nfsBefore)
      expect(readHeaderJournalBytes(nfsDbPath)).toEqual(nfsHeaderBefore)

      // Case 3: corpus.json names another corpus
      const mismatchRoot = path.join(tmp, "mismatch-root")
      const mismatchPrep = await prepareDataRoot(mismatchRoot, { clock, idGen })
      writeFileSync(
        mismatchPrep.corpusJsonPath,
        JSON.stringify({ corpus_id: "other-corpus-id", schema_version: 1, created_at: clock.now().toISOString() }),
        "utf8",
      )
      const mismatchBefore = hashDirectoryFiles(mismatchRoot)
      const mismatchHeaderBefore = readHeaderJournalBytes(mismatchPrep.catalogPath)

      await expect(
        openDataRoot(mismatchRoot, {
          catalogFiles,
          disk: fakeDisk(okMount),
          prepare: (root) => prepareDataRoot(root, { clock, idGen }),
        }),
      ).rejects.toMatchObject({ code: "corpus_mismatch" })
      expect(hashDirectoryFiles(mismatchRoot)).toEqual(mismatchBefore)
      expect(readHeaderJournalBytes(mismatchPrep.catalogPath)).toEqual(mismatchHeaderBefore)

      // Case 4: Live second process holds WAL catalog open with an uncheckpointed corpus row -> passes verify (mode=ro, never immutable=1)
      const liveRoot = path.join(tmp, "live-wal-root")
      mkdirSync(liveRoot, { recursive: true })
      const liveCatalog = path.join(liveRoot, "catalog.db")
      const liveCorpusId = "11111111-2222-3333-4444-555555555555"
      const liveCreatedAt = clock.now().toISOString()
      writeFileSync(
        path.join(liveRoot, "corpus.json"),
        JSON.stringify({ corpus_id: liveCorpusId, schema_version: 1, created_at: liveCreatedAt }),
        "utf8",
      )
      const holderScript = `
        import BetterSqlite3 from "better-sqlite3";
        const db = new BetterSqlite3(process.argv[1]);
        db.pragma("journal_mode = WAL");
        db.pragma("wal_autocheckpoint = 0");
        db.exec("create table corpus (singleton integer primary key, corpus_id text not null, schema_version integer not null, created_at text not null)");
        db.prepare("insert into corpus (singleton, corpus_id, schema_version, created_at) values (1, ?, 1, ?)").run(process.argv[2], process.argv[3]);
        process.stdout.write("READY\\n");
        setTimeout(() => { db.close(); process.exit(0); }, 5000);
      `
      const holder = spawn(process.execPath, ["--input-type=module", "-e", holderScript, liveCatalog, liveCorpusId, liveCreatedAt], {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
      })
      try {
        await new Promise<void>((resolve, reject) => {
          holder.stdout.on("data", (chunk: Buffer) => {
            if (chunk.toString("utf8").includes("READY")) resolve()
          })
          holder.on("error", reject)
          holder.on("exit", (code) => { reject(new Error(`holder exited early: ${String(code)}`)) })
        })
        const inspected = await catalogFiles.inspect(liveCatalog)
        expect(inspected.exists).toBe(true)
        expect(inspected.journalMode).toBe("wal")
        expect(inspected.corpus?.corpusId).toBe(liveCorpusId)
      } finally {
        holder.kill("SIGKILL")
      }

      // Case 5: Empty root is "fresh" and prepared
      const freshRoot = path.join(tmp, "fresh-root")
      const freshOpened = await openDataRoot(freshRoot, {
        catalogFiles,
        disk: fakeDisk(okMount),
        prepare: (root) => prepareDataRoot(root, { clock, idGen }),
      })
      expect(freshOpened.initialState).toBe("fresh")
      expect(freshOpened.corpus.corpusId).toBeTruthy()

      // Case 6: Catalog exists in WAL mode with no corpus row -> "interrupted_init" and prepareDataRoot resumes it
      const interruptedRoot = path.join(tmp, "interrupted-root")
      mkdirSync(interruptedRoot, { recursive: true })
      const intDb = new BetterSqlite3(path.join(interruptedRoot, "catalog.db"))
      intDb.pragma("journal_mode = WAL")
      intDb.exec("create table if not exists schema_migrations (version text primary key, name text not null, checksum text not null, applied_at text not null, app_version text not null)")
      intDb.close()
      const resumed = await openDataRoot(interruptedRoot, {
        catalogFiles,
        disk: fakeDisk(okMount),
        prepare: (root) => prepareDataRoot(root, { clock, idGen }),
      })
      expect(resumed.initialState).toBe("interrupted_init")
      expect(resumed.corpus.corpusId).toBeTruthy()
      expect(existsSync(path.join(interruptedRoot, "corpus.json"))).toBe(true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
