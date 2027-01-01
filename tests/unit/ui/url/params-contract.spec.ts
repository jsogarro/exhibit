import { readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { PARAM_PARTITION } from "../../../../ui/url/params"

interface OpenApiParameter {
  readonly in: string
  readonly name: string
  readonly schema?: { readonly enum?: readonly string[] }
}
interface Snapshot {
  readonly paths: Record<string, Record<string, { readonly parameters?: readonly OpenApiParameter[] }>>
}

const snapshot = JSON.parse(
  readFileSync(path.join(process.cwd(), "tests/contract/openapi.snapshot.json"), "utf8"),
) as Snapshot

const searchParams = snapshot.paths["/v1/search"].get.parameters ?? []
const searchQuery = new Map(searchParams.filter((p) => p.in === "query").map((p) => [p.name, p]))

describe("params contract", () => {
  it("params: params.ts partitions its keys into search query parameters, POST-only body keys and local UI keys, and each mapped key is a parameter of the search route in the OpenAPI snapshot with the same enum values", () => {
    expect(PARAM_PARTITION.search).toEqual({
      q: "q",
      kind: "kind",
      publisher: "publisher",
      series: "series",
      doc: "documentId",
      from: "editionFrom",
      to: "editionTo",
      includeUndated: "includeUndated",
      collection: "collectionId",
      group: "groupBy",
      mode: "mode",
    })
    for (const target of Object.values(PARAM_PARTITION.search)) {
      expect(searchQuery.has(target), `GET /v1/search has no query parameter "${target}"`).toBe(true)
    }
    // Enum values the UI accepts are the enum values the API accepts.
    expect(PARAM_PARTITION.enums.kind).toEqual(searchQuery.get("kind")?.schema?.enum)
    expect(searchQuery.get("mode")?.schema?.enum).toEqual(expect.arrayContaining([...PARAM_PARTITION.enums.mode]))
    expect(searchQuery.get("groupBy")?.schema?.enum).toEqual([PARAM_PARTITION.enums.groupBy])
  })

  it("params: similarTo is POST body only; view, item, v, tab, ed, ask and version are local and never sent", () => {
    expect(PARAM_PARTITION.postOnly).toEqual(["similarTo"])
    expect(PARAM_PARTITION.local).toEqual(["view", "item", "v", "tab", "ed", "ask", "version"])
    const mapped = new Set([...Object.keys(PARAM_PARTITION.search), ...PARAM_PARTITION.postOnly, ...PARAM_PARTITION.local])
    expect(mapped.size).toBe(
      Object.keys(PARAM_PARTITION.search).length + PARAM_PARTITION.postOnly.length + PARAM_PARTITION.local.length,
    )
    for (const local of PARAM_PARTITION.local) {
      expect(searchQuery.has(local), `local key "${local}" must not be a search parameter`).toBe(false)
    }
  })
})
