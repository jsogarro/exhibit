import { describe, expect, it } from "vitest"

import type { SqlDbLike } from "../../../core/application/deletion/types"
import type { LocalUserPrincipal } from "../../../core/application/local/principal"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { authHeaders, TEST_TOKEN } from "../ingest/helpers"
import { createChatHarness, makeRemoteAnswerRules } from "./helpers"

const TEST_CONFIG = {
  OPENROUTER_API_KEY: "test-placeholder-token-1234",
  CS_CHAT_MAX_USD_PER_TURN: "0.25",
  CS_CHAT_MAX_USD_PER_THREAD: "0.50",
}

function seedPublishedPdf(
  db: SqlDbLike,
  params: { readonly wsId: string; readonly docId: string; readonly dvId: string; readonly srcId: string; readonly now: string },
) {
  const { wsId, docId, dvId, srcId, now } = params
  const sha = "4".repeat(64)
  db.prepare(
    "insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 128, 'application/pdf', ?, ?)",
  ).run(wsId, sha, sha, now)
  db.prepare(
    "insert or ignore into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?)",
  ).run(wsId, srcId, now)
  db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, ?, 'Report', ?)").run(
    wsId,
    docId,
    srcId,
    `${docId}.pdf`,
    now,
  )
  db.prepare(
    `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at)
     values (?, ?, ?, 1, ?, 128, 1, 'published', 1, ?, ?)`,
  ).run(wsId, dvId, docId, sha, now, now)
  db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
  db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(wsId, dvId)
}

describe("Review fix 2: linked Ask delete isolation under writer tx", () => {
  it("returns controlled 409 for owner, indistinguishable 404 for foreign/absent, preserves list/get/SSE and standalone delete, with zero mutation/audit/SQL leak on denial", async (ctx) => {
    const h = await createChatHarness(ctx, { fixture: { rules: makeRemoteAnswerRules() }, config: TEST_CONFIG })
    const now = "2027-01-01T12:00:00.000Z"
    const wsId = h.principal.workspaceId
    const srcId = h.container.idGen.next("src")
    const doc1 = h.container.idGen.next("doc")
    const dv1 = h.container.idGen.next("dv")
    const foreignUserId = h.container.idGen.next("usr")

    await h.writer.write((db) => {
      seedPublishedPdf(db, { wsId, docId: doc1, dvId: dv1, srcId, now })
    })

    const cnv = (await (await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: doc1, documentVersionId: dv1 }] },
    })).json()) as { id: string }

    const turnRes = await h.callApi("POST", `/v1/conversations/${cnv.id}/turns`, {
      body: { question: "What is in the report?" },
    })
    expect(turnRes.status).toBe(202)
    const turn = (await turnRes.json()) as { id: string; askId: string; jobId: string }

    const standaloneRes = await h.callApi("POST", "/v1/asks", {
      body: { question: "Standalone question" },
    })
    expect(standaloneRes.status).toBe(202)
    const standalone = (await standaloneRes.json()) as { id: string }

    // 1. Owner deleting a conversation-linked ask gets controlled 409 with no SQL leak, mutation, or audit event
    const linkedDeleteRes = await h.callApi("DELETE", `/v1/asks/${turn.askId}`)
    expect(linkedDeleteRes.status).toBe(409)
    const linkedDeleteText = await linkedDeleteRes.text()
    expect(linkedDeleteText).not.toMatch(/SQLITE|FOREIGN KEY|constraint|conversation_turn/i)
    const linkedDeleteProblem = JSON.parse(linkedDeleteText) as { status: number; code: string; title: string }
    expect(linkedDeleteProblem).toMatchObject({ status: 409, code: "conflict" })

    const afterOwnerDeny = h.writer.readOnly((db) => ({
      ask: db.prepare("select state from ask where workspace_id = ? and id = ?").get(wsId, turn.askId) as { state: string } | undefined,
      turn: db.prepare("select state from conversation_turn where workspace_id = ? and id = ?").get(wsId, turn.id) as
        | { state: string }
        | undefined,
      job: db.prepare("select state, cancel_requested_at from job where workspace_id = ? and id = ?").get(wsId, turn.jobId) as {
        state: string
        cancel_requested_at: string | null
      },
      deleteAudits: db.prepare("select target_id from audit_event where workspace_id = ? and action = 'ask.delete'").all(wsId),
    }))
    expect(afterOwnerDeny.ask?.state).toBe("queued")
    expect(afterOwnerDeny.turn?.state).toBe("queued")
    expect(afterOwnerDeny.job).toEqual({ state: "queued", cancel_requested_at: null })
    expect(afterOwnerDeny.deleteAudits).toHaveLength(0)

    // 2. Foreign principal gets indistinguishable 404 for both linked ask and absent ask (no 409 existence oracle)
    const foreignPrincipal: LocalUserPrincipal = {
      kind: "user",
      userId: foreignUserId,
      workspaceId: wsId,
      role: "owner",
      via: "local",
    }
    const foreignDispatch = createV1Dispatcher({
      routes: V1_ROUTES,
      container: h.container,
      port: "3000",
      getLocalToken: () => TEST_TOKEN,
      getLocalPrincipal: () => Promise.resolve(foreignPrincipal),
    })
    const sharedReqId = crypto.randomUUID()
    const foreignLinkedRes = await foreignDispatch(
      new Request(`http://127.0.0.1:3000/v1/asks/${turn.askId}`, {
        method: "DELETE",
        headers: authHeaders({ "x-request-id": sharedReqId }),
      }),
    )
    const foreignAbsentRes = await foreignDispatch(
      new Request("http://127.0.0.1:3000/v1/asks/ask_does_not_exist", {
        method: "DELETE",
        headers: authHeaders({ "x-request-id": sharedReqId }),
      }),
    )
    expect(foreignLinkedRes.status).toBe(404)
    expect(foreignAbsentRes.status).toBe(404)
    const foreignLinkedBody = (await foreignLinkedRes.json()) as { status: number; code: string; title: string }
    const foreignAbsentBody = (await foreignAbsentRes.json()) as { status: number; code: string; title: string }
    expect(foreignLinkedBody).toEqual(foreignAbsentBody)
    expect(
      h.writer.readOnly((db) => db.prepare("select target_id from audit_event where workspace_id = ? and action = 'ask.delete'").all(wsId)),
    ).toHaveLength(0)

    // Owner deleting an absent ask also returns 404
    const ownerAbsentRes = await h.callApi("DELETE", "/v1/asks/ask_owner_missing")
    expect(ownerAbsentRes.status).toBe(404)

    // 3. Authorized history list, get, and SSE stream remain preserved for linked ask
    const listRes = await h.callApi("GET", "/v1/asks?limit=10")
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { data: { id: string }[] }
    expect(listBody.data.map((row) => row.id)).toContain(turn.askId)
    expect(listBody.data.map((row) => row.id)).toContain(standalone.id)

    const getRes = await h.callApi("GET", `/v1/asks/${turn.askId}`)
    expect(getRes.status).toBe(200)
    expect(await getRes.json()).toMatchObject({ id: turn.askId, state: "queued" })

    const abort = new AbortController()
    const sseDispatch = createV1Dispatcher({ routes: V1_ROUTES, container: h.container, port: "3000", getLocalToken: () => TEST_TOKEN })
    const sseRes = await sseDispatch(
      new Request(`http://127.0.0.1:3000/v1/asks/${turn.askId}/events`, {
        method: "GET",
        headers: authHeaders({ accept: "text/event-stream" }),
        signal: abort.signal,
      }),
    )
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream")
    abort.abort()

    // 4. Standalone ask delete still succeeds, cancels queued job, and writes ask.delete audit event
    const delStandaloneRes = await h.callApi("DELETE", `/v1/asks/${standalone.id}`)
    expect(delStandaloneRes.status).toBe(200)
    expect(await delStandaloneRes.json()).toEqual({ id: standalone.id })
    expect((await h.callApi("GET", `/v1/asks/${standalone.id}`)).status).toBe(404)
    expect((await h.callApi("GET", `/v1/asks/${turn.askId}`)).status).toBe(200)
    expect(
      h.writer.readOnly((db) => db.prepare("select target_id from audit_event where workspace_id = ? and action = 'ask.delete'").all(wsId)),
    ).toEqual([{ target_id: standalone.id }])
  })
})
