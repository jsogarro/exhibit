import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { assertIdsOnlyDetails } from "../../../core/application/audit"
import { scanAuditPruneMarkWriters } from "../../../core/application/audit/check-writers"
import { createMemoryIdempotencyStore, TAKEOVER_AGE_MS } from "../../../core/application/local/idempotency"
import { decodeJobCursor, encodeJobCursor } from "../../../core/application/local/jobs"
import {
  createLocalPrincipalService,
  principalActorId,
  toWorkspaceScope,
  type Principal,
} from "../../../core/application/local/principal"
import { createSseHub } from "../../../core/application/local/sse-hub"
import {
  createTokenUrlWebStartHook,
  ensureLocalToken,
  formatLocalTokenUrl,
} from "../../../core/application/local/token"
import type { CatalogStore } from "../../../core/application/ports/catalog"

describe("core/application/local and audit helpers", () => {
  it("assertIdsOnlyDetails accepts ids/counts/arrays and rejects text payloads or disallowed keys", () => {
    expect(() => {
      assertIdsOnlyDetails({
        jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        ids: ["doc_01ARZ3NDEKTSV4RRFFQ69G5FAV", "short-code", 42, true, null],
        count: 3,
        reason: "user_cancel",
      })
    }).not.toThrow()

    expect(() => { assertIdsOnlyDetails({ secretBody: "nope" }) }).toThrow(/not an allowed/)
    expect(() => { assertIdsOnlyDetails({ jobId: { nested: 1 } }) }).toThrow(/non-id value/)
    expect(() => { assertIdsOnlyDetails({ ids: [{ bad: true }] }) }).toThrow(/non-id value/)
    expect(() => { assertIdsOnlyDetails({ reason: "line1\nline2" }) }).toThrow(/non-id value/)
  })

  it("scanAuditPruneMarkWriters handles missing core directory and non-source files", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-scan-empty-"))
    try {
      expect(scanAuditPruneMarkWriters(dir)).toEqual([])
      mkdirSync(path.join(dir, "core"), { recursive: true })
      writeFileSync(path.join(dir, "core/README.md"), "update audit_prune_mark\n", "utf8")
      expect(scanAuditPruneMarkWriters(dir)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("principalActorId and toWorkspaceScope map every principal kind and speech capabilities", async () => {
    const user: Principal = {
      kind: "user",
      userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      role: "owner",
      via: "local",
    }
    const apiKey: Principal = {
      kind: "apiKey",
      keyId: "key_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      userId: user.userId,
      workspaceId: user.workspaceId,
      role: "editor",
      scopes: new Set(["read"]),
    }
    const share: Principal = {
      kind: "share",
      linkId: "shr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      workspaceId: user.workspaceId,
    }
    const system: Principal = {
      kind: "system",
      job: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      actAs: user,
    }

    expect(principalActorId(user)).toBe(user.userId)
    expect(principalActorId(apiKey)).toBe(apiKey.keyId)
    expect(principalActorId(share)).toBe(share.linkId)
    expect(principalActorId(system)).toBe(user.userId)

    expect(toWorkspaceScope(user, "r1").actor).toEqual({ kind: "user", userId: user.userId })
    expect(toWorkspaceScope(apiKey, "r2").actor).toEqual({
      kind: "api_key",
      keyId: apiKey.keyId,
      userId: user.userId,
    })
    expect(toWorkspaceScope(share, "r3").actor).toEqual({ kind: "system", component: share.linkId })
    expect(toWorkspaceScope(system, "r4").actor).toEqual({ kind: "system", component: system.job })

    const fakeCatalog = {
      ensureLocalBootstrap: () =>
        Promise.resolve({ userId: user.userId, workspaceId: user.workspaceId, created: false }),
    } as unknown as CatalogStore
    const svc = createLocalPrincipalService({
      catalog: fakeCatalog,
      clock: { now: () => new Date("2026-12-24T00:00:00.000Z") },
      idGen: { next: (p) => `${p}_01ARZ3NDEKTSV4RRFFQ69G5FAV` },
      speechCapabilities: () => ({ stt: true, tts: false }),
    })
    const view = await svc.getPrincipalView()
    expect(view.capabilities.speech).toEqual({ stt: true, tts: false })
  })

  it("token helpers regenerate empty files and format the web-start hook URL", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-tok-empty-"))
    try {
      mkdirSync(path.join(dir, "secrets"), { recursive: true })
      writeFileSync(path.join(dir, "secrets/local-token"), "   \n", "utf8")
      const token = ensureLocalToken(dir)
      expect(token).toMatch(/^[0-9a-f]{64}$/)

      expect(formatLocalTokenUrl("http://127.0.0.1:3000/", token)).toBe(
        `http://127.0.0.1:3000/auth/local?token=${token}`,
      )

      const lines: string[] = []
      const hook = createTokenUrlWebStartHook(
        () => token,
        (line) => lines.push(line),
      )
      hook({ url: "http://127.0.0.1:3000" })
      expect(lines).toEqual([`Open exhibit: http://127.0.0.1:3000/auth/local?token=${token}`])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("sseHub tracks active streams and broadcasts shutdown", () => {
    const hub = createSseHub()
    let shut = 0
    const unreg1 = hub.register({
      sendShutdown: () => {
        shut += 1
      },
    })
    hub.register({
      sendShutdown: () => {
        shut += 1
      },
    })
    expect(hub.activeCount()).toBe(2)
    unreg1()
    expect(hub.activeCount()).toBe(1)
    hub.shutdownAll()
    expect(hub.activeCount()).toBe(0)
    expect(shut).toBe(1)
  })

  it("job cursor encodes and rejects malformed values", () => {
    const encoded = encodeJobCursor("2026-12-24T00:00:00.000Z", "job_01ARZ3NDEKTSV4RRFFQ69G5FAV")
    expect(decodeJobCursor(encoded)).toEqual({
      createdAt: "2026-12-24T00:00:00.000Z",
      id: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    })
    expect(decodeJobCursor("not!valid")).toBeNull()
    expect(decodeJobCursor("not-valid-base64-json")).toBeNull()
    expect(decodeJobCursor(Buffer.from(JSON.stringify({ c: "", i: "" })).toString("base64url"))).toBeNull()
  })

  it("createMemoryIdempotencyStore handles claim, in_progress, takeover, replay, expiry, mismatch, and release", async () => {
    const store = createMemoryIdempotencyStore()
    const ws = "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const
    const h1 = new Uint8Array([1, 2, 3])
    const h2 = new Uint8Array([4, 5, 6])
    const t0 = "2026-12-24T00:00:00.000Z"
    const exp = "2026-12-25T00:00:00.000Z"

    expect(await store.get(ws, "usr_1", "k1")).toBeNull()
    const c1 = await store.claim({ workspaceId: ws, principalId: "usr_1", key: "k1", requestHash: h1, nowIso: t0, expiresAt: exp })
    expect(c1.kind).toBe("claimed")
    expect(await store.claim({ workspaceId: ws, principalId: "usr_1", key: "k1", requestHash: h2, nowIso: t0, expiresAt: exp })).toEqual({ kind: "hash_mismatch" })
    expect(await store.claim({ workspaceId: ws, principalId: "usr_1", key: "k1", requestHash: h1, nowIso: t0, expiresAt: exp })).toEqual({ kind: "in_progress" })

    const tStale = new Date(Date.parse(t0) + TAKEOVER_AGE_MS + 1_000).toISOString()
    const c2 = await store.claim({ workspaceId: ws, principalId: "usr_1", key: "k1", requestHash: h1, nowIso: tStale, expiresAt: exp })
    expect(c2.kind).toBe("claimed")

    // Wrong claimedAt does not update or release
    expect(await store.updateDone({ workspaceId: ws, principalId: "usr_1", key: "k1", claimedAt: t0, status: 200, responseJson: "{}", expiresAt: exp })).toBe(false)
    await store.release({ workspaceId: ws, principalId: "usr_1", key: "k1", claimedAt: t0 })
    expect(await store.get(ws, "usr_1", "k1")).not.toBeNull()

    // Matching claimedAt marks done and replays until expiry
    expect(await store.updateDone({ workspaceId: ws, principalId: "usr_1", key: "k1", claimedAt: tStale, status: 201, responseJson: '{"ok":true}', expiresAt: exp })).toBe(true)
    expect(await store.claim({ workspaceId: ws, principalId: "usr_1", key: "k1", requestHash: h1, nowIso: tStale, expiresAt: exp })).toEqual({
      kind: "replay",
      status: 201,
      responseJson: '{"ok":true}',
    })

    // Expired done row is reclaimed
    const tAfterExp = "2026-12-26T00:00:00.000Z"
    const c3 = await store.claim({ workspaceId: ws, principalId: "usr_1", key: "k1", requestHash: h2, nowIso: tAfterExp, expiresAt: "2026-12-27T00:00:00.000Z" })
    expect(c3.kind).toBe("claimed")
    await store.release({ workspaceId: ws, principalId: "usr_1", key: "k1", claimedAt: tAfterExp })
    expect(await store.get(ws, "usr_1", "k1")).toBeNull()
  })
})
