import { describe, expect, it } from "vitest"
import { z } from "zod"

import { ProblemError } from "../../../http/problems"
import { parseStrictJsonBody } from "../../../http/strict-body"

describe("http/strict-body", () => {
  it("AC-46: an unknown body field is 400 naming the pointer", async () => {
    const schema = z.object({
      name: z.string(),
      nested: z.object({ count: z.number() }).optional(),
    })

    const reqTop = new Request("http://127.0.0.1:3000/v1/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "ok", extra: 1 }),
    })

    let caughtTop: unknown
    try {
      await parseStrictJsonBody(reqTop, schema)
    } catch (err) {
      caughtTop = err
    }
    expect(caughtTop).toBeInstanceOf(ProblemError)
    const topProblem = caughtTop as ProblemError
    expect(topProblem.status).toBe(400)
    expect(topProblem.code).toBe("invalid_parameter")
    expect(topProblem.errors?.some((e) => e.pointer === "/extra")).toBe(true)

    const reqNested = new Request("http://127.0.0.1:3000/v1/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "ok", nested: { count: 1, sneaky: true } }),
    })

    let caughtNested: unknown
    try {
      await parseStrictJsonBody(reqNested, schema)
    } catch (err) {
      caughtNested = err
    }
    expect(caughtNested).toBeInstanceOf(ProblemError)
    const nestedProblem = caughtNested as ProblemError
    expect(nestedProblem.status).toBe(400)
    expect(nestedProblem.errors?.some((e) => e.pointer === "/nested/sneaky")).toBe(true)

    const reqValid = new Request("http://127.0.0.1:3000/v1/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "ok", nested: { count: 2 } }),
    })
    await expect(parseStrictJsonBody(reqValid, schema)).resolves.toEqual({
      name: "ok",
      nested: { count: 2 },
    })
  })
})
