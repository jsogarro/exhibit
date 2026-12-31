"use client"

import type { ApiClient } from "../api/client"
import { Tabs, type TabItem } from "../primitives/Tabs"
import { ProblemMessage } from "../problems/ProblemMessage"
import { LIBRARY_STRINGS } from "../strings/library"
import { formatActiveDocumentsCount, formatItemCount, formatTrashCount } from "./format"
import { LibraryActiveList } from "./LibraryActiveList"
import { LibraryTrashList } from "./LibraryTrashList"
import { useLibraryController, type LibraryTab } from "./useLibraryController"

export interface LibraryPageClientProps {
  readonly client?: ApiClient
  readonly initialTab?: LibraryTab
}

export function LibraryPageClient({ client, initialTab }: LibraryPageClientProps) {
  const ctrl = useLibraryController({ client, initialTab })

  const tabs: readonly TabItem[] = [
    {
      id: "active",
      label: `${LIBRARY_STRINGS.activeTab} (${String(ctrl.activeDocuments.length)})`,
      content: (
        <LibraryActiveList
          documents={ctrl.activeDocuments}
          loading={ctrl.loading}
          trashedCount={ctrl.trashedDocuments.length}
          client={ctrl.client}
          liveByDoc={ctrl.liveByDoc}
          failureDetailByDoc={ctrl.failureDetailByDoc}
          expandedDocId={ctrl.expandedDocId}
          versionsByDoc={ctrl.versionsByDoc}
          loadingVersionsDocId={ctrl.loadingVersionsDocId}
          busyDocId={ctrl.busyDocId}
          handlers={ctrl.handlers}
          onOpenTrash={() => { ctrl.switchTab("trash") }}
        />
      ),
    },
    {
      id: "trash",
      label: `${LIBRARY_STRINGS.trashTab} (${String(ctrl.trashedDocuments.length)})`,
      content: (
        <LibraryTrashList
          documents={ctrl.trashedDocuments}
          loading={ctrl.loading}
          restoringDocId={ctrl.restoringDocId}
          restoreFailure={ctrl.restoreFailure}
          onRestore={(docId) => { void ctrl.handleRestoreFromTrash(docId) }}
          onReturnToActive={() => { ctrl.switchTab("active") }}
          onRefresh={() => { void ctrl.refreshAll() }}
        />
      ),
    },
  ]

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h1 id="library-heading" tabIndex={-1} className="m-0 text-xl font-semibold text-ink focus:outline-none">
          {LIBRARY_STRINGS.heading}
        </h1>
        <p className="m-0 text-sm text-muted">{LIBRARY_STRINGS.subtitle}</p>
        <p data-testid="library-counts" className="m-0 mt-1 text-sm tabular-nums text-ink-2">
          {formatActiveDocumentsCount(ctrl.activeDocuments.length)} · {formatItemCount(ctrl.totalItemCount)} ·{" "}
          {formatTrashCount(ctrl.trashedDocuments.length)}
        </p>
      </header>

      {ctrl.pageProblem ? (
        <ProblemMessage problem={ctrl.pageProblem} blocking onAction={() => { void ctrl.refreshAll() }} />
      ) : null}

      <Tabs
        label={LIBRARY_STRINGS.tabsLabel}
        tabs={tabs}
        activeId={ctrl.activeTab}
        onChange={(id) => { ctrl.switchTab(id === "trash" ? "trash" : "active") }}
      />
    </div>
  )
}
