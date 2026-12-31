"use client"

import { useCallback, useMemo, useState } from "react"

import { ApiClientError, apiClient, type ApiClient, type ParsedProblem } from "../api/client"
import { restoreDocument, type DocumentSummary } from "../documents/api"
import { useToast, type ToastContextValue } from "../primitives/Toast"
import {
  cancelDocumentVersion,
  listDocumentVersions,
  reapproveDocumentVersion,
  retryDocumentVersion,
  startDocumentVersion,
} from "../sources/api"
import { buildJobBindings, extractJobFailureDetail } from "../sources/job-tracking-helpers"
import { useLiveJobTracking } from "../sources/useLiveJobTracking"
import { SOURCES_STRINGS } from "../strings/sources"
import { useLibraryData } from "./useLibraryData"

export type LibraryTab = "active" | "trash"

export interface RestoreFailure {
  readonly documentId: string
  readonly problem: ParsedProblem
}

export interface LibraryActionHandlers {
  readonly onToggleExpand: (docId: string) => void
  readonly onStart: (doc: DocumentSummary) => void
  readonly onReapprove: (doc: DocumentSummary, budgetMicros: number) => void
  readonly onRetry: (doc: DocumentSummary) => void
  readonly onReread: (doc: DocumentSummary, versionId?: string) => void
  readonly onRetryPage: (doc: DocumentSummary, page: number, versionId?: string) => void
  readonly onCancel: (doc: DocumentSummary, versionId?: string) => void
  readonly onDocumentUpdated: (updated: DocumentSummary) => void
  readonly onDocumentTrashed: (docId: string) => void
  readonly onDocumentRestored: () => void
}

function readInitialTab(initialTab?: LibraryTab): LibraryTab {
  if (initialTab) return initialTab
  if (typeof window === "undefined") return "active"
  return new URLSearchParams(window.location.search).get("tab") === "trash" ? "trash" : "active"
}

function writeTabParam(tab: LibraryTab): void {
  if (typeof window === "undefined") return
  const url = new URL(window.location.href)
  if (tab === "trash") url.searchParams.set("tab", "trash")
  else url.searchParams.delete("tab")
  window.history.replaceState(null, "", url.pathname + url.search)
}

function focusHeading(id: string): void {
  queueMicrotask(() => {
    document.getElementById(id)?.focus()
  })
}

function createVersionHandlers(params: {
  readonly client: ApiClient
  readonly runVersionAction: (
    doc: DocumentSummary,
    vid: string | undefined,
    fn: (versionId: string) => Promise<void>,
  ) => Promise<void>
  readonly bindJob: (docId: string, jobId: string) => void
  readonly toast: ToastContextValue
}) {
  const { client, runVersionAction, bindJob, toast } = params
  return {
    onStart: (doc: DocumentSummary) => {
      void runVersionAction(doc, undefined, async (vid) => {
        bindJob(doc.id, (await startDocumentVersion(doc.id, vid, client)).jobId)
        toast.announce(SOURCES_STRINGS.documents.startQueued)
      })
    },
    onReapprove: (doc: DocumentSummary, budgetMicros: number) => {
      void runVersionAction(doc, undefined, async (vid) => {
        bindJob(doc.id, (await reapproveDocumentVersion({ documentId: doc.id, versionId: vid, budgetMicros }, client)).jobId)
        toast.announce(SOURCES_STRINGS.documents.reapproved)
      })
    },
    onRetry: (doc: DocumentSummary) => {
      void runVersionAction(doc, undefined, async (vid) => {
        bindJob(doc.id, (await retryDocumentVersion({ documentId: doc.id, versionId: vid }, client)).jobId)
        toast.announce(SOURCES_STRINGS.documents.rereadStarted)
      })
    },
    onReread: (doc: DocumentSummary, vid?: string) => {
      void runVersionAction(doc, vid, async (versionId) => {
        bindJob(doc.id, (await retryDocumentVersion({ documentId: doc.id, versionId }, client)).jobId)
        toast.announce(SOURCES_STRINGS.documents.rereadStarted)
      })
    },
    onRetryPage: (doc: DocumentSummary, page: number, vid?: string) => {
      void runVersionAction(doc, vid, async (versionId) => {
        bindJob(doc.id, (await retryDocumentVersion({ documentId: doc.id, versionId, pages: [page] }, client)).jobId)
        toast.announce(`${SOURCES_STRINGS.documents.retryPageStarted} ${String(page)}.`)
      })
    },
    onCancel: (doc: DocumentSummary, vid?: string) => {
      void runVersionAction(doc, vid, async (versionId) => {
        await cancelDocumentVersion(doc.id, versionId, client)
        toast.announce(SOURCES_STRINGS.documents.canceledNotice)
      })
    },
  }
}

async function resolveTargetVersionId(params: {
  readonly client: ApiClient
  readonly data: ReturnType<typeof useLibraryData>
  readonly doc: DocumentSummary
  readonly vid: string | undefined
}): Promise<string | null> {
  if (params.vid) return params.vid
  const fetched = await listDocumentVersions(params.doc.id, params.client)
  params.data.setVersionsByDoc((prev) => ({ ...prev, [params.doc.id]: fetched }))
  return fetched[0]?.id ?? params.doc.publishedVersionId
}

function useLibraryDocumentActions(params: {
  readonly client: ApiClient
  readonly data: ReturnType<typeof useLibraryData>
  readonly bindJob: (docId: string, jobId: string) => void
  readonly toast: ToastContextValue
}) {
  const { client, data, bindJob, toast } = params
  const [expandedDocId, setExpandedDocId] = useState<string | null>(null)
  const [busyDocId, setBusyDocId] = useState<string | null>(null)

  const runVersionAction = async (
    doc: DocumentSummary,
    vid: string | undefined,
    fn: (versionId: string) => Promise<void>,
  ): Promise<void> => {
    setBusyDocId(doc.id)
    data.setPageProblem(null)
    try {
      const versionId = await resolveTargetVersionId({ client, data, doc, vid })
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

  const handlers: LibraryActionHandlers = {
    ...createVersionHandlers({ client, runVersionAction, bindJob, toast }),
    onToggleExpand: (docId) => {
      const next = expandedDocId === docId ? null : docId
      setExpandedDocId(next)
      if (next) void data.loadVersions(next)
    },
    onDocumentUpdated: (updated) => { data.setActiveDocuments((prev) => prev.map((d) => (d.id === updated.id ? updated : d))) },
    onDocumentTrashed: (docId) => {
      if (expandedDocId === docId) setExpandedDocId(null)
      void data.refreshAll()
      focusHeading("library-heading")
    },
    onDocumentRestored: () => { void data.refreshAll() },
  }

  return { expandedDocId, busyDocId, handlers }
}

function useTrashRestoreAction(
  client: ApiClient,
  refreshAll: () => Promise<void>,
  toast: ToastContextValue,
) {
  const [restoringDocId, setRestoringDocId] = useState<string | null>(null)
  const [restoreFailure, setRestoreFailure] = useState<RestoreFailure | null>(null)

  const handleRestoreFromTrash = async (docId: string): Promise<void> => {
    setRestoringDocId(docId)
    setRestoreFailure(null)
    try {
      await restoreDocument(docId, client)
      toast.announce(SOURCES_STRINGS.documents.restoredNotice)
      await refreshAll()
    } catch (err) {
      if (err instanceof ApiClientError) setRestoreFailure({ documentId: docId, problem: err })
    } finally {
      setRestoringDocId(null)
    }
  }

  return { restoringDocId, restoreFailure, setRestoreFailure, handleRestoreFromTrash }
}

export function useLibraryController(options: { readonly client?: ApiClient; readonly initialTab?: LibraryTab } = {}) {
  const client = options.client ?? apiClient
  const toast = useToast()
  const data = useLibraryData(client)
  const [activeTab, setActiveTab] = useState<LibraryTab>(() => readInitialTab(options.initialTab))
  const [clientJobByDoc, setClientJobByDoc] = useState<Readonly<Record<string, string>>>({})
  const bindJob = useCallback((docId: string, jobId: string): void => {
    setClientJobByDoc((prev) => ({ ...prev, [docId]: jobId }))
  }, [])

  const docActions = useLibraryDocumentActions({ client, data, bindJob, toast })
  const trashActions = useTrashRestoreAction(client, data.refreshAll, toast)

  const switchTab = useCallback((next: LibraryTab): void => {
    setActiveTab(next)
    writeTabParam(next)
    if (next === "active") trashActions.setRestoreFailure(null)
  }, [trashActions])

  const jobBindings = useMemo(
    () => buildJobBindings(data.activeDocuments, data.recentJobs, clientJobByDoc),
    [data.activeDocuments, data.recentJobs, clientJobByDoc],
  )
  const failureDetailByDoc = useMemo(() => {
    const map: Record<string, string | undefined> = {}
    for (const doc of data.activeDocuments) {
      if (doc.displayState === "failed") map[doc.id] = extractJobFailureDetail(data.recentJobs, doc.id)
    }
    return map
  }, [data.activeDocuments, data.recentJobs])

  const liveByDoc = useLiveJobTracking({
    documents: data.activeDocuments,
    bindings: jobBindings,
    onJobFinished: () => { void data.refreshAll() },
  })
  const totalItemCount = useMemo(
    () => data.activeDocuments.reduce((sum, doc) => sum + doc.itemCount, 0),
    [data.activeDocuments],
  )

  return {
    client, ...data, ...docActions, ...trashActions,
    activeTab, switchTab, liveByDoc, failureDetailByDoc, totalItemCount,
  }
}
