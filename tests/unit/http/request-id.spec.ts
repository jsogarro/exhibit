import { describe, expect, it } from "vitest"

import { createV1Dispatcher } from "../../../http/dispatch"
import { ProblemError } from "../../../http/problems"
import { UUID_RE } from "../../../http/request-id"
import { route } from "../../../http/route"
import { V1_ROUTES } from "../../../http/routes"
import { z } from "zod"

const VALID_UUID = "123e4567-e89b-12d3-a456-426614174000"
const TEST_TOKEN = "a".repeat(64)

describe("http/request-id", () => {
  it("AC-46: every registry route response carries X-Request-Id, valid client UUIDs echoed", async () => {
    const errorRoutes = [
      route({
        method: "GET",
        path: "/v1/_test/rate-limited",
        operationId: "testRateLimited",
        permission: "meta:read",
        scope: "read",
        rateClass: "read",
        response: z.object({ ok: z.boolean() }),
        handler: () => {
          throw new ProblemError(429, "rate_limited", "Too many requests")
        },
      }),
      route({
        method: "GET",
        path: "/v1/_test/boom",
        operationId: "testBoom",
        permission: "meta:read",
        scope: "read",
        rateClass: "read",
        response: z.object({ ok: z.boolean() }),
        handler: () => {
          throw new Error("unexpected failure")
        },
      }),
      route({
        method: "POST",
        path: "/v1/_test/echo",
        operationId: "testEcho",
        permission: "job:write",
        scope: "write",
        rateClass: "write",
        audit: "test.echo",
        body: z.object({ name: z.string() }),
        response: z.object({ ok: z.boolean() }),
        handler: () => Promise.resolve({ body: { ok: true } }),
      }),
    ]

    const routes = [...V1_ROUTES, ...errorRoutes]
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
      routes,
      port: "3000",
      getLocalToken: () => TEST_TOKEN,
      getLocalPrincipal: () => Promise.resolve(fakePrincipal),
      getPrincipalView: () => Promise.resolve(fakeView),
      services: {
        firstStart: () => Promise.resolve({ userId: fakePrincipal.userId, workspaceId: fakePrincipal.workspaceId, created: false }),
        retention: {
          sweep: () =>
            Promise.resolve({
              deleted: { jobs: 0, jobEvents: 0, idempotencyKeys: 0, auditEvents: 0, preMigrateBackups: 0 },
            }),
        },
        blobsGc: { run: () => Promise.reject(new Error("unused")) },
        health: () => Promise.resolve({ ok: true, schemaVersion: 1, corpusId: "c1" }),
        local: {
          getPrincipalView: () => Promise.resolve(fakeView),
        },
        jobs: {
          list: () => Promise.resolve({ data: [], page: { nextCursor: null, hasMore: false } }),
          get: () => Promise.resolve(null),
          cancel: () => Promise.reject(new ProblemError(404, "not_found", "Not found")),
          events: () => Promise.resolve([]),
        },
      },
    })

    const authHeaders = {
      host: "127.0.0.1:3000",
      authorization: `Bearer ${TEST_TOKEN}`,
    }

    // Parametrised over every route in the real registry
    for (const def of V1_ROUTES) {
      const samplePath = def.path.replace(/\{[^}]+\}/g, "job_01ARZ3NDEKTSV4RRFFQ69G5FAV")
      const url = `http://127.0.0.1:3000${samplePath}`

      const resGenerated = await dispatch(new Request(url, { method: def.method, headers: authHeaders }))
      const generatedId = resGenerated.headers.get("x-request-id")
      expect(generatedId, `${def.method} ${def.path} must carry X-Request-Id`).toMatch(UUID_RE)

      const resEchoed = await dispatch(
        new Request(url, {
          method: def.method,
          headers: { ...authHeaders, "x-request-id": VALID_UUID },
        }),
      )
      expect(resEchoed.headers.get("x-request-id")).toBe(VALID_UUID)

      const resInvalid = await dispatch(
        new Request(url, {
          method: def.method,
          headers: { ...authHeaders, "x-request-id": "not-a-valid-uuid" },
        }),
      )
      const replacementId = resInvalid.headers.get("x-request-id")
      expect(replacementId).toMatch(UUID_RE)
      expect(replacementId).not.toBe("not-a-valid-uuid")
    }

    // Explicit 400, 401, 404, 429, 500 checks
    const cases: readonly { readonly status: number; readonly req: Request }[] = [
      {
        status: 400,
        req: new Request("http://127.0.0.1:3000/v1/_test/echo", {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json", "x-request-id": VALID_UUID },
          body: JSON.stringify({ name: 123 }),
        }),
      },
      {
        status: 401,
        req: new Request("http://127.0.0.1:3000/v1/me", {
          method: "GET",
          headers: { host: "127.0.0.1:3000", "x-request-id": VALID_UUID },
        }),
      },
      {
        status: 404,
        req: new Request("http://127.0.0.1:3000/v1/does-not-exist", {
          method: "GET",
          headers: { ...authHeaders, "x-request-id": VALID_UUID },
        }),
      },
      {
        status: 429,
        req: new Request("http://127.0.0.1:3000/v1/_test/rate-limited", {
          method: "GET",
          headers: { ...authHeaders, "x-request-id": VALID_UUID },
        }),
      },
      {
        status: 500,
        req: new Request("http://127.0.0.1:3000/v1/_test/boom", {
          method: "GET",
          headers: { ...authHeaders, "x-request-id": VALID_UUID },
        }),
      },
    ]

    for (const tc of cases) {
      const res = await dispatch(tc.req)
      expect(res.status).toBe(tc.status)
      expect(res.headers.get("x-request-id")).toBe(VALID_UUID)
    }
  })
})
