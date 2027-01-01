import type { ExhibitCard } from "../../../domain/answer/exhibits"
import type { ReleasedAnswer, ReleasedSentence } from "../../../domain/answer/release"
import type { Id } from "../../../domain/ids"
import type { SqlDbLike } from "../types"
import type { PurgeDomainHook } from "./index"

interface RemovedSet {
  readonly documentId: Id<"doc">
  readonly versions: ReadonlySet<string>
  readonly itemVersions: ReadonlySet<string>
}

function isSentenceAffected(s: ReleasedSentence, removed: RemovedSet): boolean {
  const refHit = s.refs.some(
    (r) => removed.versions.has(r.documentVersionId) || removed.itemVersions.has(r.itemVersionId),
  )
  const spanHit = (s.spanRefs ?? []).some(
    (sr) => removed.versions.has(sr.documentVersionId) || sr.documentId === removed.documentId,
  )
  return refHit || spanHit
}

function isExhibitAffected(ex: ExhibitCard, removed: RemovedSet): boolean {
  return (
    ex.documentId === removed.documentId ||
    removed.versions.has(ex.documentVersionId) ||
    removed.itemVersions.has(ex.itemVersionId)
  )
}

function hasSurvivingSupport(sentences: readonly ReleasedSentence[], exhibits: readonly ExhibitCard[] | undefined): boolean {
  const hasClaim = sentences.some((s) => s.refs.length > 0 || (s.spanRefs?.length ?? 0) > 0)
  return hasClaim || (exhibits?.length ?? 0) > 0
}

function scrubAllPurgedAskInDb(db: SqlDbLike, workspaceId: Id<"ws">, askId: string): void {
  const linkedTurn = db
    .prepare("select 1 from conversation_turn where workspace_id = ? and ask_id = ? limit 1")
    .get(workspaceId, askId)
  if (linkedTurn) {
    db.prepare("update ask set state = 'abstained', released_json = null, coverage_json = null where workspace_id = ? and id = ?")
      .run(workspaceId, askId)
    db.prepare("update conversation_turn set state = 'abstained', exhibits_json = '[]' where workspace_id = ? and ask_id = ?")
      .run(workspaceId, askId)
    return
  }
  db.prepare("delete from ask where workspace_id = ? and id = ?").run(workspaceId, askId)
}

function updatePartiallyPurgedAskInDb(
  db: SqlDbLike,
  params: {
    readonly workspaceId: Id<"ws">
    readonly askId: string
    readonly answer: ReleasedAnswer
    readonly sentences: readonly ReleasedSentence[]
    readonly exhibits: readonly ExhibitCard[] | undefined
    readonly removed: RemovedSet
  },
): void {
  const { workspaceId, askId, answer, sentences, exhibits, removed } = params
  const droppedCount = answer.sentences.length - sentences.length
  const withheld = {
    count: answer.withheld.count + droppedCount,
    byReason: { ...answer.withheld.byReason, source_deleted: answer.withheld.byReason.source_deleted + droppedCount },
  }
  const excludedSuspect = answer.coverage.excludedSuspect.filter((id) => !removed.itemVersions.has(id))
  const coverage = { ...answer.coverage, excludedSuspect }
  const state: ReleasedAnswer["state"] = hasSurvivingSupport(sentences, exhibits) ? "partial" : "abstained"
  const nextAnswer: ReleasedAnswer = {
    askId: answer.askId,
    sentences,
    withheld,
    coverage,
    state,
    ...(answer.capReached ? { capReached: answer.capReached } : {}),
    ...(exhibits ? { exhibits } : {}),
    ...(answer.exhibitCoverage ? { exhibitCoverage: answer.exhibitCoverage } : {}),
  }
  db.prepare("update ask set state = ?, released_json = ?, coverage_json = ? where workspace_id = ? and id = ?")
    .run(state, JSON.stringify(nextAnswer), JSON.stringify(coverage), workspaceId, askId)
  db.prepare("update conversation_turn set state = ?, exhibits_json = ? where workspace_id = ? and ask_id = ?")
    .run(state, JSON.stringify(exhibits ?? []), workspaceId, askId)
}

function scrubRemainingTurnExhibitsInDb(db: SqlDbLike, workspaceId: Id<"ws">, removed: RemovedSet): void {
  const turns = db
    .prepare("select id, exhibits_json from conversation_turn where workspace_id = ? and exhibits_json <> '[]'")
    .all(workspaceId) as { readonly id: string; readonly exhibits_json: string }[]
  for (const turn of turns) {
    const parsed = JSON.parse(turn.exhibits_json) as ExhibitCard[]
    const surviving = parsed.filter((ex) => !isExhibitAffected(ex, removed))
    if (surviving.length !== parsed.length) {
      db.prepare("update conversation_turn set exhibits_json = ? where workspace_id = ? and id = ?")
        .run(JSON.stringify(surviving), workspaceId, turn.id)
    }
  }
}

export function createAsksPurgeHook(): PurgeDomainHook {
  return {
    name: "asks",
    run({ db, workspaceId, documentId, versionIds, itemVersionIds }) {
      const removed: RemovedSet = {
        documentId,
        versions: new Set<string>(versionIds),
        itemVersions: new Set<string>(itemVersionIds),
      }
      const rows = db
        .prepare("select id, released_json from ask where workspace_id = ? and released_json is not null")
        .all(workspaceId) as { readonly id: string; readonly released_json: string }[]
      for (const row of rows) {
        const answer = JSON.parse(row.released_json) as ReleasedAnswer
        const anySentenceAffected = answer.sentences.some((s) => isSentenceAffected(s, removed))
        const anyExhibitAffected = (answer.exhibits ?? []).some((ex) => isExhibitAffected(ex, removed))
        if (!anySentenceAffected && !anyExhibitAffected) continue

        const sentences = answer.sentences.filter((s) => !isSentenceAffected(s, removed))
        const exhibits = answer.exhibits?.filter((ex) => !isExhibitAffected(ex, removed))
        if (!hasSurvivingSupport(sentences, exhibits)) {
          scrubAllPurgedAskInDb(db, workspaceId, row.id)
          continue
        }
        updatePartiallyPurgedAskInDb(db, { workspaceId, askId: row.id, answer, sentences, exhibits, removed })
      }
      scrubRemainingTurnExhibitsInDb(db, workspaceId, removed)
    },
  }
}
