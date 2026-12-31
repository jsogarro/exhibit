import { describe, expect, it } from "vitest"

import {
  PROBLEM_CODES,
  ProblemBodySchema,
  ProblemError,
  problemResponse,
} from "../../../http/problems"

const REQUEST_ID = "123e4567-e89b-12d3-a456-426614174000"

describe("http/problems", () => {
  it("AC-46: every error validates as application/problem+json", async () => {
    for (const code of PROBLEM_CODES) {
      const err = new ProblemError(400, code, {
        title: `Problem ${code}`,
        detail: `Detail for ${code}`,
        errors: [{ pointer: "/field", message: "invalid" }],
      })
      const res = problemResponse(err, REQUEST_ID)
      expect(res.headers.get("content-type")).toContain("application/problem+json")
      expect(res.headers.get("x-request-id")).toBe(REQUEST_ID)
      const body = (await res.json()) as unknown
      const parsed = ProblemBodySchema.safeParse(body)
      expect(parsed.success, `code ${code} must satisfy RFC 9457 schema`).toBe(true)
      if (parsed.success) {
        expect(parsed.data.code).toBe(code)
        expect(parsed.data.requestId).toBe(REQUEST_ID)
      }
    }
  })

  it("AC-46: a thrown error containing a path, SQL or provider text yields 500 internal without them", async () => {
    const leaks = [
      "/Users/alice/private/data/catalog.db",
      "SELECT * FROM app_user WHERE email = 'secret@example.com'",
      "SQLITE_CONSTRAINT_FOREIGNKEY",
      "OpenRouter upstream 502: sk-or-v1-leaked-provider-body",
    ]
    for (const leak of leaks) {
      const err = new Error(`Crash at ${leak}`)
      const res = problemResponse(err, REQUEST_ID)
      expect(res.status).toBe(500)
      expect(res.headers.get("content-type")).toContain("application/problem+json")
      expect(res.headers.get("x-request-id")).toBe(REQUEST_ID)
      const raw = await res.text()
      expect(raw).not.toContain(leak)
      expect(raw).not.toContain("SELECT *")
      expect(raw).not.toContain("catalog.db")
      expect(raw).not.toContain("OpenRouter")
      expect(raw).not.toContain("SQLITE_")
      const parsed = ProblemBodySchema.parse(JSON.parse(raw))
      expect(parsed.code).toBe("internal")
      expect(parsed.status).toBe(500)
      expect(parsed.requestId).toBe(REQUEST_ID)
    }
  })
})
