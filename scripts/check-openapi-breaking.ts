import { readFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

import type { OpenApiDocument } from "../http/openapi"

export interface OpenApiBreakingResult {
  readonly ok: boolean
  readonly violations: readonly string[]
}

type JsonObj = Readonly<Record<string, unknown>>
interface CompareCtx { readonly loc: string; readonly base: unknown; readonly cand: unknown }

function isObj(v: unknown): v is JsonObj {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function parseVersionedPath(p: string): { readonly version: number; readonly suffix: string } | null {
  const m = /^\/v(\d+)(\/.*)$/.exec(p)
  return m ? { version: Number(m[1]), suffix: m[2] } : null
}

function hasNewerVersionPath(candidatePaths: Readonly<Record<string, unknown>>, oldPath: string): boolean {
  const parsed = parseVersionedPath(oldPath)
  if (!parsed) return false
  return Object.keys(candidatePaths).some((candPath) => {
    const c = parseVersionedPath(candPath)
    return c?.suffix === parsed.suffix && c.version > parsed.version
  })
}

function addBranchTypes(branches: unknown, out: Set<string>): void {
  if (!Array.isArray(branches)) return
  for (const branch of branches) {
    if (!isObj(branch)) continue
    for (const bt of extractTypes(branch)) out.add(bt)
  }
}

function extractTypes(schema: JsonObj): ReadonlySet<string> {
  const out = new Set<string>()
  if (typeof schema.type === "string") {
    out.add(schema.type)
  } else if (Array.isArray(schema.type)) {
    for (const item of schema.type) {
      if (typeof item === "string") out.add(item)
    }
  }
  addBranchTypes(schema.anyOf, out)
  addBranchTypes(schema.oneOf, out)
  return out
}

function compareNumericBounds(loc: string, base: JsonObj, cand: JsonObj): string[] {
  const checks: readonly [string, "min" | "max"][] = [
    ["maxLength", "max"],
    ["minLength", "min"],
    ["maximum", "max"],
    ["minimum", "min"],
  ]
  const out: string[] = []
  for (const [key, dir] of checks) {
    const bv = base[key]
    const cv = cand[key]
    if (typeof bv !== "number" || typeof cv !== "number") continue
    if (dir === "max" ? cv < bv : cv > bv) {
      out.push(`${loc}: ${key} tightened (${String(bv)} -> ${String(cv)})`)
    }
  }
  return out
}

function compareEnums(loc: string, base: JsonObj, cand: JsonObj): string[] {
  const baseEnum = Array.isArray(base.enum) ? base.enum.map((v) => JSON.stringify(v)) : null
  const candEnum = Array.isArray(cand.enum) ? cand.enum.map((v) => JSON.stringify(v)) : null
  if (!candEnum) return []
  if (!baseEnum) return [`${loc}: narrowed free type to enum`]
  const candSet = new Set(candEnum)
  return baseEnum.filter((v) => !candSet.has(v)).map((v) => `${loc}: enum value ${v} removed`)
}

function compareTypeSets(loc: string, base: JsonObj, cand: JsonObj): string[] {
  const baseTypes = extractTypes(base)
  const candTypes = extractTypes(cand)
  if (baseTypes.size === 0 || candTypes.size === 0) return []
  return Array.from(baseTypes)
    .filter((bt) => !candTypes.has(bt) && !(bt === "integer" && candTypes.has("number")))
    .map((bt) => `${loc}: type narrowed (removed '${bt}')`)
}

function compareTypeNarrowing(loc: string, base: JsonObj, cand: JsonObj): string[] {
  return [
    ...compareNumericBounds(loc, base, cand),
    ...compareTypeSets(loc, base, cand),
    ...compareEnums(loc, base, cand),
  ]
}

function compareChildProperties(
  ctx: { readonly loc: string; readonly baseProps: JsonObj; readonly candProps: JsonObj; readonly label: string },
  recurse: (child: CompareCtx, out: string[]) => void,
  violations: string[],
): void {
  for (const key of Object.keys(ctx.baseProps)) {
    if (key in ctx.candProps) {
      recurse({ loc: `${ctx.loc}.${key}`, base: ctx.baseProps[key], cand: ctx.candProps[key] }, violations)
    } else {
      violations.push(`${ctx.loc}.${key}: ${ctx.label} field removed`)
    }
  }
}

function compareResponseSchema(ctx: CompareCtx, violations: string[]): void {
  if (!isObj(ctx.base) || !isObj(ctx.cand)) return
  violations.push(...compareTypeNarrowing(ctx.loc, ctx.base, ctx.cand))
  const baseProps = isObj(ctx.base.properties) ? ctx.base.properties : null
  const candProps = isObj(ctx.cand.properties) ? ctx.cand.properties : null
  if (baseProps && candProps) {
    compareChildProperties({ loc: ctx.loc, baseProps, candProps, label: "response" }, compareResponseSchema, violations)
  } else if (baseProps) {
    violations.push(`${ctx.loc}: object properties removed`)
  }
  if (isObj(ctx.base.items) && isObj(ctx.cand.items)) {
    compareResponseSchema({ loc: `${ctx.loc}[]`, base: ctx.base.items, cand: ctx.cand.items }, violations)
  }
}

function compareRequestSchema(ctx: CompareCtx, violations: string[]): void {
  if (!isObj(ctx.base) || !isObj(ctx.cand)) return
  violations.push(...compareTypeNarrowing(ctx.loc, ctx.base, ctx.cand))
  const baseReq = new Set(Array.isArray(ctx.base.required) ? (ctx.base.required as string[]) : [])
  const candReq = Array.isArray(ctx.cand.required) ? (ctx.cand.required as string[]) : []
  for (const field of candReq) {
    if (!baseReq.has(field)) violations.push(`${ctx.loc}.${field}: added required request field`)
  }
  if (isObj(ctx.base.properties) && isObj(ctx.cand.properties)) {
    compareChildProperties(
      { loc: ctx.loc, baseProps: ctx.base.properties, candProps: ctx.cand.properties, label: "request" },
      compareRequestSchema,
      violations,
    )
  }
  if (isObj(ctx.base.items) && isObj(ctx.cand.items)) {
    compareRequestSchema({ loc: `${ctx.loc}[]`, base: ctx.base.items, cand: ctx.cand.items }, violations)
  }
}

function compareSingleParameter(
  ctx: { readonly opLoc: string; readonly key: string; readonly bp: JsonObj | undefined; readonly cp: JsonObj },
  violations: string[],
): void {
  if (!ctx.bp) {
    if (ctx.cp.required === true) violations.push(`${ctx.opLoc} param ${ctx.key}: added required request parameter`)
    return
  }
  if (ctx.bp.required !== true && ctx.cp.required === true) {
    violations.push(`${ctx.opLoc} param ${ctx.key}: optional parameter became required`)
  }
  compareRequestSchema({ loc: `${ctx.opLoc} param ${ctx.key}`, base: ctx.bp.schema, cand: ctx.cp.schema }, violations)
}

function compareParameters(ctx: { readonly opLoc: string; readonly baseOp: JsonObj; readonly candOp: JsonObj }, violations: string[]): void {
  const baseParams = Array.isArray(ctx.baseOp.parameters) ? ctx.baseOp.parameters.filter(isObj) : []
  const candParams = Array.isArray(ctx.candOp.parameters) ? ctx.candOp.parameters.filter(isObj) : []
  const baseByKey = new Map(baseParams.map((p) => [`${String(p.in)}:${String(p.name)}`, p]))
  const candByKey = new Map(candParams.map((p) => [`${String(p.in)}:${String(p.name)}`, p]))
  for (const [key, cp] of candByKey) {
    compareSingleParameter({ opLoc: ctx.opLoc, key, bp: baseByKey.get(key), cp }, violations)
  }
  for (const k of baseByKey.keys()) {
    if (!candByKey.has(k)) violations.push(`${ctx.opLoc} param ${k}: parameter removed`)
  }
}

function extractJsonSchema(holder: unknown): unknown {
  if (!isObj(holder) || !isObj(holder.content)) return undefined
  const json = holder.content["application/json"]
  return isObj(json) ? json.schema : undefined
}

function compareResponses(opLoc: string, baseOp: JsonObj, candOp: JsonObj): string[] {
  const baseResps = isObj(baseOp.responses) ? baseOp.responses : null
  const candResps = isObj(candOp.responses) ? candOp.responses : null
  if (!baseResps || !candResps) return []
  const out: string[] = []
  for (const [status, baseResp] of Object.entries(baseResps)) {
    if (status === "default") continue
    const candResp = candResps[status]
    if (!candResp) {
      out.push(`${opLoc} response ${status}: removed`)
      continue
    }
    compareResponseSchema({ loc: `${opLoc} response ${status}`, base: extractJsonSchema(baseResp), cand: extractJsonSchema(candResp) }, out)
  }
  return out
}

function compareOperation(ctx: { readonly opLoc: string; readonly baseOp: JsonObj; readonly candOp: JsonObj }, violations: string[]): void {
  compareParameters(ctx, violations)
  const baseReq = extractJsonSchema(ctx.baseOp.requestBody)
  const candReq = extractJsonSchema(ctx.candOp.requestBody)
  if (!baseReq && candReq && isObj(ctx.candOp.requestBody) && ctx.candOp.requestBody.required === true) {
    violations.push(`${ctx.opLoc}: added required requestBody`)
  } else if (baseReq && candReq) {
    compareRequestSchema({ loc: `${ctx.opLoc} requestBody`, base: baseReq, cand: candReq }, violations)
  }
  violations.push(...compareResponses(ctx.opLoc, ctx.baseOp, ctx.candOp))
}

function comparePathMethods(
  ctx: { readonly routePath: string; readonly baseMethods: JsonObj; readonly candMethods: JsonObj; readonly candPaths: JsonObj },
  violations: string[],
): void {
  for (const [method, baseOpRaw] of Object.entries(ctx.baseMethods)) {
    const opLoc = `${method.toUpperCase()} ${ctx.routePath}`
    const candOpRaw = ctx.candMethods[method]
    if (!candOpRaw) {
      if (!hasNewerVersionPath(ctx.candPaths, ctx.routePath)) {
        violations.push(`${opLoc}: operation removed without path version bump`)
      }
      continue
    }
    if (isObj(baseOpRaw) && isObj(candOpRaw)) {
      compareOperation({ opLoc, baseOp: baseOpRaw, candOp: candOpRaw }, violations)
    }
  }
}

export function checkOpenApiBreaking(baseline: OpenApiDocument, candidate: OpenApiDocument): OpenApiBreakingResult {
  const violations: string[] = []
  const candPaths: JsonObj = candidate.paths
  for (const [routePath, baseMethods] of Object.entries(baseline.paths)) {
    const candMethods = candPaths[routePath]
    if (!isObj(candMethods)) {
      if (!hasNewerVersionPath(candPaths, routePath)) {
        violations.push(`${routePath}: path removed without path version bump`)
      }
      continue
    }
    comparePathMethods({ routePath, baseMethods, candMethods, candPaths }, violations)
  }
  return { ok: violations.length === 0, violations }
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  const [baseFile, candFile] = process.argv.slice(2)
  if (!baseFile || !candFile) {
    console.error("Usage: tsx scripts/check-openapi-breaking.ts <baseline.json> <candidate.json>")
    process.exit(2)
  }
  const baseDoc = JSON.parse(readFileSync(baseFile, "utf8")) as OpenApiDocument
  const candDoc = JSON.parse(readFileSync(candFile, "utf8")) as OpenApiDocument
  const res = checkOpenApiBreaking(baseDoc, candDoc)
  if (!res.ok) {
    for (const v of res.violations) console.error(`BREAKING: ${v}`)
    process.exit(1)
  }
  console.log("OpenAPI breaking-change check OK")
}
