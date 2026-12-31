import { readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import {
  createCanonicalManifestReader,
  createCanonicalPageReader,
  readCanonicalManifest,
  readCanonicalPage,
  UnsupportedCanonicalSchemaError,
} from "../../../core/domain/canonical/read"

const FIXTURES_DIR = path.resolve(process.cwd(), "tests/fixtures/canonical")

function loadFixture(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(FIXTURES_DIR, name), "utf8")) as Record<string, unknown>
}

describe("versioned canonical JSON reader", () => {
  it("AC-63: a reader of schema n reads n and n-1 and rejects n-2 with a typed error", () => {
    const basePage = loadFixture("table-page.json")
    const baseManifest = loadFixture("manifest.json")

    // Default v1 reader reads schema 1
    const v1Page = readCanonicalPage(basePage)
    expect(v1Page.schemaVersion).toBe(1)
    const v1Manifest = readCanonicalManifest(baseManifest)
    expect(v1Manifest.schemaVersion).toBe(1)

    // Reader at schema n = 3 reads n (3) and n-1 (2), rejects n-2 (1) and n+1 (4)
    const pageReaderN3 = createCanonicalPageReader({
      currentVersion: 3,
      migrateFromPrevious: (raw) => {
        const obj = raw as Record<string, unknown>
        return {
          ...obj,
          schema: "cs.extraction.page/3",
          schemaVersion: 3,
        }
      },
    })

    const pageN = { ...basePage, schema: "cs.extraction.page/3", schemaVersion: 3 }
    const pageNMinus1 = { ...basePage, schema: "cs.extraction.page/2", schemaVersion: 2 }
    const pageNMinus2 = { ...basePage, schema: "cs.extraction.page/1", schemaVersion: 1 }
    const pageNPlus1 = { ...basePage, schema: "cs.extraction.page/4", schemaVersion: 4 }

    expect(pageReaderN3.read(pageN).pageNo).toBe(1)
    expect(pageReaderN3.read(pageNMinus1).pageNo).toBe(1)

    let caughtNMinus2: unknown = null
    try {
      pageReaderN3.read(pageNMinus2)
    } catch (err) {
      caughtNMinus2 = err
    }
    expect(caughtNMinus2).toBeInstanceOf(UnsupportedCanonicalSchemaError)
    const typedErr = caughtNMinus2 as UnsupportedCanonicalSchemaError
    expect(typedErr.code).toBe("unsupported_canonical_schema")
    expect(typedErr.foundVersion).toBe(1)
    expect(typedErr.currentVersion).toBe(3)

    expect(() => pageReaderN3.read(pageNPlus1)).toThrow(UnsupportedCanonicalSchemaError)

    // Same contract for manifest reader at schema n = 3
    const manifestReaderN3 = createCanonicalManifestReader({
      currentVersion: 3,
      migrateFromPrevious: (raw) => {
        const obj = raw as Record<string, unknown>
        return {
          ...obj,
          schema: "cs.extraction.doc/3",
          schemaVersion: 3,
        }
      },
    })

    const manifestN = { ...baseManifest, schema: "cs.extraction.doc/3", schemaVersion: 3 }
    const manifestNMinus1 = { ...baseManifest, schema: "cs.extraction.doc/2", schemaVersion: 2 }
    const manifestNMinus2 = { ...baseManifest, schema: "cs.extraction.doc/1", schemaVersion: 1 }

    expect(manifestReaderN3.read(manifestN).versionNo).toBe(1)
    expect(manifestReaderN3.read(manifestNMinus1).versionNo).toBe(1)
    expect(() => manifestReaderN3.read(manifestNMinus2)).toThrow(UnsupportedCanonicalSchemaError)
  })

  it("rejects non-object payloads, missing schemaVersion, and invalid migrated payloads", () => {
    expect(() => readCanonicalPage(null)).toThrow()
    expect(() => readCanonicalPage({})).toThrow()
    expect(() => readCanonicalPage({ schema: "cs.extraction.page/1" })).toThrow()
    expect(() => readCanonicalManifest({ schema: "cs.extraction.doc/1", schemaVersion: 1 })).toThrow()
  })
})
