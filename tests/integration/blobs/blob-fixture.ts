import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import type { LeaseHandle } from "../../../core/application/ports/lease"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createFsBlobStore, type FsBlobStoreHooks } from "../../../core/adapters/blob-fs"
import { createSqliteJobQueue, createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"

export const MIME_BIN = "application/octet-stream"
export const MIME_PDF = "application/pdf"
export const MIME_TXT = "text/plain"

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

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export async function readStreamAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let done = false
  while (!done) {
    const res = await reader.read()
    done = res.done
    if (res.value) { chunks.push(res.value); total += res.value.byteLength }
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) { out.set(c, offset); offset += c.byteLength }
  return out
}

export async function mustAcquire(
  leases: ReturnType<typeof createSqliteLeaseStore>,
  params: { readonly name: string; readonly ownerId: string; readonly ttlMs?: number },
): Promise<LeaseHandle> {
  const h = await leases.acquire(params.name, params.ownerId, params.ttlMs ?? 60_000)
  if (!h) throw new Error(`Expected to acquire lease "${params.name}" for "${params.ownerId}"`)
  return h
}

export interface BlobFixtureOptions {
  readonly seed?: number
  readonly role?: "web" | "worker"
  readonly hooks?: FsBlobStoreHooks
  readonly onLeaseEvent?: (e: {
    readonly action: "acquire" | "renew" | "release"
    readonly name: string
    readonly ownerId: string
    readonly epoch: number
  }) => void
}

export async function createBlobFixture(opts?: BlobFixtureOptions) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-blob-contract-"))
  let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
  const clock = { now: () => new Date(nowMs) }
  const idGen = createIdGen(clock, seededEntropy(opts?.seed ?? 91))
  const prep = await prepareDataRoot(tmp, { clock, idGen })
  const role = opts?.role ?? "worker"
  const store = createSqliteCatalogStore({ dbPath: prep.catalogPath, clock, idGen, role, busyTimeoutMs: 5_000 })
  const leases = createSqliteLeaseStore({ writer: store.writer, clock, onLeaseEvent: opts?.onLeaseEvent })
  const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen, defaultLeaseMs: 60_000 })
  const blobs = createFsBlobStore({ dataRoot: tmp, writer: store.writer, clock, role, hooks: opts?.hooks })
  const scope: WorkspaceScope = {
    workspaceId: prep.defaultWorkspaceId,
    actor: { kind: "system", component: "test" },
    requestId: "req-blob",
  }
  return {
    tmp, prep, store, leases, queue, blobs, scope, clock, idGen,
    nowMs: () => nowMs,
    advanceMs: (ms: number) => { nowMs += ms },
    cleanup: () => { store.close(); rmSync(tmp, { recursive: true, force: true }) },
  }
}

export type BlobFixture = Awaited<ReturnType<typeof createBlobFixture>>
