import { describe, it } from "vitest"

import {
  caseLapsedLeaseCommitRefusedAndReputs,
  caseNoAcquirePastTtlDuringOpenDeleteTx,
  caseNoPartialObjectUnderCrash,
  casePutIdempotentAndVerified,
  caseSecondWriterWaitsDuringDelete,
  caseTwoWorkspacesAndRangeReads,
  caseWebRolePutForbiddenRangeAllowed,
} from "../integration/blobs/blob-cases-basic"
import {
  caseBlobsGcDeletes2500In25Txns,
  caseBlobsGcKeepsReportAndExport,
  caseBlobsGcTakesBlobsNeverMaintenance,
  caseCommitFailureAfterUnlinkReputs,
  caseHundredHashBatchPartialDelete,
  caseReuseCommitRacingDelete,
  caseTombstoneBlobDrainedVsLiveReferrer,
} from "../integration/blobs/blob-cases-delete"
import {
  caseCrashBetweenRowInsertAndRename,
  caseHolderRenewsPastThirdOfTtl,
  caseLeaseOwnerIsJobAttemptNotWorker,
  caseLeaseWaitTimeoutUnchangedAttempts,
  caseNestedHoldsAndWaitingJobRenewsDocLease,
  caseParkedUnitOfWorkNonBlockingWrites,
} from "../integration/blobs/blob-cases-leases"
import {
  caseInBatchCallbackAndRollback,
  caseTwoManifestsSharedBlobGc,
} from "../integration/blobs/blob-cases-extra"

describe("BlobStore contract (blob-fs)", () => {
  it("AC-14: put is idempotent and verifies the hash; verified reads check it", () => casePutIdempotentAndVerified())
  it("AC-14: a concurrent reader never sees a partial object under failure injection", () => caseNoPartialObjectUnderCrash())
  it("AC-14: the same bytes in two workspaces are two objects; range reads work", () => caseTwoWorkspacesAndRangeReads())
  it("AC-14: [r7#14] the web role's put throws lease_required and its range read succeeds", () => caseWebRolePutForbiddenRangeAllowed())
  it("AC-14: a writer whose lease lapsed between put and row commit has the commit refused and re-puts", () => caseLapsedLeaseCommitRefusedAndReputs())
  it("AC-14: a second writer waits during a delete and re-puts after it commits", () => caseSecondWriterWaitsDuringDelete())
  it("AC-14: [r7#1c] no acquire succeeds while a delete transaction is open past the TTL", () => caseNoAcquirePastTtlDuringOpenDeleteTx())
  it("AC-14: [r7#2] a reuse commit racing the delete of the only other referrer re-puts and never commits over a missing file", () => caseReuseCommitRacingDelete())
  it("AC-14: a commit that fails after its unlink leaves a row with no file, which the next writer re-puts", () => caseCommitFailureAfterUnlinkReputs())
  it("AC-14: a 100-hash delete batch with one referenced hash deletes the other 99 rows and files, keeps the referenced one, removes every batch hash's tombstone_blob row and returns {deleted, kept}; a rerun is a no-op", () => caseHundredHashBatchPartialDelete())
  it("AC-14: a hash named only by a tombstone_blob row is drained; with a live referrer it survives", () => caseTombstoneBlobDrainedVsLiveReferrer())
  it("AC-14: [r7#12] blobs.gc takes blobs, never catalog-maintenance", () => caseBlobsGcTakesBlobsNeverMaintenance())
  it("AC-14: [r7#8b] blobs.gc keeps a blob named only by a report_version or export row", () => caseBlobsGcKeepsReportAndExport())
  it("AC-14: [r7#9] blobs.gc deletes 2,500 unreferenced blobs in 25 transactions", () => caseBlobsGcDeletes2500In25Txns())
  it("AC-14: [r7#3] a job behind a held lease past CS_BLOBS_LEASE_WAIT_MS fails blobs_lease_timeout and is queued with attempts unchanged", () => caseLeaseWaitTimeoutUnchangedAttempts())
  it("AC-14: [r7#5a] a holder past a third of the TTL has renewed and keeps its epoch", () => caseHolderRenewsPastThirdOfTtl())
  it("AC-14: one owner's N nested blobs holds write one lease row per batch and a waiting job keeps renewing its doc lease", () => caseNestedHoldsAndWaitingJobRenewsDocLease())
  it("AC-14: the lease owner is the job attempt, so two jobs in one worker process never share a blobs hold", () => caseLeaseOwnerIsJobAttemptNotWorker())
  it("AC-14: a crash between the blob row insert and the rename leaves a row with no file, which the next writer re-puts", () => caseCrashBetweenRowInsertAndRename())
  it("AC-16: lease renew, job heartbeat and a blob-row delete issued while a unitOfWork is parked complete without blocking a 20 ms timer and are not rolled back with it", () => caseParkedUnitOfWorkNonBlockingWrites())
  it("AC-14: two manifests reference one blob; removing one keeps it, removing both lets blobs.gc remove it", () => caseTwoManifestsSharedBlobGc())
  it("AC-14: deleteUnreferenced calls inBatch inside the batch transaction and a throw rolls the batch back", () => caseInBatchCallbackAndRollback())
})
