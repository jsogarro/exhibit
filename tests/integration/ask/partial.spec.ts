import { expect, it } from "vitest"
import { assemblePack } from "../../../core/application/ask/evidence"
import { releaseAnswer } from "../../../core/domain/answer/release"
import { verifyDraft } from "../../../core/domain/answer/verifier"
import { item, numeric, value } from "../../unit/answer/packs"

it("AC-70: a missing entity-period gives a partial answer with requested/found/missing/inaccessible counts, never \"does not disclose\", never naming inaccessible documents", () => {
  const requested = [{entity:"Alpha Corp",period:"2025"},{entity:"Alpha Corp",period:"2024"}]
  const pack = assemblePack([item([value({id:"1:1"})]),item([], {entitled:false, title:"Private edition",documentId:"secret"})], requested, false)
  const released = releaseAnswer({askId:"ask_1", question:"Compare Alpha Corp 2024 and 2025", coverage:pack.coverage,
    verified:verifyDraft({sentences:[numeric()]},pack,{interpolatedEligible:false})})
  expect(released.state).toBe("partial")
  expect(released.coverage).toMatchObject({requested:["Alpha Corp 2025","Alpha Corp 2024"],found:["Alpha Corp 2025"],missing:["Alpha Corp 2024"],inaccessible:1})
  expect(JSON.stringify(released)).not.toMatch(/private edition|does not disclose/i)
})
