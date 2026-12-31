import { readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { createV1Dispatcher } from "../../http/dispatch"
import { generateOpenApiDocument } from "../../http/openapi"
import { V1_ROUTES } from "../../http/routes"

const ROOT = process.cwd()
const TEST_TOKEN = "a".repeat(64)

describe("contract/openapi", () => {
  it("AC-48: openapi.json equals the snapshot", () => {
    const generated = generateOpenApiDocument(V1_ROUTES)
    const snapshotRaw = readFileSync(
      path.join(ROOT, "tests/contract/openapi.snapshot.json"),
      "utf8",
    )
    const snapshot = JSON.parse(snapshotRaw) as unknown
    expect(generated).toEqual(snapshot)
  })

  it("AC-48: GET /v1/openapi.json serves the generated document", async () => {
    const fakePrincipal = {
      kind: "user" as const,
      userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const,
      workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const,
      role: "owner" as const,
      via: "local" as const,
    }
    const fakeView = {
      user: { id: fakePrincipal.userId, displayName: "Local Owner" },
      workspace: { id: fakePrincipal.workspaceId, slug: "default", name: "Default" },
      role: "owner" as const,
      via: "local" as const,
      capabilities: { speech: { stt: false, tts: false } },
    }
    const dispatch = createV1Dispatcher({
      routes: V1_ROUTES,
      port: "3000",
      getLocalToken: () => TEST_TOKEN,
      getLocalPrincipal: () => Promise.resolve(fakePrincipal),
      getPrincipalView: () => Promise.resolve(fakeView),
      services: {
        firstStart: () =>
          Promise.resolve({
            userId: fakePrincipal.userId,
            workspaceId: fakePrincipal.workspaceId,
            created: false,
          }),
        retention: {
          sweep: () =>
            Promise.resolve({
              deleted: {
                jobs: 0,
                jobEvents: 0,
                idempotencyKeys: 0,
                auditEvents: 0,
                preMigrateBackups: 0,
              },
            }),
        },
        blobsGc: { run: () => Promise.reject(new Error("unused")) },
        health: () => Promise.resolve({ ok: true, schemaVersion: 1, corpusId: "c1" }),
        local: { getPrincipalView: () => Promise.resolve(fakeView) },
        jobs: {
          list: () => Promise.resolve({ data: [], page: { nextCursor: null, hasMore: false } }),
          get: () => Promise.resolve(null),
          cancel: () => Promise.reject(new Error("unused")),
          events: () => Promise.resolve([]),
        },
      },
    })

    const res = await dispatch(
      new Request("http://127.0.0.1:3000/v1/openapi.json", {
        method: "GET",
        headers: {
          host: "127.0.0.1:3000",
          authorization: `Bearer ${TEST_TOKEN}`,
        },
      }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as unknown
    expect(body).toEqual(generateOpenApiDocument(V1_ROUTES))
  })
})
