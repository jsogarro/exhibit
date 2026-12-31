"use client"

import { ProblemMessage } from "../problems/ProblemMessage"
import { SOURCES_STRINGS } from "../strings/sources"
import { DocumentList } from "./DocumentList"
import { DropZone } from "./DropZone"
import { UploadRow } from "./UploadRow"
import { useSourcesController } from "./useSourcesController"
import { WatchFolderForm } from "./WatchFolderForm"

export function SourcesPageClient() {
  const ctrl = useSourcesController()

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h1 tabIndex={-1} className="m-0 text-xl font-semibold text-ink focus:outline-none">
          {SOURCES_STRINGS.heading}
        </h1>
        <p className="m-0 text-sm text-muted">{SOURCES_STRINGS.subtitle}</p>
      </header>

      {ctrl.pageProblem ? <ProblemMessage problem={ctrl.pageProblem} blocking /> : null}
      <DropZone onFilesSelected={ctrl.handleFilesSelected} />

      {ctrl.uploads.length > 0 ? (
        <section aria-labelledby="current-uploads-heading" className="flex flex-col gap-2">
          <h2 id="current-uploads-heading" className="m-0 text-base font-semibold text-ink">
            {SOURCES_STRINGS.upload.sectionHeading}
          </h2>
          <ul data-testid="upload-list" className="m-0 flex list-none flex-col gap-2 p-0">
            {ctrl.uploads.map((item) => (
              <UploadRow
                key={item.key}
                item={item}
                onRemove={ctrl.removeUpload}
                onRetryComplete={ctrl.handleRetryComplete}
              />
            ))}
          </ul>
        </section>
      ) : null}

      <DocumentList
        documents={ctrl.documents}
        loading={ctrl.loading}
        liveByDoc={ctrl.liveByDoc}
        failureDetailByDoc={ctrl.failureDetailByDoc}
        expandedDocId={ctrl.expandedDocId}
        versionsByDoc={ctrl.versionsByDoc}
        loadingVersionsDocId={ctrl.loadingVersionsDocId}
        busyDocId={ctrl.busyDocId}
        handlers={ctrl.handlers}
      />

      <WatchFolderForm
        sources={ctrl.sources}
        syncingIds={ctrl.syncingSourceIds}
        onCreate={ctrl.handleCreateFolder}
        onSync={ctrl.handleSyncFolder}
        onRemove={ctrl.handleRemoveFolder}
      />
    </div>
  )
}
