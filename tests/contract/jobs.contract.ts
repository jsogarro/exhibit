import { describe, it } from "vitest"

import {
  createSqliteQueueFixture,
  runExpiredLeaseFencingCase,
  runReenqueueAfterTerminalCase,
  runTxJobsEnqueueCase,
} from "../integration/jobs/jobs-contract-cases"
import { runJobQueuePortContract } from "./jobs-port.contract"

runJobQueuePortContract("queue-sqlite", () => createSqliteQueueFixture(60))

describe("queue-sqlite contract", () => {
  it("AC-18: a job enqueued through tx.jobs.enqueue is claimable only after its unit commits and absent after a rollback", () =>
    runTxJobsEnqueueCase())

  it("AC-18: a re-enqueue after a terminal job of the same work gets a new job", () =>
    runReenqueueAfterTerminalCase())

  it("AC-19: an expired lease requeues with the attempt counted; max_attempts → dead; stale attempts and epochs write nothing", () =>
    runExpiredLeaseFencingCase())
})
