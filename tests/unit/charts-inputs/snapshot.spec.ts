import { readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { chartInputJsonSchemas } from "../../../core/domain/charts/inputs"

const SNAPSHOT_PATH = path.resolve(
  import.meta.dirname,
  "schemas.snapshot.json",
)

describe("chart helper input JSON Schema freeze", () => {
  it("AC-97@M1: the JSON Schema of every shape input equals its committed snapshot", () => {
    const committed = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as unknown
    const actual = chartInputJsonSchemas()
    expect(actual).toEqual(committed)
  })
})
