import { z } from "zod"

import { ProblemError, type ProblemFieldError } from "./problems"

function escapePointerSegment(seg: PropertyKey): string {
  return String(seg).replace(/~/g, "~0").replace(/\//g, "~1")
}

function toJsonPointer(segments: readonly PropertyKey[]): string {
  if (segments.length === 0) {
    return "/"
  }
  return `/${segments.map(escapePointerSegment).join("/")}`
}

function makeDeepStrict(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodObject) {
    const strictShape: Record<string, z.ZodType> = {}
    for (const [key, val] of Object.entries(schema.shape)) {
      strictShape[key] = makeDeepStrict(val as z.ZodType)
    }
    return z.strictObject(strictShape)
  }
  if (schema instanceof z.ZodOptional) {
    return makeDeepStrict(schema.unwrap() as z.ZodType).optional()
  }
  if (schema instanceof z.ZodNullable) {
    return makeDeepStrict(schema.unwrap() as z.ZodType).nullable()
  }
  if (schema instanceof z.ZodArray) {
    return z.array(makeDeepStrict(schema.element as z.ZodType))
  }
  return schema
}

export function zodIssuesToFieldErrors(issues: readonly z.core.$ZodIssue[]): ProblemFieldError[] {
  const out: ProblemFieldError[] = []
  for (const issue of issues) {
    if (issue.code === "unrecognized_keys" && "keys" in issue && Array.isArray(issue.keys)) {
      for (const key of issue.keys as readonly string[]) {
        out.push({
          pointer: toJsonPointer([...issue.path, key]),
          message: `Unknown field "${key}"`,
        })
      }
      continue
    }
    out.push({
      pointer: toJsonPointer(issue.path),
      message: issue.message,
    })
  }
  return out
}

export function parseStrictValue<T>(raw: unknown, schema: z.ZodType<T>): T {
  const strictSchema = makeDeepStrict(schema) as z.ZodType<T>
  const parsed = strictSchema.safeParse(raw)
  if (!parsed.success) {
    throw new ProblemError(400, "invalid_parameter", {
      title: "Invalid request body",
      detail: "Request body failed validation",
      errors: zodIssuesToFieldErrors(parsed.error.issues),
    })
  }
  return parsed.data
}

export async function parseStrictJsonBody<T>(
  request: Request,
  schema: z.ZodType<T>,
  rawBytes?: Uint8Array,
): Promise<T> {
  const bytes = rawBytes ?? new Uint8Array(await request.arrayBuffer())
  const text = Buffer.from(bytes).toString("utf8")
  if (text.trim().length === 0) {
    throw new ProblemError(400, "invalid_parameter", {
      title: "Invalid request body",
      detail: "Expected a JSON request body",
      errors: [{ pointer: "/", message: "Empty JSON body" }],
    })
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new ProblemError(400, "invalid_parameter", {
      title: "Invalid request body",
      detail: "Malformed JSON",
      errors: [{ pointer: "/", message: "Malformed JSON" }],
    })
  }
  return parseStrictValue(raw, schema)
}
