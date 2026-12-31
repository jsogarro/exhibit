import { readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

import { generateOpenApiDocument, type OpenApiDocument } from "../http/openapi"
import { V1_ROUTES } from "../http/routes"
import { checkOpenApiBreaking } from "./check-openapi-breaking"

export const OPENAPI_SNAPSHOT_PATH = "tests/contract/openapi.snapshot.json"

export function checkOpenApiSnapshot(rootDir: string): { readonly ok: boolean; readonly message: string } {
  const generatedDoc = generateOpenApiDocument(V1_ROUTES)
  const generated = `${JSON.stringify(generatedDoc, null, 2)}\n`
  const snapPath = path.join(rootDir, OPENAPI_SNAPSHOT_PATH)
  const existing = readFileSync(snapPath, "utf8")
  const existingDoc = JSON.parse(existing) as OpenApiDocument
  const breaking = checkOpenApiBreaking(existingDoc, generatedDoc)
  if (!breaking.ok) {
    return {
      ok: false,
      message: `Breaking OpenAPI changes detected:\n${breaking.violations.map((v) => `  - ${v}`).join("\n")}`,
    }
  }
  if (generated !== existing) {
    return {
      ok: false,
      message: `OpenAPI snapshot mismatch at ${OPENAPI_SNAPSHOT_PATH}. Regenerate with: npx tsx scripts/check-openapi.ts --write`,
    }
  }
  return { ok: true, message: "OpenAPI snapshot OK" }
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  const rootDir = process.cwd()
  if (process.argv.includes("--write")) {
    const generated = `${JSON.stringify(generateOpenApiDocument(V1_ROUTES), null, 2)}\n`
    writeFileSync(path.join(rootDir, OPENAPI_SNAPSHOT_PATH), generated, "utf8")
    console.log(`Wrote ${OPENAPI_SNAPSHOT_PATH}`)
    process.exit(0)
  }
  const res = checkOpenApiSnapshot(rootDir)
  if (!res.ok) {
    console.error(res.message)
    process.exit(1)
  }
  console.log(res.message)
}
