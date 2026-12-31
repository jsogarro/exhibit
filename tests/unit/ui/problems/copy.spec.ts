import { readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { PROBLEM_COPY, resolveProblemCopy, type ApiProblemCode } from "../../../../ui/problems/copy"

describe("ProblemMessage E-table copy", () => {
  it("ProblemMessage: every §8 E-table code maps to its copy and action; unknown codes map to internal", () => {
    const openapi = JSON.parse(
      readFileSync(path.join(process.cwd(), "tests/contract/openapi.snapshot.json"), "utf8"),
    ) as {
      readonly components: {
        readonly schemas: {
          readonly Problem: {
            readonly properties: { readonly code: { readonly enum: readonly string[] } }
          }
        }
      }
    }
    const generatedCodes = openapi.components.schemas.Problem.properties.code.enum

    // Every generated OpenAPI problem code must exist in PROBLEM_COPY
    for (const code of generatedCodes) {
      const entry = PROBLEM_COPY[code as ApiProblemCode]
      expect(entry, `Missing E-table entry for ${code}`).toBeDefined()
      expect(typeof entry.message).toBe("string")
    }

    // Spot-check key §8 E-table rows
    expect(resolveProblemCopy("budget_exhausted").message).toBe(
      "A spending limit stopped this. Limits are in Settings → Usage.",
    )
    expect(resolveProblemCopy("budget_exhausted").actionLabel).toBe("Open settings")

    expect(resolveProblemCopy("offline").message).toContain("Exhibit isn't responding.")
    expect(resolveProblemCopy("offline").actionLabel).toBe("Try again")

    expect(resolveProblemCopy("not_pdf", { fileName: "notes.txt" }).message).toBe("notes.txt isn't a PDF.")
    expect(resolveProblemCopy("pdf_encrypted", { fileName: "locked.pdf" }).message).toBe(
      "locked.pdf is password-protected. Save an unlocked copy and add that.",
    )
    expect(resolveProblemCopy("duplicate").message).toBe("Already in your library.")
    expect(resolveProblemCopy("policy").message).toBe(
      "No model allowed by your privacy setting can do this.",
    )
    expect(resolveProblemCopy("inaccessible").message).toBe(
      "A source is in the trash. Restore it to continue.",
    )
    expect(resolveProblemCopy("approval_ceiling_exceeded").message).toBe(
      "This is above your approval limit.",
    )
    expect(resolveProblemCopy("precondition_failed").message).toBe(
      "This changed in another window. Reload to see the latest version.",
    )

    // Unknown codes fall back to internal
    const unknown = resolveProblemCopy("never_seen_before_code")
    expect(unknown).toEqual(resolveProblemCopy("internal"))
    expect(unknown.message).toBe("Something went wrong.")
    expect(unknown.actionLabel).toBe("Try again")
  })
})
