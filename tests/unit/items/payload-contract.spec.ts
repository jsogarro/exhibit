import { describe, expect, it } from "vitest"

import { computeProvenanceBadge, deriveObservationStatus } from "../../../core/application/items/data"
import { generateOpenApiDocument } from "../../../http/openapi"
import { V1_ROUTES } from "../../../http/routes"

function childNodes(rec: Record<string, unknown>): unknown[] {
  const out: unknown[] = []
  for (const [key, val] of Object.entries(rec)) {
    // Browse and search facets list filter values (including publication series), not chart data.
    if (key === "facets") continue
    if (Array.isArray(val)) {
      for (const item of val as unknown[]) out.push(item)
    } else if (val && typeof val === "object") {
      out.push(val)
    }
  }
  return out
}

function collectObjectSchemas(schema: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (!schema || typeof schema !== "object") return out
  const rec = schema as Record<string, unknown>
  if (rec.properties && typeof rec.properties === "object") out.push(rec)
  for (const child of childNodes(rec)) collectObjectSchemas(child, out)
  return out
}

function schemaContainsKey(schema: unknown, keys: ReadonlySet<string>): boolean {
  if (!schema || typeof schema !== "object") return false
  const rec = schema as Record<string, unknown>
  if (rec.properties && typeof rec.properties === "object") {
    const props = rec.properties as Record<string, unknown>
    if (Object.keys(props).some((k) => keys.has(k))) return true
  }
  return childNodes(rec).some((child) => schemaContainsKey(child, keys))
}

describe("items/payload-contract", () => {
  it("AC-64: every API payload type with series, observations or cells carries itemVersionId, cropUrl, pageUrl, bbox and provenanceBadge", () => {
    const openapi = generateOpenApiDocument(V1_ROUTES)
    const dataKeys = new Set(["series", "observations", "cells"])
    const requiredEnvelope = ["itemVersionId", "cropUrl", "pageUrl", "bbox", "provenanceBadge"]

    let matchedPayloads = 0
    for (const [routePath, methods] of Object.entries(openapi.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        const responses = (op as { responses?: Record<string, { content?: { "application/json"?: { schema?: Record<string, unknown> } } }> }).responses
        const schema = responses?.["200"]?.content?.["application/json"]?.schema
        if (!schema || !schemaContainsKey(schema, dataKeys)) continue
        matchedPayloads += 1
        const props = (schema.properties as Record<string, unknown> | undefined) ?? {}
        for (const reqKey of requiredEnvelope) {
          expect(props[reqKey], `${method.toUpperCase()} ${routePath} response carries ${reqKey}`).toBeDefined()
        }
        expect(collectObjectSchemas(schema).length).toBeGreaterThan(0)
      }
    }

    expect(matchedPayloads).toBeGreaterThan(0)
  })

  it("AC-64: any interpolated observation makes provenanceBadge not all_labelled; a value derived from it is interpolated", () => {
    expect(computeProvenanceBadge(["labelled", "labelled"])).toBe("all_labelled")
    expect(computeProvenanceBadge(["labelled", "interpolated"])).toBe("mixed")
    expect(computeProvenanceBadge(["labelled", "interpolated"])).not.toBe("all_labelled")
    expect(computeProvenanceBadge(["interpolated", "interpolated"])).toBe("all_interpolated")
    expect(computeProvenanceBadge(["interpolated"])).not.toBe("all_labelled")
    expect(computeProvenanceBadge(["unresolved"])).toBe("unresolved")
    expect(computeProvenanceBadge([])).toBe("unresolved")

    expect(deriveObservationStatus(["labelled", "labelled"])).toBe("labelled")
    expect(deriveObservationStatus(["labelled", "interpolated"])).toBe("interpolated")
    expect(deriveObservationStatus(["interpolated", "interpolated"])).toBe("interpolated")
    expect(deriveObservationStatus(["labelled", "unresolved"])).toBe("unresolved")
  })
})
