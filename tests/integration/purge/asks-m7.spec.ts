import { expect, it } from "vitest"
import { releaseAnswer } from "../../../core/domain/answer/release"
import { verifyDraft } from "../../../core/domain/answer/verifier"
import { item, numeric, pack, value } from "../../unit/answer/packs"
import { askHarness } from "../ask/helpers"

it("AC-36@M7: an ask citing only the purged document is gone; one citing it among others withholds the sentence as source_deleted; in the trash GET returns text null with inTrash true and restore brings them back", async (ctx) => {
  const h = await askHarness(ctx)
  const { workspaceId, userId } = h.principal
  const src = h.container.idGen.next("src")
  const now = h.container.clock.now().toISOString()
  const docs = [0, 1].map(() => ({ id: h.container.idGen.next("doc"), version: h.container.idGen.next("dv") }))
  await h.writer.write((db) => {
    db.prepare("insert into source (workspace_id,id,kind,name,config_json,created_at) values (?,?,'upload','test','{}',?)").run(workspaceId,src,now)
    for (const d of docs) {
      const sha = h.container.hasher.sha256(d.id)
      db.prepare("insert into blob values (?,?,1,'application/pdf',?,?)").run(workspaceId,sha,sha,now)
      db.prepare("insert into document (workspace_id,id,source_id,locator,created_at) values (?,?,?,?,?)").run(workspaceId,d.id,src,d.id,now)
      db.prepare("insert into document_version (workspace_id,id,document_id,version_no,pdf_sha256,size_bytes,state,created_at) values (?,?,?,1,?,1,'published',?)").run(workspaceId,d.version,d.id,sha,now)
    }
  })
  const evidence = pack(docs.map((d) => item([value({id:"1:1"})], { documentId:d.id,documentVersionId:d.version })))
  const claims = docs.map((d, i) => numeric({ sentenceId: String(i), ref: { ...numeric().ref, documentVersionId:d.version } }))
  const seed = (n: number) => h.seed(workspaceId, releaseAnswer({ askId: "ask_1", question: "Revenue?", coverage:evidence.coverage,
    verified:verifyDraft({ sentences:claims.slice(0,n) }, evidence,{interpolatedEligible:false}) }))
  const single = await seed(1)
  const mixed = await seed(2)
  const deletion = h.container.services.deletion
  if (!deletion) throw new Error("Missing deletion service")
  await deletion.trashDocument(h.principal,docs[0].id,{requestId:"trash"})
  const read = async () => {
    const {answer} = await h.get(mixed)
    if (!answer) throw new Error("Missing mixed-source answer")
    return answer
  }
  expect((await read()).sentences[0]).toMatchObject({text:null,inTrash:true})
  await deletion.restoreDocument(h.principal,docs[0].id,{requestId:"restore"})
  expect((await read()).sentences[0].text).toContain("108.4")
  await deletion.purgeDocument({ workspaceId, documentId:docs[0].id, ownerId:"ask-purge",deletedBy:userId })
  expect((await h.request("GET", `/${single}`)).status).toBe(404)
  const after = await read()
  expect(after.sentences.map((s: {id:string})=>s.id)).toEqual(["1"])
  expect(after.withheld).toMatchObject({count:1,byReason:{source_deleted:1}})
})
