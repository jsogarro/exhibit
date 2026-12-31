import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import type { DiskSpace } from "../../../core/domain/disk"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { LeaseHeldError } from "../../../core/application/ports/lease"
import { runBlobsGc } from "../../../core/application/blobs/gc"
import { createSqliteCatalogFiles } from "../../../core/adapters/catalog-sqlite/files"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import {
  DataRootError,
  openDataRoot,
  sweepTmpJobDirs,
  verifyDataRoot,
} from "../../../core/application/dataroot"

const FIXTURES_DIR = path.resolve(process.cwd(), "tests/fixtures/mounts")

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

function fakeDisk(mountTable: string | null): DiskSpace {
  return {
    freeBytes: () => Promise.resolve(10 * 1024 * 1024 * 1024),
    readMountTable: () => Promise.resolve(mountTable),
  }
}

describe("dataroot verify and open", () => {
  it("AC-16: startup refuses a corpus.json/corpus mismatch and a non-WAL catalog, naming the problem and no paths", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-open-refuse-"))
    try {
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(41))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const catalogFiles = createSqliteCatalogFiles()

      // 1. corpus.json / corpus mismatch
      writeFileSync(
        prep.corpusJsonPath,
        JSON.stringify({ corpus_id: "00000000-0000-0000-0000-000000000000", schema_version: 1, created_at: clock.now().toISOString() }),
        "utf8",
      )
      try {
        await verifyDataRoot(tmp, { catalogFiles, disk: fakeDisk(null) })
        expect.fail("expected corpus_mismatch refusal")
      } catch (err) {
        expect(err).toBeInstanceOf(DataRootError)
        const dre = err as DataRootError
        expect(dre.code).toBe("corpus_mismatch")
        expect(dre.message).toContain("corpus")
        expect(dre.message).not.toContain(tmp)
        expect(dre.message).not.toContain("catalog.db")
      }

      // 2. Non-WAL catalog
      const nonWalDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-nonwal-"))
      try {
        const dbPath = path.join(nonWalDir, "catalog.db")
        const db = new BetterSqlite3(dbPath)
        db.pragma("journal_mode = DELETE")
        db.exec("create table dummy (id integer primary key)")
        db.close()

        try {
          await verifyDataRoot(nonWalDir, { catalogFiles, disk: fakeDisk(null) })
          expect.fail("expected non_wal_catalog refusal")
        } catch (err) {
          expect(err).toBeInstanceOf(DataRootError)
          const dre = err as DataRootError
          expect(dre.code).toBe("non_wal_catalog")
          expect(dre.message.toLowerCase()).toContain("wal")
          expect(dre.message).not.toContain(nonWalDir)
          expect(dre.message).not.toContain("catalog.db")
        }
      } finally {
        rmSync(nonWalDir, { recursive: true, force: true })
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-16: a deny-listed filesystem or sync folder is refused from injected mount-table text", async () => {
    const linuxText = readFileSync(path.join(FIXTURES_DIR, "linux-mountinfo.txt"), "utf8")
    const macosText = readFileSync(path.join(FIXTURES_DIR, "macos-mount.txt"), "utf8")
    const emptyCatalogFiles = {
      inspect: () => Promise.resolve({ exists: false, journalMode: null, corpus: null }),
      verify: () => Promise.resolve({ ok: true, integrityErrors: [], foreignKeyErrors: [] }),
      vacuumInto: () => Promise.resolve(),
      openAt: () => Promise.reject(new Error("unused")),
      rebaseline: () => Promise.resolve(),
    }

    // Linux deny-listed mounts
    for (const deniedPath of ["/mnt/nas/exhibit", "/mnt/smb/exhibit", "/mnt/fusebox/data", "/mnt/with space/data"]) {
      await expect(
        verifyDataRoot(deniedPath, { catalogFiles: emptyCatalogFiles, disk: fakeDisk(linuxText), skipRealpath: true }),
      ).rejects.toMatchObject({ code: "denied_filesystem" })
    }

    // Longest-prefix mount wins: /mnt/nas/local-ssd is ext4 under /mnt/nas (nfs4)
    const ssdRes = await verifyDataRoot("/mnt/nas/local-ssd/data", {
      catalogFiles: emptyCatalogFiles,
      disk: fakeDisk(linuxText),
      skipRealpath: true,
    })
    expect(ssdRes.state).toBe("fresh")

    // macOS deny-listed mounts
    for (const deniedPath of ["/Volumes/NAS/data", "/Volumes/NFSData/data", "/Volumes/RemoteFuse/data"]) {
      await expect(
        verifyDataRoot(deniedPath, { catalogFiles: emptyCatalogFiles, disk: fakeDisk(macosText), skipRealpath: true }),
      ).rejects.toMatchObject({ code: "denied_filesystem" })
    }

    // Longest-prefix wins on macOS too
    const macLocalRes = await verifyDataRoot("/Volumes/NAS/LocalDisk/exhibit", {
      catalogFiles: emptyCatalogFiles,
      disk: fakeDisk(macosText),
      skipRealpath: true,
    })
    expect(macLocalRes.state).toBe("fresh")

    // Sync folders refused without leaking paths
    const syncPaths = [
      "/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/exhibit",
      "/Users/alice/Dropbox/exhibit-data",
      "/Users/alice/OneDrive/exhibit-data",
      "/Users/alice/Google Drive/My Drive/exhibit",
    ]
    for (const syncPath of syncPaths) {
      try {
        await verifyDataRoot(syncPath, { catalogFiles: emptyCatalogFiles, disk: fakeDisk(macosText), skipRealpath: true })
        expect.fail(`expected sync_folder refusal for ${syncPath}`)
      } catch (err) {
        expect(err).toBeInstanceOf(DataRootError)
        const dre = err as DataRootError
        expect(dre.code).toBe("sync_folder")
        expect(dre.message).not.toContain("/Users/alice")
      }
    }

    // Unreadable mount table logs a warning and startup continues
    const warnings: string[] = []
    const warnRes = await verifyDataRoot("/var/lib/exhibit", {
      catalogFiles: emptyCatalogFiles,
      disk: fakeDisk(null),
      skipRealpath: true,
      onWarn: (msg) => warnings.push(msg),
    })
    expect(warnRes.state).toBe("fresh")
    expect(warnings.length).toBeGreaterThanOrEqual(1)
  })

  it("AC-16: a root prepared by W03's prepareDataRoot passes the open-time verify", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-open-ok-"))
    try {
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(42))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const catalogFiles = createSqliteCatalogFiles()
      const res = await verifyDataRoot(tmp, {
        catalogFiles,
        disk: fakeDisk("/dev/disk3s1s1 on / (apfs, local, journaled)\n"),
      })
      expect(res.state).toBe("prepared")
      expect(res.corpus).toEqual(prep.corpus)

      // verify-only mode accepts prepared root and refuses fresh root
      const vo = await openDataRoot(tmp, { catalogFiles, disk: fakeDisk(null), mode: "verify-only" })
      expect(vo.initialState).toBe("prepared")

      const freshDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-fresh-vo-"))
      try {
        await expect(
          openDataRoot(freshDir, { catalogFiles, disk: fakeDisk(null), mode: "verify-only" }),
        ).rejects.toMatchObject({ code: "not_prepared" })
        await expect(
          openDataRoot(freshDir, { catalogFiles, disk: fakeDisk(null), mode: "prepare" }),
        ).rejects.toMatchObject({ code: "not_prepared" })

        // corpus.json without catalog.db -> corpus_mismatch
        writeFileSync(path.join(freshDir, "corpus.json"), '{"corpus_id":"x","schema_version":1,"created_at":"t"}', "utf8")
        await expect(verifyDataRoot(freshDir, { catalogFiles, disk: fakeDisk(null) })).rejects.toMatchObject({
          code: "corpus_mismatch",
        })

        // Non-directory entry in tmp/ is ignored by sweepTmpJobDirs
        mkdirSync(path.join(freshDir, "tmp"), { recursive: true })
        writeFileSync(path.join(freshDir, "tmp", "stray.txt"), "ok", "utf8")
        expect(await sweepTmpJobDirs({ rootPath: freshDir, isJobActive: () => false })).toEqual([])
      } finally {
        rmSync(freshDir, { recursive: true, force: true })
      }

      // Malformed corpus.json and interrupted-init (missing corpus.json with corpus row)
      writeFileSync(prep.corpusJsonPath, "not-json", "utf8")
      await expect(verifyDataRoot(tmp, { catalogFiles, disk: fakeDisk(null) })).rejects.toMatchObject({
        code: "corpus_mismatch",
      })
      writeFileSync(prep.corpusJsonPath, '{"corpus_id":""}', "utf8")
      await expect(verifyDataRoot(tmp, { catalogFiles, disk: fakeDisk(null) })).rejects.toMatchObject({
        code: "corpus_mismatch",
      })
      rmSync(prep.corpusJsonPath, { force: true })
      const missingJsonRes = await verifyDataRoot(tmp, { catalogFiles, disk: fakeDisk(null) })
      expect(missingJsonRes.state).toBe("interrupted_init")
      expect(missingJsonRes.corpus).toEqual(prep.corpus)

      // runBlobsGc: retries behind held lease, renews past 1/3 TTL, and throws LeaseHeldError on timeout
      let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
      const gcClock = { now: () => new Date(nowMs) }
      let acquires = 0
      let renewals = 0
      const fakeBlobs = {
        put: () => Promise.reject(new Error("unused")),
        get: () => Promise.reject(new Error("unused")),
        exists: () => Promise.resolve(false),
        deleteUnreferenced: () => {
          nowMs += 25_000
          return Promise.resolve({ deleted: 1, kept: 0 })
        },
      }
      const gcRes = await runBlobsGc({
        blobs: fakeBlobs,
        leases: {
          acquire: (name, ownerId, ttlMs) => {
            acquires += 1
            if (acquires === 1) return Promise.resolve(null)
            return Promise.resolve({ name, ownerId, epoch: 1, expiresAt: new Date(nowMs + ttlMs).toISOString() })
          },
          renew: () => {
            renewals += 1
            return Promise.resolve(true)
          },
          release: () => Promise.resolve(),
        },
        clock: gcClock,
        ownerId: "job_gc_unit:1",
        leaseTtlMs: 60_000,
        maxWaitMs: 5_000,
        dataRoot: tmp,
        isJobActive: () => false,
        sleep: (ms) => {
          nowMs += ms
          return Promise.resolve()
        },
      })
      expect(gcRes.deleted).toBe(1)
      expect(acquires).toBe(2)
      expect(renewals).toBeGreaterThanOrEqual(1)

      await expect(
        runBlobsGc({
          blobs: fakeBlobs,
          leases: {
            acquire: () => Promise.resolve(null),
            renew: () => Promise.resolve(false),
            release: () => Promise.resolve(),
          },
          clock: gcClock,
          ownerId: "job_gc_timeout:1",
          leaseTtlMs: 60_000,
          maxWaitMs: 500,
          dataRoot: tmp,
          isJobActive: () => false,
          sleep: (ms) => {
            nowMs += ms
            return Promise.resolve()
          },
        }),
      ).rejects.toThrow(LeaseHeldError)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
