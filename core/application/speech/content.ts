import type { ReleasedAnswer } from "../../domain/answer/release"
import type { Ref } from "../../domain/answer/draft.schema"
import type { Id } from "../../domain/ids"
import { spokenSentence } from "../../domain/speech/spoken-form"
import type { AskService } from "../ask/service"
import type { SqlWriterLike } from "../deletion/types"
import type { ItemCitationService } from "../items/citation"
import type { ItemDataService } from "../items/data"
import { toWorkspaceScope, type Principal } from "../local/principal"
import type { SpeechSubject } from "./subject"
import { itemSummary } from "./summary"

export interface SpeechLibrary {
  writer: SqlWriterLike
  asks: Pick<AskService, "get">
  items: ItemDataService
  citations: ItemCitationService
}

function sourceForRef(library: SpeechLibrary, workspace: string, ref: Ref): string | null {
  const row = library.writer.readOnly(
    (db) =>
      db
        .prepare(
          `select coalesce(p.name, d.title, d.locator) as name, iv.page_no as page
     from item_version iv join document_version v on v.workspace_id=iv.workspace_id and v.id=iv.document_version_id
     join document d on d.workspace_id=v.workspace_id and d.id=v.document_id
     left join publisher p on p.workspace_id=d.workspace_id and p.id=d.publisher_id
     where iv.workspace_id=? and iv.id=? and v.id=? and d.deleted_at is null and iv.acl_scope='workspace'`,
        )
        .get(workspace, ref.itemVersionId, ref.documentVersionId) as { name: string; page: number } | undefined,
  )
  return row ? row.name + ", page " + String(row.page) : null
}

function readAnswer(
  answer: ReleasedAnswer,
  ids: readonly string[] | undefined,
  cite: (ref: Ref) => string | null,
) {
  const byId = new Map(answer.sentences.map((s) => [s.id, s]))
  const selected = ids ? ids.map((id) => byId.get(id)) : answer.sentences
  const lines: string[] = []
  for (const sentence of selected) {
    if (!sentence || sentence.inTrash || !sentence.text) return null
    const sources: string[] = []
    for (const ref of sentence.refs) {
      const source = cite(ref)
      if (!source) return null
      sources.push(source)
    }
    lines.push(spokenSentence(sentence, sources))
  }
  return lines.join(" ") || null
}

function reportAnswers(library: SpeechLibrary, owner: { workspaceId: string; userId: string }, id: Id<"rpt">) {
  const row = library.writer.readOnly(
    (db) =>
      db
        .prepare(
          `select v.spec_json from report r join report_version v on v.workspace_id=r.workspace_id
     and v.report_id=r.id and v.id=r.current_version_id where r.workspace_id=? and r.owner_id=?
     and r.id=? and r.deleted_at is null and v.state='ready'`,
        )
        .get(owner.workspaceId, owner.userId, id) as { spec_json: string } | undefined,
  )
  if (!row) return []
  const spec = JSON.parse(row.spec_json) as { sections: { kind: string; releasedAnswerId: string }[] }
  return spec.sections.filter((section) => section.kind === "answer").map((section) => section.releasedAnswerId)
}

async function readItem(library: SpeechLibrary, principal: Principal, id: Id<"itm">) {
  const { workspaceId } = toWorkspaceScope(principal, "speech")
  const version = library.writer.readOnly(
    (db) =>
      db
        .prepare(
          "select id from item_version where workspace_id=? and item_id=? and status='live' and acl_scope='workspace'",
        )
        .get(workspaceId, id) as { id: Id<"itv"> } | undefined,
  )
  if (!version) return null
  const item = await library.items.getItemData(principal, id, { versionId: version.id })
  if (!item) return null
  const citation = await library.citations.getItemCitation(principal, id, { versionId: item.itemVersionId })
  return citation ? itemSummary(item, citation.fields) : null
}

export async function resolveSpeech(library: SpeechLibrary, principal: Principal, subject: SpeechSubject) {
  if (subject.type === "itemSummary") return readItem(library, principal, subject.id)
  const { workspaceId } = toWorkspaceScope(principal, "speech")
  const owner = principal.kind === "system" ? principal.actAs : principal
  if (owner.kind === "share") return null
  const answers = subject.type === "report" ? reportAnswers(library, owner, subject.id) : [subject.id]
  const selected = subject.type === "sentences" ? subject.ids : undefined
  const lines: string[] = []
  for (const id of answers) {
    const answer = library.asks.get(principal, id)?.answer
    if (!answer) return null
    const text = readAnswer(answer, selected, (ref) => sourceForRef(library, workspaceId, ref))
    if (!text) return null
    lines.push(text)
  }
  return lines.join(" ") || null
}
