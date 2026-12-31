import type { AnyRouteDef, HttpMethod } from "./route"

interface CompiledRoute {
  readonly def: AnyRouteDef
  readonly regex: RegExp
  readonly paramNames: readonly string[]
}

function compilePath(template: string): { readonly regex: RegExp; readonly paramNames: readonly string[] } {
  const paramNames: string[] = []
  const escaped = template.replace(/[.*+?^${}()|[\]\\]/g, (ch) =>
    ch === "{" || ch === "}" ? ch : `\\${ch}`,
  )
  const pattern = escaped.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name: string) => {
    paramNames.push(name)
    return "([^/]+)"
  })
  return {
    regex: new RegExp(`^${pattern}$`),
    paramNames,
  }
}

export interface RouteMatch {
  readonly route: AnyRouteDef
  readonly params: Record<string, string>
}

export interface RouteRegistry {
  readonly routes: readonly AnyRouteDef[]
  readonly match: (
    method: string,
    pathname: string,
  ) =>
    | { readonly kind: "matched"; readonly match: RouteMatch }
    | { readonly kind: "method_not_allowed"; readonly allowed: readonly HttpMethod[] }
    | { readonly kind: "not_found" }
}

export function createRouteRegistry(routes: readonly AnyRouteDef[]): RouteRegistry {
  const compiled: CompiledRoute[] = routes.map((def) => {
    const { regex, paramNames } = compilePath(def.path)
    return { def, regex, paramNames }
  })

  return {
    routes,
    match(method: string, pathname: string) {
      const upper = method.toUpperCase() as HttpMethod
      const allowed: HttpMethod[] = []

      for (const entry of compiled) {
        const m = entry.regex.exec(pathname)
        if (!m) {
          continue
        }
        if (entry.def.method === upper) {
          const params: Record<string, string> = {}
          for (let i = 0; i < entry.paramNames.length; i += 1) {
            params[entry.paramNames[i]] = decodeURIComponent(m[i + 1])
          }
          return { kind: "matched", match: { route: entry.def, params } }
        }
        allowed.push(entry.def.method)
      }

      if (allowed.length > 0) {
        return { kind: "method_not_allowed", allowed }
      }
      return { kind: "not_found" }
    },
  }
}
