import { describe, expect, it } from "vitest"
import { z } from "zod"

import { createV1Dispatcher } from "../../../http/dispatch"
import { generateOpenApiDocument, type OpenApiDocument } from "../../../http/openapi"
import { route } from "../../../http/route"
import { checkOpenApiBreaking } from "../../../scripts/check-openapi-breaking"

const TEST_TOKEN = "a".repeat(64)

function buildSampleDoc(overrides?: {
  readonly path?: string
  readonly responseSchema?: z.ZodType
  readonly bodySchema?: z.ZodType
  readonly querySchema?: z.ZodType
}): OpenApiDocument {
  const targetPath = overrides?.path ?? "/v1/items"
  const r = route({
    method: "POST",
    path: "/v1/items",
    operationId: "sampleOp",
    permission: "document:read",
    scope: "read",
    rateClass: "read",
    readOnly: true,
    query: overrides?.querySchema,
    body:
      overrides?.bodySchema ??
      z.object({
        title: z.string().min(1),
        tag: z.string().optional(),
      }),
    response:
      overrides?.responseSchema ??
      z.object({
        id: z.string(),
        title: z.string(),
        status: z.enum(["ready", "pending", "archived"]),
        note: z.string().nullable(),
      }),
    handler: () => Promise.resolve({ body: { id: "1", title: "a", status: "ready" as const, note: null } }),
  })
  const doc = generateOpenApiDocument([r])
  if (targetPath === "/v1/items") return doc
  return { ...doc, paths: { [targetPath]: doc.paths["/v1/items"] } }
}

describe("http/openapi-breaking", () => {
  it("AC-48: removing a response field, narrowing a type or adding a required request field fails unless the path version changed", () => {
    const base = buildSampleDoc()

    // Additive non-breaking change passes
    const additive = buildSampleDoc({
      responseSchema: z.object({
        id: z.string(),
        title: z.string(),
        status: z.enum(["ready", "pending", "archived", "extra"]),
        note: z.string().nullable(),
        extraField: z.string().optional(),
      }),
      bodySchema: z.object({
        title: z.string().min(1),
        tag: z.string().optional(),
        optionalNew: z.string().optional(),
      }),
    })
    expect(checkOpenApiBreaking(base, additive).ok).toBe(true)

    // Removing a response field fails on same version
    const removedField = buildSampleDoc({
      responseSchema: z.object({
        id: z.string(),
        status: z.enum(["ready", "pending", "archived"]),
        note: z.string().nullable(),
      }),
    })
    const removedRes = checkOpenApiBreaking(base, removedField)
    expect(removedRes.ok).toBe(false)
    expect(removedRes.violations.some((v) => v.includes("title"))).toBe(true)

    // Narrowing a type (removing enum value or dropping nullable) fails on same version
    const narrowedEnum = buildSampleDoc({
      responseSchema: z.object({
        id: z.string(),
        title: z.string(),
        status: z.enum(["ready", "pending"]),
        note: z.string().nullable(),
      }),
    })
    expect(checkOpenApiBreaking(base, narrowedEnum).ok).toBe(false)

    const narrowedNullable = buildSampleDoc({
      responseSchema: z.object({
        id: z.string(),
        title: z.string(),
        status: z.enum(["ready", "pending", "archived"]),
        note: z.string(),
      }),
    })
    expect(checkOpenApiBreaking(base, narrowedNullable).ok).toBe(false)

    // Adding a required request field fails on same version
    const addedRequiredReq = buildSampleDoc({
      bodySchema: z.object({
        title: z.string().min(1),
        tag: z.string().optional(),
        mustSupply: z.string(),
      }),
    })
    const addedReqRes = checkOpenApiBreaking(base, addedRequiredReq)
    expect(addedReqRes.ok).toBe(false)
    expect(addedReqRes.violations.some((v) => v.includes("mustSupply"))).toBe(true)

    // Adding a required query parameter fails on same version
    const addedRequiredQuery = buildSampleDoc({
      querySchema: z.object({ requiredFilter: z.string() }),
    })
    expect(checkOpenApiBreaking(base, addedRequiredQuery).ok).toBe(false)

    // Changing the path version (/v1/items -> /v2/items) allows breaking changes on the new path
    const bumpedVersion = buildSampleDoc({
      path: "/v2/items",
      responseSchema: z.object({ id: z.string() }),
      bodySchema: z.object({ mustSupply: z.string() }),
    })
    const mergedBothVersions: OpenApiDocument = {
      ...base,
      paths: { ...base.paths, ...bumpedVersion.paths },
    }
    expect(checkOpenApiBreaking(base, mergedBothVersions).ok).toBe(true)

    // Even replacing /v1/items with /v2/items (path version changed for same resource) passes
    expect(checkOpenApiBreaking(base, bumpedVersion).ok).toBe(true)
  })

  it("AC-48: deprecated routes send Deprecation and Sunset", async () => {
    const sunsetDate = "Wed, 01 Jul 2027 00:00:00 GMT"
    const deprecatedRoute = route({
      method: "GET",
      path: "/v1/legacy-items",
      operationId: "listLegacyItems",
      permission: "document:read",
      scope: "read",
      rateClass: "read",
      readOnly: true,
      deprecated: { sunset: sunsetDate },
      response: z.object({ ok: z.boolean() }),
      handler: () => Promise.resolve({ body: { ok: true } }),
    })

    const doc = generateOpenApiDocument([deprecatedRoute])
    const op = doc.paths["/v1/legacy-items"].get as Record<string, unknown>
    expect(op.deprecated).toBe(true)
    expect(op["x-sunset"]).toBe(sunsetDate)

    const dispatch = createV1Dispatcher({
      routes: [deprecatedRoute],
      port: "3000",
      services: {} as never,
      getLocalToken: () => TEST_TOKEN,
      getLocalPrincipal: () =>
        Promise.resolve({
          kind: "user",
          userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          role: "owner",
          via: "local",
        }),
    })

    const res = await dispatch(
      new Request("http://127.0.0.1:3000/v1/legacy-items", {
        headers: {
          host: "127.0.0.1:3000",
          authorization: `Bearer ${TEST_TOKEN}`,
        },
      }),
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("deprecation")).toBe("true")
    expect(res.headers.get("sunset")).toBe(sunsetDate)
  })
})
