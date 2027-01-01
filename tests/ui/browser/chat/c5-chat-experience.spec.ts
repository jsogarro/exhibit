import type { Page, Route } from "@playwright/test"

import type {
  BrowseItemsResponse,
  ChatCapabilities,
  ConversationDetail,
  ConversationSummary,
  ConversationTurn,
  DocumentVersionPage,
  ExhibitCard,
} from "../../../../ui/chat/types"
import { CHAT_STRINGS } from "../../../../ui/strings/chat"
import { serveCrop } from "../../fixtures/results/gallery"
import { collect, expectCleanState, login } from "../../harness/clean-state"
import { expect, test } from "../../harness/fixtures"

const PAGE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 612 792"><rect width="612" height="792" fill="#ffffff"/><rect x="60" y="140" width="490" height="36" fill="#eceae4"/><rect x="60" y="210" width="420" height="24" fill="#eceae4"/></svg>'

interface SeededChatRefs {
  readonly chart: BrowseItemsResponse["data"][number]
  readonly table: BrowseItemsResponse["data"][number]
  readonly third: BrowseItemsResponse["data"][number]
}

interface MockJourneyState {
  readonly summary: ConversationSummary
  readonly queuedTurn: ConversationTurn
  readonly completedTurn: ConversationTurn
  readonly appendHeaders: { readonly accept: string | null; readonly idempotencyKey: string | null }[]
  readonly appendBodies: unknown[]
  readonly isSseObserved: () => boolean
  readonly isCompleted: () => boolean
  readonly markSseCompleted: () => void
}

function makeRemoteCapabilities(): ChatCapabilities {
  return {
    ready: true,
    state: "ready",
    reason: "Chat is ready with approved routes and finite spend limits.",
    routeLocality: "remote",
    proof: { planVerified: true, writeVerified: true, tableVersion: "2026-12-31.1" },
    disclosure: {
      destinationKind: "remote",
      destinationOrigin: "https://openrouter.ai",
      destinationFingerprint: "fp-browser-remote-1",
      privacyLevel: "any",
      sends: ["question", "bounded_context", "permitted_evidence_text_and_metadata"],
      staysLocal: ["source_pdfs", "page_images", "crops"],
      summary: "Sends question and permitted excerpts.",
    },
    limits: {
      billable: true,
      turnLimitMicros: 50_000,
      threadLimitMicros: 500_000,
      estimatedMaxTurnMicros: 20_000,
      minAttemptMicros: 5_000,
      remainingWorkspaceMicros: 5_000_000,
      remainingPrincipalMicros: 1_000_000,
    },
    caps: { maxModelCalls: 4, maxRetrievalRounds: 2, maxRetries: 1, timeoutMs: 30_000 },
  }
}

function toExhibitCard(item: BrowseItemsResponse["data"][number], kind: "chart" | "table"): ExhibitCard {
  return {
    itemId: item.itemId,
    itemVersionId: item.itemVersionId,
    documentId: item.documentId,
    documentVersionId: item.documentVersionId,
    kind,
    title: item.title,
    caption: item.caption,
    documentTitle: item.documentTitle,
    publisher: item.publisherName,
    editionLabel: item.editionLabel,
    editionPeriod: item.editionPeriod,
    pageNo: item.pageNo,
    bbox: { x: 0.1, y: 0.2, w: 0.8, h: 0.4 },
    contentRevision: "rev-browser-1",
    cropSha256: null,
    cropUrl: `/v1/items/${item.itemId}/crop?version=${item.itemVersionId}`,
    copyPngUrl: `/v1/items/${item.itemId}/export?format=png&view=crop&version=${item.itemVersionId}`,
    citationUrl: `/v1/items/${item.itemId}/citation?version=${item.itemVersionId}`,
    sourceUrl: `/v1/items/${item.itemId}/source?version=${item.itemVersionId}`,
    pageUrl: `/v1/documents/${item.documentId}/versions/${item.documentVersionId}/pages/${String(item.pageNo)}`,
    pdfUrl: `/v1/documents/${item.documentId}/versions/${item.documentVersionId}/pdf#page=${String(item.pageNo)}`,
    citationText: `${item.documentTitle}, p. ${String(item.pageNo)}`,
    actions: { canOpenSource: true, canCopyImage: true, canDownloadCrop: true, canOpenPdf: true },
  }
}

function buildMockJourneyState(refs: SeededChatRefs): MockJourneyState {
  const docId = refs.table.documentId
  const docVid = refs.table.documentVersionId
  const summary: ConversationSummary = {
    id: "cnv_browser_1",
    title: "Household debt overview",
    scopeStatus: "valid",
    scopeFingerprint: "fp-scope-browser-1",
    sources: [
      {
        documentId: docId,
        documentVersionId: docVid,
        versionNo: 1,
        title: refs.table.documentTitle,
        locator: "xq-7731-final.pdf",
        contentRevision: "rev-browser-1",
        status: "valid",
      },
    ],
    turnCount: 1,
    totalSettledCostMicros: 3_000,
    totalQuarantinedMicros: 0,
    activeTurnId: null,
    createdAt: "2026-12-31T01:00:00.000Z",
    updatedAt: "2026-12-31T01:01:00.000Z",
  }

  const baseCost: ConversationTurn["cost"] = {
    settledMicros: 3_000,
    quarantinedMicros: 0,
    turnLimitMicros: 50_000,
    threadLimitMicros: 500_000,
    reconciliationState: "none",
  }

  const queuedTurn: ConversationTurn = {
    id: "trn_browser_1",
    conversationId: summary.id,
    seq: 1,
    question: "Show household debt trends\nInclude chart and table",
    state: "running",
    askId: "ask_browser_1",
    jobId: "job_browser_1",
    retryOfTurnId: null,
    answer: null,
    coverage: null,
    exhibits: [],
    cost: { ...baseCost, settledMicros: 0 },
    error: null,
    createdAt: "2026-12-31T01:00:00.000Z",
    startedAt: "2026-12-31T01:00:01.000Z",
    finishedAt: null,
  }

  const completedTurn: ConversationTurn = {
    ...queuedTurn,
    state: "completed",
    cost: baseCost,
    finishedAt: "2026-12-31T01:00:03.000Z",
    coverage: { requested: ["household debt"], found: ["household debt"], missing: [], inaccessible: 0, excludedSuspect: [] },
    exhibits: [toExhibitCard(refs.chart, "chart"), toExhibitCard(refs.table, "table")],
    answer: {
      askId: "ask_browser_1",
      state: "answered",
      sentences: [
        {
          id: "s1",
          text: '"Household debt arrears stayed low." (Financial Stability Report, p. 4).',
          refs: [],
          spanRefs: [
            {
              spanId: "spn_b1",
              documentId: docId,
              documentVersionId: docVid,
              documentTitle: refs.table.documentTitle,
              editionPeriod: refs.table.editionPeriod,
              pageNo: 4,
              textSha256: "a".repeat(64),
              normStart: 0,
              normEnd: 34,
              origStart: 0,
              origEnd: 34,
              quote: "Household debt arrears stayed low.",
              highlight: {
                status: "mapped",
                boxes: [{ x: 0.1, y: 0.18, w: 0.72, h: 0.05 }],
                pageWidthPt: 612,
                pageHeightPt: 792,
                rotation: 0,
              },
            },
          ],
          estimated: false,
        },
        {
          id: "s2",
          text: '"Credit growth moderated in Q4." (Financial Stability Report, p. 5).',
          refs: [],
          spanRefs: [
            {
              spanId: "spn_b2",
              documentId: docId,
              documentVersionId: docVid,
              documentTitle: refs.table.documentTitle,
              editionPeriod: refs.table.editionPeriod,
              pageNo: 5,
              textSha256: "b".repeat(64),
              normStart: 0,
              normEnd: 30,
              origStart: 0,
              origEnd: 30,
              quote: "Credit growth moderated in Q4.",
              highlight: {
                status: "quote_only",
                boxes: [],
                pageWidthPt: 612,
                pageHeightPt: 792,
                rotation: 0,
                reason: "ambiguous_match",
              },
            },
          ],
          estimated: false,
        },
        {
          id: "s3",
          text: "Household debt to GDP remained stable across editions.",
          refs: [
            {
              documentVersionId: refs.third.documentVersionId,
              itemVersionId: refs.third.itemVersionId,
              cellId: `${refs.third.itemVersionId}.r1c1`,
            },
          ],
          estimated: false,
        },
      ],
      withheld: {
        count: 0,
        byReason: { no_evidence: 0, ambiguous_binding: 0, mismatch: 0, source_deleted: 0, ineligible_estimate: 0 },
      },
      coverage: { requested: ["household debt"], found: ["household debt"], missing: [], inaccessible: 0, excludedSuspect: [] },
      exhibitCoverage: { requestedTypes: ["chart", "table"], foundTypes: ["chart", "table"], missingTypes: [], droppedCount: 0 },
    },
  }

  let sseObserved = false
  let completed = false

  return {
    summary,
    queuedTurn,
    completedTurn,
    appendHeaders: [],
    appendBodies: [],
    isSseObserved: () => sseObserved,
    isCompleted: () => completed,
    markSseCompleted: () => {
      sseObserved = true
      completed = true
    },
  }
}

function buildPageResponse(refs: SeededChatRefs, pageNo: 4 | 5): DocumentVersionPage {
  const mapped = pageNo === 4
  return {
    documentId: refs.table.documentId,
    documentVersionId: refs.table.documentVersionId,
    documentTitle: refs.table.documentTitle,
    publisher: refs.table.publisherName,
    editionLabel: refs.table.editionLabel,
    editionPeriod: refs.table.editionPeriod,
    pageNo,
    pageCount: 12,
    widthPt: 612,
    heightPt: 792,
    rotation: 0,
    pageStatus: "ok",
    hasText: true,
    textSha256: (mapped ? "a" : "b").repeat(64),
    pageAssetId: mapped ? "ast_c5_page_4" : "ast_c5_page_5",
    pageImageUrl: mapped ? "/v1/assets/ast_c5_page_4" : "/v1/assets/ast_c5_page_5",
    pdfUrl: `/v1/documents/${refs.table.documentId}/versions/${refs.table.documentVersionId}/pdf#page=${String(pageNo)}`,
    snippet: mapped ? "Household debt arrears stayed low." : "Credit growth moderated in Q4.",
    highlight: mapped
      ? { status: "mapped", boxes: [{ x: 0.1, y: 0.18, w: 0.72, h: 0.05 }], pageWidthPt: 612, pageHeightPt: 792, rotation: 0 }
      : { status: "quote_only", boxes: [], pageWidthPt: 612, pageHeightPt: 792, rotation: 0, reason: "ambiguous_match" },
  }
}

async function discoverSeededRefs(page: Page, baseUrl: string): Promise<SeededChatRefs> {
  const res = await page.request.get(`${baseUrl}/v1/items?limit=100`)
  expect(res.status()).toBe(200)
  const payload = (await res.json()) as BrowseItemsResponse
  const table = payload.data.find((item) => item.kind === "table")
  expect(table).toBeTruthy()
  const sameDocCharts = payload.data.filter(
    (item) => item.kind === "chart" && item.documentId === table?.documentId && item.documentVersionId === table.documentVersionId,
  )
  if (!table || sameDocCharts.length < 2) {
    throw new Error("Expected seeded chart, table, and third same-doc item")
  }
  return { chart: sameDocCharts[0], table, third: sameDocCharts[1] }
}

async function handleConversationsPost(route: Route, pathname: string, state: MockJourneyState): Promise<void> {
  if (pathname === "/v1/conversations") {
    await route.fulfill({ status: 201, contentType: "application/json", json: state.summary })
    return
  }
  if (pathname === `/v1/conversations/${state.summary.id}/turns`) {
    const req = route.request()
    const headers = req.headers()
    state.appendHeaders.push({ accept: headers.accept ?? null, idempotencyKey: headers["idempotency-key"] ?? null })
    const parsedBody: unknown = req.postDataJSON()
    state.appendBodies.push(parsedBody)
    await route.fulfill({ status: 202, contentType: "application/json", json: state.queuedTurn })
    return
  }
  await route.continue()
}

async function handleConversationsGet(route: Route, pathname: string, state: MockJourneyState): Promise<void> {
  if (pathname === `/v1/conversations/${state.summary.id}`) {
    const done = state.isCompleted()
    const detail: ConversationDetail = {
      ...state.summary,
      activeTurnId: done ? null : state.queuedTurn.id,
      turns: [done ? state.completedTurn : state.queuedTurn],
      turnsPage: { hasMore: false, nextCursor: null },
    }
    await route.fulfill({ status: 200, contentType: "application/json", json: detail })
    return
  }
  if (pathname === "/v1/conversations") {
    await route.fulfill({ status: 200, contentType: "application/json", json: { data: [state.summary], page: { nextCursor: null, hasMore: false } } })
    return
  }
  await route.continue()
}

async function handleConversationsRoute(route: Route, state: MockJourneyState): Promise<void> {
  const req = route.request()
  const { pathname } = new URL(req.url())
  if (req.method() === "POST") {
    await handleConversationsPost(route, pathname, state)
    return
  }
  if (req.method() === "GET") {
    await handleConversationsGet(route, pathname, state)
    return
  }
  await route.continue()
}

async function installChatJourneyRoutes(page: Page, refs: SeededChatRefs, state: MockJourneyState): Promise<void> {
  await page.route(
    (url) => url.pathname === "/v1/chat/capabilities",
    (route) => route.fulfill({ status: 200, contentType: "application/json", json: makeRemoteCapabilities() }),
  )
  await page.route(
    (url) => url.pathname === "/v1/conversations" || url.pathname.startsWith("/v1/conversations/"),
    (route) => handleConversationsRoute(route, state),
  )
  await page.route(
    (url) => url.pathname === "/v1/asks/ask_browser_1/events",
    async (route) => {
      state.markSseCompleted()
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: 'id: 1\nevent: ask.searching\ndata: {}\n\nid: 2\nevent: ask.completed\ndata: {"state":"completed"}\n\n',
      })
    },
  )
  await page.route(
    (url) => url.pathname.endsWith("/pages/4") && url.pathname.startsWith("/v1/documents/"),
    (route) => route.fulfill({ status: 200, contentType: "application/json", json: buildPageResponse(refs, 4) }),
  )
  await page.route(
    (url) => url.pathname.endsWith("/pages/5") && url.pathname.startsWith("/v1/documents/"),
    (route) => route.fulfill({ status: 200, contentType: "application/json", json: buildPageResponse(refs, 5) }),
  )
  await page.route(
    (url) => url.pathname.startsWith("/v1/assets/ast_c5_page_"),
    (route) => route.fulfill({ status: 200, contentType: "image/svg+xml", body: PAGE_SVG }),
  )
}

test.describe("C5 Chat browser verification", () => {
  test("real offline server: Library to Chat handoff, unavailable readiness, g c unbound, composer shortcut suppression, mobile drawer, axe and zero gateway attempts", async ({
    page,
    freshRoot,
  }, testInfo) => {
    const server = await freshRoot({ seeds: ["results"] })
    const telemetry = await collect(page, server.url)
    await serveCrop(page)
    await login(page, server.tokenUrl)
    telemetry.reset()

    await page.locator("#results-heading").focus()
    await page.keyboard.press("g")
    await page.keyboard.press("c")
    await expect(page).toHaveURL(`${server.url}/`)

    await page.goto(`${server.url}/library`, { waitUntil: "domcontentloaded" })
    const firstCheckbox = page.locator('input[type="checkbox"]').first()
    await expect(firstCheckbox).toBeVisible()
    await firstCheckbox.check()

    const chatSelectedLink = page.getByRole("link", { name: /Chat with selected/i })
    await expect(chatSelectedLink).toBeVisible()
    await chatSelectedLink.click()

    await expect(page).toHaveURL(/\/chat\?docs=/)
    await expect(page.getByRole("heading", { level: 1, name: CHAT_STRINGS.heading })).toBeVisible()
    await expect(page.getByTestId("chat-selected-source-chip")).toHaveCount(1)
    await expect(page.getByTestId("chat-readiness-blocked")).toBeVisible()
    await expect(page.getByRole("button", { name: CHAT_STRINGS.composer.send, exact: true })).toBeDisabled()

    await expectCleanState(page, "chat-unavailable", { ready: "#chat-heading", telemetry })

    if (testInfo.project.name === "narrow") {
      await page.getByRole("button", { name: new RegExp(CHAT_STRINGS.sidebar.openDrawer) }).click()
      const drawer = page.locator("dialog:modal")
      await expect(drawer).toBeVisible()
      await expect(drawer).toContainText(CHAT_STRINGS.sidebar.retentionNotice)
      await expectCleanState(page, "chat-mobile-drawer", { ready: "dialog:modal", telemetry })
      await page.keyboard.press("Escape")
      await expect(drawer).toHaveCount(0)
    }

    const composer = page.getByLabel(CHAT_STRINGS.composer.label)
    await composer.click()
    await page.keyboard.type("/?gljk")
    await page.keyboard.press("Shift+Enter")
    await page.keyboard.type("line 2")
    await expect(composer).toHaveValue("/?gljk\nline 2")
    await expect(page).toHaveURL(/\/chat\?docs=/)
    await expect(page.getByTestId("shortcut-sheet")).toHaveCount(0)

    expect(await server.control.gatewayRequests()).toEqual({ count: 0, tasks: [] })
  })

  test("interactive Chat journey: disclosure, JSON submit, observer SSE, mapped & quote-only page viewer with exact focus restore, inline chart & table cards, versioned lightbox Back/close/different-item cleanup, and axe", async ({
    page,
    freshRoot,
  }) => {
    const server = await freshRoot({ seeds: ["results"] })
    const telemetry = await collect(page, server.url)
    await serveCrop(page)
    await login(page, server.tokenUrl)
    telemetry.reset()

    const refs = await discoverSeededRefs(page, server.url)
    const state = buildMockJourneyState(refs)
    await installChatJourneyRoutes(page, refs, state)

    await page.goto(`${server.url}/chat?docs=${encodeURIComponent(refs.table.documentId)}`, { waitUntil: "domcontentloaded" })
    await expect(page.getByTestId("chat-remote-disclosure")).toBeVisible()
    await expect(page.getByRole("button", { name: CHAT_STRINGS.composer.send, exact: true })).toBeDisabled()

    await page.getByRole("button", { name: CHAT_STRINGS.disclosure.acknowledgeButton }).click()
    await expect(page.getByTestId("chat-remote-disclosure")).toHaveCount(0)

    const composer = page.getByLabel(CHAT_STRINGS.composer.label)
    await composer.click()
    await page.keyboard.type("Show household debt trends")
    await page.keyboard.press("Shift+Enter")
    await page.keyboard.type("Include chart and table")
    expect(state.appendBodies).toHaveLength(0)
    await page.keyboard.press("Enter")

    await expect(page.getByTestId("chat-exhibit-card")).toHaveCount(2)
    expect(state.isSseObserved()).toBe(true)
    expect(state.appendHeaders[0]?.accept).toContain("application/json")
    expect(state.appendHeaders[0]?.accept).not.toContain("text/event-stream")
    expect(state.appendHeaders[0]?.idempotencyKey).toBeTruthy()
    expect(state.appendBodies[0]).toMatchObject({ expectedDestinationFingerprint: "fp-browser-remote-1" })

    await expectCleanState(page, "chat-answered", { ready: '[data-testid="chat-exhibit-card"]', telemetry })

    const chips = page.getByTestId("chat-citation-chip")
    await expect(chips).toHaveCount(3)

    const chip1 = chips.nth(0)
    await chip1.scrollIntoViewIfNeeded()
    const scrollBeforeViewer = await page.evaluate(() => window.scrollY)
    await chip1.click()
    const pageViewer = page.getByTestId("chat-page-viewer")
    await expect(pageViewer).toBeVisible()
    await expect(pageViewer.getByTestId("chat-highlight-box")).toHaveCount(1)
    await expectCleanState(page, "chat-page-viewer-mapped", { ready: '[data-testid="chat-page-viewer"][open]', telemetry })
    await page.keyboard.press("Escape")
    await expect(pageViewer).toHaveCount(0)
    await expect(chip1).toBeFocused()
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBeforeViewer)

    const chip2 = chips.nth(1)
    await chip2.click()
    await expect(pageViewer).toBeVisible()
    await expect(pageViewer.getByTestId("chat-highlight-box")).toHaveCount(0)
    await expect(pageViewer).toContainText(CHAT_STRINGS.pageViewer.quoteOnlyNote)
    await page.keyboard.press("Escape")
    await expect(pageViewer).toHaveCount(0)
    await expect(chip2).toBeFocused()

    const firstInspect = page.getByTestId("chat-exhibit-card").first().getByRole("button", { name: CHAT_STRINGS.exhibit.inspect, exact: true })
    await firstInspect.click()
    const lightbox = page.locator("dialog.item-lightbox:modal")
    await expect(lightbox).toBeVisible()
    const openedUrl = new URL(page.url())
    expect(openedUrl.searchParams.get("thread")).toBe(state.summary.id)
    expect(openedUrl.searchParams.get("item")).toBe(refs.chart.itemId)
    expect(openedUrl.searchParams.get("version")).toBe(refs.chart.itemVersionId)

    await page.goBack()
    await expect(lightbox).toHaveCount(0)
    const afterBack = new URL(page.url())
    expect(afterBack.searchParams.get("thread")).toBe(state.summary.id)
    expect(afterBack.searchParams.get("item")).toBeNull()
    expect(afterBack.searchParams.get("version")).toBeNull()
    await expect(firstInspect).toBeFocused()

    const chip3 = chips.nth(2)
    await chip3.click()
    await expect(lightbox).toBeVisible()
    const chip3Url = new URL(page.url())
    expect(chip3Url.searchParams.get("thread")).toBe(state.summary.id)
    expect(chip3Url.searchParams.get("item")).toBe(refs.third.itemId)
    expect(chip3Url.searchParams.get("version")).toBe(refs.third.itemVersionId)
    expect(chip3Url.searchParams.get("v")).toBe("page")

    await lightbox.getByRole("button", { name: "Close", exact: true }).click()
    await expect(lightbox).toHaveCount(0)
    const afterChip3Close = new URL(page.url())
    expect(afterChip3Close.searchParams.get("thread")).toBe(state.summary.id)
    expect(afterChip3Close.searchParams.get("item")).toBeNull()
    expect(afterChip3Close.searchParams.get("version")).toBeNull()
    await expect(chip3).toBeFocused()

    await page.goto(
      `${server.url}/chat?thread=${state.summary.id}&item=${encodeURIComponent(refs.chart.itemId)}&version=${encodeURIComponent(refs.chart.itemVersionId)}&v=crop`,
      { waitUntil: "domcontentloaded" },
    )
    await expect(lightbox).toBeVisible()
    await lightbox.getByRole("button", { name: "Close", exact: true }).click()
    await expect(lightbox).toHaveCount(0)
    const afterDirectClose = new URL(page.url())
    expect(afterDirectClose.searchParams.get("thread")).toBe(state.summary.id)
    expect(afterDirectClose.searchParams.get("item")).toBeNull()
    expect(afterDirectClose.searchParams.get("version")).toBeNull()

    await page.goto(`${server.url}/?item=${encodeURIComponent(refs.chart.itemId)}&version=${encodeURIComponent(refs.chart.itemVersionId)}&v=crop`, {
      waitUntil: "domcontentloaded",
    })
    await expect(lightbox).toBeVisible()
    await lightbox.getByRole("button", { name: "Close", exact: true }).click()
    await expect(lightbox).toHaveCount(0)
    expect(new URL(page.url()).searchParams.get("version")).toBeNull()

    const distinctCard = page.locator(`[role="gridcell"]:not([data-item-id="${refs.chart.itemId}"])`).first()
    await expect(distinctCard).toBeVisible()
    await distinctCard.focus()
    await distinctCard.press("Enter")
    await expect(lightbox).toBeVisible()
    const distinctUrl = new URL(page.url())
    expect(distinctUrl.searchParams.get("item")).toBeTruthy()
    expect(distinctUrl.searchParams.get("item")).not.toBe(refs.chart.itemId)
    expect(distinctUrl.searchParams.get("version")).toBeNull()

    expect(await server.control.gatewayRequests()).toEqual({ count: 0, tasks: [] })
  })
})
