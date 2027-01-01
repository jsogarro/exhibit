import type { z } from "zod"

import type { Services } from "../core/compose"
import type { Permission, Principal, RateClass } from "../core/application/local/principal"
import type { SseHub } from "../core/application/local/sse-hub"
import type { CatalogTx, WorkspaceScope } from "../core/application/ports/catalog"

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE"

export type TxRunner = <T>(
  fn: (tx: CatalogTx, scope: WorkspaceScope) => Promise<T>,
) => Promise<T>

export interface RouteContext<P, Q, B> {
  readonly principal: Principal
  readonly params: P
  readonly query: Q
  readonly body: B
  readonly requestId: string
  readonly services: Services
  readonly request: Request
  readonly sseHub: SseHub
  readonly tx: TxRunner
}

export type RouteOutput<O> =
  | {
      readonly status?: number
      readonly body: O
      readonly headers?: Readonly<Record<string, string>>
    }
  | {
      readonly rawResponse: Response
    }

type InferOrEmpty<S> = S extends z.ZodType ? z.infer<S> : Record<string, never>
type InferOrUndefined<S> = S extends z.ZodType ? z.infer<S> : undefined

interface RouteBase<
  P extends z.ZodType | undefined,
  Q extends z.ZodType | undefined,
  B extends z.ZodType | undefined,
  O extends z.ZodType,
> {
  readonly path: `/v1/${string}`
  readonly operationId: string
  readonly permission: Permission
  readonly scope: "read" | "write" | "ask" | "admin"
  readonly rateClass: RateClass
  readonly params?: P
  readonly query?: Q
  readonly body?: B
  readonly response: O
  readonly successStatus?: number
  readonly idempotency?: "required" | "optional" | "none"
  readonly singleUnit?: boolean
  readonly streamBody?: boolean
  readonly deprecated?: { readonly sunset: string }
  readonly mcp?: { readonly name: string; readonly readOnly: boolean }
  readonly dryRunHandler?: (
    ctx: RouteContext<InferOrEmpty<P>, InferOrEmpty<Q>, InferOrUndefined<B>>,
  ) => Promise<RouteOutput<z.infer<O>>>
  readonly handler: (
    ctx: RouteContext<InferOrEmpty<P>, InferOrEmpty<Q>, InferOrUndefined<B>>,
  ) => Promise<RouteOutput<z.infer<O>>>
}

export type GetRouteDef<
  P extends z.ZodType | undefined,
  Q extends z.ZodType | undefined,
  O extends z.ZodType,
> = RouteBase<P, Q, undefined, O> & {
  readonly method: "GET"
  readonly readOnly?: true
  readonly audit?: undefined
}

export type ReadOnlyPostRouteDef<
  P extends z.ZodType | undefined,
  Q extends z.ZodType | undefined,
  B extends z.ZodType | undefined,
  O extends z.ZodType,
> = RouteBase<P, Q, B, O> & {
  readonly method: "POST"
  readonly readOnly: true
  readonly audit?: undefined
}

export type MutatingRouteDef<
  P extends z.ZodType | undefined,
  Q extends z.ZodType | undefined,
  B extends z.ZodType | undefined,
  O extends z.ZodType,
> = RouteBase<P, Q, B, O> & {
  readonly method: "POST" | "PUT" | "PATCH" | "DELETE"
  readonly readOnly?: false
  readonly audit: string
}

export type RouteDef<
  P extends z.ZodType | undefined = z.ZodType | undefined,
  Q extends z.ZodType | undefined = z.ZodType | undefined,
  B extends z.ZodType | undefined = z.ZodType | undefined,
  O extends z.ZodType = z.ZodType,
> = GetRouteDef<P, Q, O> | ReadOnlyPostRouteDef<P, Q, B, O> | MutatingRouteDef<P, Q, B, O>

export type GenericRouteContext = RouteContext<Record<string, unknown>, Record<string, unknown>, unknown>

export interface AnyRouteDef {
  readonly method: HttpMethod
  readonly path: `/v1/${string}`
  readonly operationId: string
  readonly permission: Permission
  readonly scope: "read" | "write" | "ask" | "admin"
  readonly rateClass: RateClass
  readonly readOnly?: boolean
  readonly audit?: string
  readonly idempotency?: "required" | "optional" | "none"
  readonly singleUnit?: boolean
  readonly streamBody?: boolean
  readonly deprecated?: { readonly sunset: string }
  readonly params?: z.ZodType
  readonly query?: z.ZodType
  readonly body?: z.ZodType
  readonly response: z.ZodType
  readonly successStatus?: number
  readonly mcp?: { readonly name: string; readonly readOnly: boolean }
  readonly dryRunHandler?: (ctx: GenericRouteContext) => Promise<RouteOutput<unknown>>
  readonly handler: (ctx: GenericRouteContext) => Promise<RouteOutput<unknown>>
}

export type RouteKind = "get" | "readOnly" | "mutating"

export function classifyRoute(def: Pick<AnyRouteDef, "method" | "readOnly">): RouteKind {
  if (def.method === "GET") {
    return "get"
  }
  return def.readOnly === true ? "readOnly" : "mutating"
}

export function route<
  P extends z.ZodType | undefined = undefined,
  Q extends z.ZodType | undefined = undefined,
  B extends z.ZodType | undefined = undefined,
  O extends z.ZodType = z.ZodType,
>(def: RouteDef<P, Q, B, O>): AnyRouteDef {
  return def as unknown as AnyRouteDef
}
