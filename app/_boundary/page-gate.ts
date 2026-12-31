import { headers } from "next/headers"
import { forbidden, unauthorized } from "next/navigation"

import { getOrCreateContainer } from "../../core/compose"
import type { PrincipalView } from "../../core/application/local/principal"
import type { Id } from "../../core/domain/ids"
import { authenticateRequest, resolveExpectedPort } from "../../http/boundary"

export interface RequirePageOptions {
  readonly expectedWorkspaceId?: Id<"ws">
}

export async function requirePage(options: RequirePageOptions = {}): Promise<PrincipalView> {
  const hdrs = await headers()
  const reqHeaders = new Headers()
  hdrs.forEach((value, key) => {
    reqHeaders.set(key, value)
  })
  const port = resolveExpectedPort()
  const host = reqHeaders.get("host") ?? `127.0.0.1:${port}`
  const request = new Request(`http://${host}/`, {
    method: "GET",
    headers: reqHeaders,
  })

  const container = getOrCreateContainer()
  const auth = await authenticateRequest(request, {
    port,
    getLocalToken: () => container.getLocalToken(),
    getLocalPrincipal: () => container.localPrincipal.getLocalPrincipal(),
  })

  if (!auth.ok) {
    if (auth.status === 401) {
      unauthorized()
    }
    forbidden()
  }

  if (options.expectedWorkspaceId && auth.principal.workspaceId !== options.expectedWorkspaceId) {
    forbidden()
  }

  return container.services.local.getPrincipalView()
}

export async function isLibraryEmpty(): Promise<boolean> {
  const container = getOrCreateContainer()
  if (!container.services.search) return false
  const principal = await container.localPrincipal.getLocalPrincipal()
  return !(await container.services.search.hasLiveItems(principal))
}
