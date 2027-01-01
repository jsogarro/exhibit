import { z } from "zod"

import { ProblemBodySchema } from "./problems"
import type { AnyRouteDef } from "./route"

export interface OpenApiDocument {
  readonly openapi: "3.1.0"
  readonly info: {
    readonly title: string
    readonly version: string
  }
  readonly paths: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  readonly components: {
    readonly schemas: Readonly<Record<string, unknown>>
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize)
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {}
    const record = value as Record<string, unknown>
    for (const key of Object.keys(record).toSorted()) {
      const v = record[key]
      if (v !== undefined) {
        out[key] = canonicalize(v)
      }
    }
    return out
  }
  return value
}

function schemaToJson(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema, { unrepresentable: "any" }) as Record<string, unknown>
  const rest: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (k !== "$schema") {
      rest[k] = v
    }
  }
  return canonicalize(rest) as Record<string, unknown>
}

function buildParameters(def: AnyRouteDef): unknown[] {
  const params: unknown[] = []
  if (def.params) {
    const schema = schemaToJson(def.params)
    const props = (schema.properties as Record<string, unknown> | undefined) ?? {}
    for (const name of Object.keys(props).toSorted()) {
      params.push({ name, in: "path", required: true, schema: props[name] })
    }
  }
  if (def.query) {
    const schema = schemaToJson(def.query)
    const props = (schema.properties as Record<string, unknown> | undefined) ?? {}
    const reqSet = new Set((schema.required as readonly string[] | undefined) ?? [])
    for (const name of Object.keys(props).toSorted()) {
      params.push({ name, in: "query", required: reqSet.has(name), schema: props[name] })
    }
  }
  return params
}

function buildOperation(def: AnyRouteDef): Record<string, unknown> {
  const parameters = buildParameters(def)
  const successStatus = String(def.successStatus ?? 200)
  const operation: Record<string, unknown> = {
    operationId: def.operationId,
    "x-permission": def.permission,
    "x-scope": def.scope,
    "x-rate-class": def.rateClass,
    responses: {
      [successStatus]: {
        description: "Success",
        content: { "application/json": { schema: schemaToJson(def.response) } },
      },
      default: {
        description: "Problem response",
        content: { "application/problem+json": { schema: { $ref: "#/components/schemas/Problem" } } },
      },
    },
  }
  if (def.audit) operation["x-audit"] = def.audit
  if (def.readOnly) operation["x-read-only"] = true
  if (def.idempotency) operation["x-idempotency"] = def.idempotency
  if (def.deprecated) {
    operation.deprecated = true
    operation["x-sunset"] = def.deprecated.sunset
  }
  if (parameters.length > 0) operation.parameters = parameters
  if (def.body) {
    operation.requestBody = {
      required: true,
      content: { "application/json": { schema: schemaToJson(def.body) } },
    }
  }
  return canonicalize(operation) as Record<string, unknown>
}

export function generateOpenApiDocument(routes: readonly AnyRouteDef[]): OpenApiDocument {
  const sortedRoutes = [...routes].toSorted((a, b) =>
    a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path),
  )

  const paths: Record<string, Record<string, unknown>> = {}
  for (const def of sortedRoutes) {
    paths[def.path] ??= {}
    paths[def.path][def.method.toLowerCase()] = buildOperation(def)
  }

  return canonicalize({
    openapi: "3.1.0",
    info: { title: "exhibit API", version: "1.0.0" },
    paths,
    components: { schemas: { Problem: schemaToJson(ProblemBodySchema) } },
  }) as OpenApiDocument
}
