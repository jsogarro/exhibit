"use client"

import { useMemo, useState } from "react"

import { ApiClientError } from "../api/client"
import type { DocumentSummary } from "../documents/api"
import { useToast, type ToastContextValue } from "../primitives/Toast"
import { SOURCES_STRINGS } from "../strings/sources"
import {
  cancelDocumentVersion,
  createFolderSource,
  deleteFolderSource,
  listDocumentVersions,
  reapproveDocumentVersion,
  retryDocumentVersion,
  startDocumentVersion,
  syncFolderSource,
} from "./api"
import type { DocumentListHandlers } from "./DocumentList"
import { buildJobBindings, extractJobFailureDetail } from "./job-tracking-helpers"
import { useLiveJobTracking } from "./useLiveJobTracking"
import {
  readDocParam,
  useSourcesData,
  useUploadQueue,
  waitForSyncAndPreflight,
  writeDocParam,
} from "./useSourcesData"

function focusAfterRemoval(remaining: readonly DocumentSummary[], removedIdx: number): void {
  const nextDoc = remaining.at(removedIdx) ?? remaining.at(removedIdx - 1)
  queueMicrotask(() => {
    const nextBtn = nextDoc ? document.querySelector<HTMLElement>(`[data-doc-toggle="${nextDoc.id}"]`) : null
    if (nextBtn) nextBtn.focus()
    else document.getElementById("sources-documents-heading")?.focus()
  })
}

function buildVersionActionHandlers(params: {
  readonly runAction: (doc: DocumentSummary, vid: string | undefined, fn: (v: string) => Promise<void>) => Promise<void>
  readonly bindJob: (docId: string, jobId: string) => void
  readonly toast: ToastContextValue
}) {
  const { runAction, bindJob, toast } = params
  return {
    onStart: (doc: DocumentSummary) => {
      void runAction(doc, undefined, async (vid) => {
        bindJob(doc.id, (await startDocumentVersion(doc.id, vid)).jobId)
        toast.announce(SOURCES_STRINGS.documents.startQueued)
      })
    },
    onReapprove: (doc: DocumentSummary, budgetMicros: number) => {
      void runAction(doc, undefined, async (vid) => {
        bindJob(doc.id, (await reapproveDocumentVersion({ documentId: doc.id, versionId: vid, budgetMicros })).jobId)
        toast.announce(SOURCES_STRINGS.documents.reapproved)
      })
    },
    onRetry: (doc: DocumentSummary) => {
      void runAction(doc, undefined, async (vid) => {
        bindJob(doc.id, (await retryDocumentVersion({ documentId: doc.id, versionId: vid })).jobId)
        toast.announce(SOURCES_STRINGS.documents.rereadStarted)
      })
    },
    onReread: (doc: DocumentSummary, vid?: string) => {
      void runAction(doc, vid, async (versionId) => {
        bindJob(doc.id, (await retryDocumentVersion({ documentId: doc.id, versionId })).jobId)
        toast.announce(SOURCES_STRINGS.documents.rereadStarted)
      })
    },
    onRetryPage: (doc: DocumentSummary, page: number, vid?: string) => {
      void runAction(doc, vid, async (versionId) => {
        bindJob(doc.id, (await retryDocumentVersion({ documentId: doc.id, versionId, pages: [page] })).jobId)
        toast.announce(`${SOURCES_STRINGS.documents.retryPageStarted} ${String(page)}.`)
      })
    },
    onCancel: (doc: DocumentSummary, vid?: string) => {
      void runAction(doc, vid, async (versionId) => {
        await cancelDocumentVersion(doc.id, versionId)
        toast.announce(SOURCES_STRINGS.documents.canceledNotice)
      })
    },
  }
}

function buildDocumentHandlers(params: {
  readonly data: ReturnType<typeof useSourcesData>
  readonly expandedDocId: string | null
  readonly setExpandedDocId: (id: string | null) => void
  readonly runAction: (doc: DocumentSummary, vid: string | undefined, fn: (v: string) => Promise<void>) => Promise<void>
  readonly bindJob: (docId: string, jobId: string) => void
  readonly toast: ToastContextValue
}): DocumentListHandlers {
  const { data, expandedDocId, setExpandedDocId } = params
  return {
    ...buildVersionActionHandlers(params),
    onToggleExpand: (docId) => {
      const next = expandedDocId === docId ? null : docId
      setExpandedDocId(next)
      writeDocParam(next)
      if (next) void data.loadVersions(next)
    },
    onDocumentUpdated: (updated) => { data.setDocuments((prev) => prev.map((d) => (d.id === updated.id ? updated : d))) },
    onDocumentTrashed: (docId) => {
      const idx = data.documents.findIndex((d) => d.id === docId)
      const remaining = data.documents.filter((d) => d.id !== docId)
      data.setDocuments(remaining)
      if (expandedDocId === docId) {
        setExpandedDocId(null)
        writeDocParam(null)
      }
      focusAfterRemoval(remaining, idx)
    },
    onDocumentRestored: () => { void data.refreshAll() },
  }
}

function useDocumentActions(
  data: ReturnType<typeof useSourcesData>,
  bindJob: (docId: string, jobId: string) => void,
) {
  const toast = useToast()
  const [expandedDocId, setExpandedDocId] = useState<string | null>(() => readDocParam())
  const [busyDocId, setBusyDocId] = useState<string | null>(null)

  const runAction = async (doc: DocumentSummary, vid: string | undefined, fn: (v: string) => Promise<void>): Promise<void> => {
    setBusyDocId(doc.id)
    data.setPageProblem(null)
    try {
      let versionId = vid ?? null
      if (!versionId) {
        const fetched = await listDocumentVersions(doc.id)
        data.setVersionsByDoc((prev) => ({ ...prev, [doc.id]: fetched }))
        versionId = fetched[0]?.id ?? doc.publishedVersionId
      }
      if (!versionId) return
      await fn(versionId)
      await data.refreshAll()
      if (expandedDocId === doc.id) await data.loadVersions(doc.id)
    } catch (err) {
      if (err instanceof ApiClientError) data.setPageProblem(err)
    } finally {
      setBusyDocId(null)
    }
  }

  const handlers = buildDocumentHandlers({ data, expandedDocId, setExpandedDocId, runAction, bindJob, toast })
  return { expandedDocId, busyDocId, handlers }
}

function useFolderActions(data: ReturnType<typeof useSourcesData>) {
  const toast = useToast()
  const [syncingSourceIds, setSyncingSourceIds] = useState<ReadonlySet<string>>(new Set())

  const handleSyncFolder = async (sourceId: string): Promise<void> => {
    setSyncingSourceIds((prev) => new Set(prev).add(sourceId))
    try {
      const res = await syncFolderSource(sourceId)
      await waitForSyncAndPreflight(res.jobId)
      await data.refreshAll()
      toast.announce(SOURCES_STRINGS.watchFolder.syncedNotice)
    } catch (err) {
      if (err instanceof ApiClientError) data.setPageProblem(err)
    } finally {
      setSyncingSourceIds((prev) => {
        const next = new Set(prev)
        next.delete(sourceId)
        return next
      })
    }
  }

  const handleCreateFolder = async (input: { readonly name: string; readonly rootPath: string }): Promise<void> => {
    const created = await createFolderSource(input)
    data.setSources((prev) => [...prev, created])
  }

  const handleRemoveFolder = async (sourceId: string): Promise<void> => {
    await deleteFolderSource(sourceId)
    data.setSources((prev) => prev.filter((s) => s.id !== sourceId))
  }

  return { syncingSourceIds, handleSyncFolder, handleCreateFolder, handleRemoveFolder }
}

export function useSourcesController() {
  const data = useSourcesData()
  const [clientJobByDoc, setClientJobByDoc] = useState<Readonly<Record<string, string>>>({})
  const bindJob = (docId: string, jobId: string): void => {
    setClientJobByDoc((prev) => ({ ...prev, [docId]: jobId }))
  }
  const uploadQueue = useUploadQueue(data.refreshAll)
  const docActions = useDocumentActions(data, bindJob)
  const folderActions = useFolderActions(data)

  const jobBindings = useMemo(
    () => buildJobBindings(data.documents, data.recentJobs, clientJobByDoc),
    [data.documents, data.recentJobs, clientJobByDoc],
  )
  const failureDetailByDoc = useMemo(() => {
    const map: Record<string, string | undefined> = {}
    for (const doc of data.documents) {
      if (doc.displayState === "failed") {
        map[doc.id] = extractJobFailureDetail(data.recentJobs, doc.id)
      }
    }
    return map
  }, [data.documents, data.recentJobs])

  const liveByDoc = useLiveJobTracking({
    documents: data.documents,
    bindings: jobBindings,
    onJobFinished: () => { void data.refreshAll() },
  })

  return { ...data, ...uploadQueue, ...docActions, ...folderActions, liveByDoc, failureDetailByDoc }
}
