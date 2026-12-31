import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import sharp from "sharp"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("expected value")
  return v
}

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

const TEST_TOKEN = "a".repeat(64)

async function makePng(width: number, height: number): Promise<Uint8Array> {
  return new Uint8Array(
    await sharp({ create: { width, height, channels: 3, background: { r: 20, g: 80, b: 140 } } })
      .png()
      .toBuffer(),
  )
}

describe("integration/assets", () => {
  it("AC-53: without the token 401; foreign Host or non-exact Origin 403; other workspace 404", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-assets-auth-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, { clock, role: "worker" })
    try {
      const wsId = prepared.defaultWorkspaceId
      const otherWsId = container.idGen.next("ws")
      const pngBytes = await makePng(800, 600)
      const sha = createHash("sha256").update(pngBytes).digest("hex")
      const scopeA = { workspaceId: wsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: "seed" }
      const scopeB = { workspaceId: otherWsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: "seed-b" }

      const astA = container.idGen.next("ast")
      const astB = container.idGen.next("ast")
      const lease = await container.leases.acquire("blobs", "seed:1", 60_000)
      expect(lease).not.toBeNull()
      await container.blobs.put(scopeA, must(lease), pngBytes, { mime: "image/png", maxBytes: 1024 * 1024 })
      await container.catalog.unitOfWork(scopeA, async (tx) => {
        await tx.audit.append(scopeA, { action: "test.seed", detailsJson: "{}" })
      })
      const writer = (container.catalog as unknown as { readonly writer: { write: <T>(fn: (db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } }) => T) => Promise<T> } }).writer
      await writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into workspace (id, slug, name, created_at) values (?, 'other', 'Other', ?)").run(otherWsId, now)
        db.prepare("insert into asset (workspace_id, id, kind, sha256, mime, width, height, dpi, created_at) values (?, ?, 'page', ?, 'image/png', 800, 600, 150, ?)").run(wsId, astA, sha, now)
      })
      await container.blobs.put(scopeB, must(lease), pngBytes, { mime: "image/png", maxBytes: 1024 * 1024 })
      await writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into asset (workspace_id, id, kind, sha256, mime, width, height, dpi, created_at) values (?, ?, 'page', ?, 'image/png', 800, 600, 150, ?)").run(otherWsId, astB, sha, now)
      })
      await container.leases.release("blobs", "seed:1", must(lease).epoch)

      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

      // 1. Without token -> 401
      const unauth = await dispatch(new Request(`http://127.0.0.1:3000/v1/assets/${astA}`, { headers: { host: "127.0.0.1:3000" } }))
      expect(unauth.status).toBe(401)

      // 2. Foreign Host -> 403
      const badHost = await dispatch(new Request(`http://evil.example:3000/v1/assets/${astA}`, { headers: { host: "evil.example:3000", authorization: `Bearer ${TEST_TOKEN}` } }))
      expect(badHost.status).toBe(403)

      // 3. Non-exact Origin -> 403
      const badOrigin = await dispatch(new Request(`http://127.0.0.1:3000/v1/assets/${astA}`, { headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3999", authorization: `Bearer ${TEST_TOKEN}` } }))
      expect(badOrigin.status).toBe(403)

      // 4. Other workspace -> 404
      const otherWs = await dispatch(new Request(`http://127.0.0.1:3000/v1/assets/${astB}`, { headers: { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` } }))
      expect(otherWs.status).toBe(404)

      // 5. Own workspace -> 200
      const ok = await dispatch(new Request(`http://127.0.0.1:3000/v1/assets/${astA}`, { headers: { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` } }))
      expect(ok.status).toBe(200)
      expect(ok.headers.get("etag")).toBe(`"${sha}"`)
      expect(ok.headers.get("cache-control")).toContain("private")
      expect(ok.headers.get("x-content-type-options")).toBe("nosniff")
    } finally {
      await container.close()
    }
  })
})
