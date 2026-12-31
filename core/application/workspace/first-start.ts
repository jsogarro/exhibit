import type { Clock } from "../../domain/clock"
import type { IdGen } from "../../domain/ids"
import type { CatalogStore, FirstStartResult } from "../ports/catalog"

export interface FirstStartDeps {
  readonly catalog: CatalogStore
  readonly clock: Clock
  readonly idGen: IdGen
}

export async function ensureFirstStart(deps: FirstStartDeps): Promise<FirstStartResult> {
  return deps.catalog.ensureLocalBootstrap({
    createIds: () => ({
      userId: deps.idGen.next("usr"),
      workspaceId: deps.idGen.next("ws"),
    }),
    nowIso: deps.clock.now().toISOString(),
  })
}
