import type { ReleasedAnswer } from "../../../domain/answer/release"
import type { PurgeDomainHook } from "./index"

export function createAsksPurgeHook(): PurgeDomainHook {
  return {
    name: "asks",
    run({ db, workspaceId, versionIds }) {
      const removed = new Set<string>(versionIds)
      const rows = db.prepare("select id,released_json from ask where workspace_id=? and released_json is not null")
        .all(workspaceId) as {id: string; released_json: string}[]
      for (const row of rows) {
        const answer = JSON.parse(row.released_json) as ReleasedAnswer
        const refs = answer.sentences.flatMap((s) => s.refs)
        if (!refs.some((r) => removed.has(r.documentVersionId))) continue
        if (refs.every((r) => removed.has(r.documentVersionId))) {
          db.prepare("delete from ask where workspace_id=? and id=?").run(workspaceId,row.id)
          continue
        }
        const sentences = answer.sentences.filter((s) => s.refs.every((r) => !removed.has(r.documentVersionId)))
        const count = answer.sentences.length - sentences.length
        const withheld = { count: answer.withheld.count + count, byReason: { ...answer.withheld.byReason,
          source_deleted: answer.withheld.byReason.source_deleted + count } }
        const state = sentences.some((s) => s.refs.length) ? "partial" : "abstained"
        db.prepare("update ask set state=?,released_json=? where workspace_id=? and id=?")
          .run(state, JSON.stringify({ ...answer, sentences, withheld, state }), workspaceId, row.id)
      }
    },
  }
}
