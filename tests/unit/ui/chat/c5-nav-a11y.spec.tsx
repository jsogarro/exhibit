import { fireEvent, render, screen, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { ChatCapabilityBar } from "../../../../ui/chat/ChatCapabilityBar"
import { ChatSidebar } from "../../../../ui/chat/ChatSidebar"
import type { ChatCapabilities, ConversationSummary } from "../../../../ui/chat/types"
import { buildSearchString, parseUrlParams } from "../../../../ui/url/params"

function makeUnavailableCapabilities(): ChatCapabilities {
  return {
    ready: false,
    state: "unavailable",
    reason: "Chat routes disabled.",
    routeLocality: "none",
    proof: { planVerified: false, writeVerified: false, tableVersion: "2026-12-31.1" },
    disclosure: {
      destinationKind: "none",
      destinationOrigin: null,
      destinationFingerprint: "fp-none",
      privacyLevel: "local_only",
      sends: ["question", "bounded_context", "permitted_evidence_text_and_metadata"],
      staysLocal: ["source_pdfs", "page_images", "crops"],
      summary: "Unavailable",
    },
    limits: {
      billable: false,
      turnLimitMicros: null,
      threadLimitMicros: null,
      estimatedMaxTurnMicros: 0,
      minAttemptMicros: 0,
      remainingWorkspaceMicros: null,
      remainingPrincipalMicros: null,
    },
    caps: { maxModelCalls: 4, maxRetrievalRounds: 2, maxRetries: 1, timeoutMs: 30_000 },
  }
}

function makeConversation(id: string, title: string): ConversationSummary {
  return {
    id,
    title,
    scopeStatus: "valid",
    scopeFingerprint: `fp-${id}`,
    sources: [
      {
        documentId: "doc_01",
        documentVersionId: "dv_01",
        versionNo: 1,
        title: "Inflation Report 2025",
        locator: "reports/inflation-2025.pdf",
        contentRevision: "rev-1",
        status: "valid",
      },
    ],
    turnCount: 2,
    totalSettledCostMicros: 2_500,
    totalQuarantinedMicros: 0,
    activeTurnId: null,
    createdAt: "2026-12-31T01:00:00.000Z",
    updatedAt: "2026-12-31T01:05:00.000Z",
  }
}

describe("C5 navigation and accessibility", () => {
  it("builds canonical Search locally URLs via buildSearchString for spaces, plus signs, ampersands, and blank drafts", () => {
    const cases = [
      { draft: "  housing prices  ", expectedQuery: "housing prices", expectedHref: "/?q=housing+prices" },
      { draft: "CPI + PCE", expectedQuery: "CPI + PCE", expectedHref: "/?q=CPI+%2B+PCE" },
      { draft: "oil & gas", expectedQuery: "oil & gas", expectedHref: "/?q=oil+%26+gas" },
      { draft: "rates + CPI & GDP", expectedQuery: "rates + CPI & GDP", expectedHref: "/?q=rates+%2B+CPI+%26+GDP" },
    ] as const

    for (const sample of cases) {
      const { unmount } = render(
        <ChatCapabilityBar
          capabilities={makeUnavailableCapabilities()}
          acknowledgedFingerprint={null}
          draftQuestion={sample.draft}
          threadSettledCostMicros={0}
          onAcknowledgeDestination={vi.fn()}
        />,
      )
      const link = screen.getByRole("link", { name: "Search locally" })
      const href = link.getAttribute("href") ?? ""
      expect(href).toBe(sample.expectedHref)
      expect(href).toBe(`/?${buildSearchString({ q: sample.expectedQuery })}`)
      const parsed = parseUrlParams(new URL(href, "http://localhost").searchParams)
      expect(parsed.q).toBe(sample.expectedQuery)
      unmount()
    }

    render(
      <ChatCapabilityBar
        capabilities={makeUnavailableCapabilities()}
        acknowledgedFingerprint={null}
        draftQuestion="   "
        threadSettledCostMicros={0}
        onAcknowledgeDestination={vi.fn()}
      />,
    )
    expect(screen.getByRole("link", { name: "Search locally" }).getAttribute("href")).toBe("/")
  })

  it("keeps conversation navigation buttons distinct from destructive controls while preserving title context via aria-describedby", () => {
    const onSelectThread = vi.fn()
    const onDeleteThread = vi.fn()

    render(
      <ChatSidebar
        conversations={[makeConversation("cnv_1", "Long thread"), makeConversation("cnv_2", "Quick thread")]}
        activeThreadId="cnv_1"
        hasMore={false}
        loadingMore={false}
        drawerOpen={false}
        onCloseDrawer={vi.fn()}
        onNewChat={vi.fn()}
        onSelectThread={onSelectThread}
        onDeleteThread={onDeleteThread}
        onLoadMore={vi.fn()}
      />,
    )

    const nav = screen.getByRole("navigation", { name: "Conversations" })
    const longThreadBtn = within(nav).getByRole("button", { name: /Long thread/i })
    const quickThreadBtn = within(nav).getByRole("button", { name: /Quick thread/i })

    fireEvent.click(quickThreadBtn)
    expect(onSelectThread).toHaveBeenCalledWith("cnv_2")

    const longRow = longThreadBtn.closest("li")
    expect(longRow).toBeTruthy()
    if (!longRow) return

    const deleteBtn = within(longRow).getByRole("button", { name: "Delete conversation" })
    const deleteDescId = deleteBtn.getAttribute("aria-describedby")
    expect(deleteDescId).toBeTruthy()
    const titleEl = deleteDescId ? document.getElementById(deleteDescId) : null
    expect(titleEl?.textContent).toBe("Long thread")

    fireEvent.click(deleteBtn)
    const confirmBtn = within(longRow).getByRole("button", { name: "Confirm delete" })
    const cancelBtn = within(longRow).getByRole("button", { name: "Cancel" })
    expect(confirmBtn.getAttribute("aria-describedby")).toBe(deleteDescId)
    expect(cancelBtn.getAttribute("aria-describedby")).toBe(deleteDescId)

    fireEvent.click(cancelBtn)
    expect(within(longRow).getByRole("button", { name: "Delete conversation" })).toBeTruthy()
    expect(onDeleteThread).not.toHaveBeenCalled()

    fireEvent.click(within(longRow).getByRole("button", { name: "Delete conversation" }))
    fireEvent.click(within(longRow).getByRole("button", { name: "Confirm delete" }))
    expect(onDeleteThread).toHaveBeenCalledWith("cnv_1")
  })
})
