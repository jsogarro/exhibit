import { describe, expect, expectTypeOf, it } from "vitest"

import type { Clock } from "../../../core/domain/clock"
import type { DiskSpace } from "../../../core/domain/disk"
import type { Id, IdGen, Prefix } from "../../../core/domain/ids"
import type { BlobRef, BlobStore } from "../../../core/application/ports/blob"
import type {
  CatalogFiles,
  CatalogReader,
  CatalogStore,
  CatalogTx,
  WorkspaceScope,
} from "../../../core/application/ports/catalog"
import type { JobQueue } from "../../../core/application/ports/jobs"
import {
  LeaseHeldError,
  LeaseLostError,
  LeaseRequiredError,
  type LeaseHandle,
  type LeaseStore,
} from "../../../core/application/ports/lease"

describe("M2 port types", () => {
  it("core domain and storage port interfaces match spec §7 and A§9", () => {
    expectTypeOf<Clock["now"]>().returns.toEqualTypeOf<Date>()
    expectTypeOf<DiskSpace["freeBytes"]>().returns.toEqualTypeOf<Promise<number>>()
    expectTypeOf<DiskSpace["readMountTable"]>().returns.toEqualTypeOf<Promise<string | null>>()
    expectTypeOf<IdGen["next"]>().toEqualTypeOf<<P extends Prefix>(p: P) => Id<P>>()

    expectTypeOf<CatalogStore["unitOfWork"]>().toBeFunction()
    expectTypeOf<CatalogStore["read"]>().toEqualTypeOf<CatalogReader>()
    expectTypeOf<CatalogTx["jobs"]["enqueue"]>().toBeFunction()
    expectTypeOf<CatalogTx["idempotency"]["done"]>().toBeFunction()
    expectTypeOf<CatalogTx["lease"]["checkEpoch"]>().toBeFunction()
    expectTypeOf<CatalogFiles["inspect"]>().toBeFunction()
    expectTypeOf<CatalogFiles["verify"]>().toBeFunction()
    expectTypeOf<CatalogFiles["vacuumInto"]>().toBeFunction()
    expectTypeOf<CatalogFiles["openAt"]>().toBeFunction()
    expectTypeOf<CatalogFiles["rebaseline"]>().toBeFunction()

    expectTypeOf<BlobStore["put"]>().toBeFunction()
    expectTypeOf<BlobStore["get"]>().toBeFunction()
    expectTypeOf<BlobStore["exists"]>().toBeFunction()
    expectTypeOf<BlobStore["deleteUnreferenced"]>().toBeFunction()
    expectTypeOf<BlobRef["workspaceId"]>().toEqualTypeOf<Id<"ws">>()

    expectTypeOf<JobQueue["enqueue"]>().toBeFunction()
    expectTypeOf<JobQueue["claim"]>().toBeFunction()
    expectTypeOf<JobQueue["heartbeat"]>().toBeFunction()
    expectTypeOf<JobQueue["complete"]>().toBeFunction()
    expectTypeOf<JobQueue["fail"]>().toBeFunction()
    expectTypeOf<JobQueue["events"]>().toBeFunction()
    expectTypeOf<JobQueue["reapExpired"]>().toBeFunction()

    expectTypeOf<LeaseStore["acquire"]>().toBeFunction()
    expectTypeOf<LeaseStore["renew"]>().toBeFunction()
    expectTypeOf<LeaseStore["release"]>().toBeFunction()
    expectTypeOf<LeaseHandle["epoch"]>().toEqualTypeOf<number>()
    expectTypeOf<WorkspaceScope["workspaceId"]>().toEqualTypeOf<Id<"ws">>()

    expect(new LeaseHeldError("blobs").code).toBe("lease_held")
    expect(new LeaseLostError("blobs", 2).code).toBe("lease_lost")
    expect(new LeaseRequiredError("put").code).toBe("lease_required")
  })
})
