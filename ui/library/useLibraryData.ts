"use client"

import { useCallback, useEffect, useState } from "react"

import { ApiClientError, type ApiClient, type ParsedProblem } from "../api/client"
import { listLibraryDocuments, type DocumentSummary } from "../documents/api"
import {
  listDocumentVersions,
  listRecentJobs,
  type DocumentVersionSummary,
  type JobSummaryView,
} from "../sources/api"
import { LIBRARY_STRINGS } from "../strings/library"

export interface LibrarySnapshot {
  readonly active: readonly DocumentSummary[]
  readonly trash: readonly DocumentSummary[]
  readonly jobs: readonly JobSummaryView[]
}

async function fetchLibrarySnapshot(client: ApiClient): Promise<LibrarySnapshot> {
  const jobs = await listRecentJobs(client).catch(() => [] as readonly JobSummaryView[])
  const [active, trash] = await Promise.all([
    listLibraryDocuments({ trash: false }, client),
    listLibraryDocuments({ trash: true }, client),
  ])
  return { active, trash, jobs }
}

function useInitialLibraryLoad(params: {
  readonly client: ApiClient
  readonly applySnapshot: (snap: LibrarySnapshot) => void
  readonly onProblem: (problem: ParsedProblem) => void
  readonly onDone: () => void
}): void {
  const { client, applySnapshot, onProblem, onDone } = params
  useEffect(() => {
    document.title = LIBRARY_STRINGS.pageTitle
    let active = true
    void fetchLibrarySnapshot(client).then(
      (snap) => { if (active) applySnapshot(snap) },
      (err: unknown) => {
        if (!active) return
        if (err instanceof ApiClientError) onProblem(err)
        onDone()
      },
    )
    return () => { active = false }
  }, [applySnapshot, client, onProblem, onDone])
}

export function useLibraryData(client: ApiClient) {
  const [activeDocuments, setActiveDocuments] = useState<readonly DocumentSummary[]>([])
  const [trashedDocuments, setTrashedDocuments] = useState<readonly DocumentSummary[]>([])
  const [recentJobs, setRecentJobs] = useState<readonly JobSummaryView[]>([])
  const [versionsByDoc, setVersionsByDoc] = useState<Readonly<Record<string, readonly DocumentVersionSummary[] | undefined>>>({})
  const [loadingVersionsDocId, setLoadingVersionsDocId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [pageProblem, setPageProblem] = useState<ParsedProblem | null>(null)

  const applySnapshot = useCallback((snap: LibrarySnapshot) => {
    setActiveDocuments(snap.active)
    setTrashedDocuments(snap.trash)
    setRecentJobs(snap.jobs)
    setPageProblem(null)
    setLoading(false)
  }, [])
  const finishLoading = useCallback(() => { setLoading(false) }, [])
  const refreshAll = useCallback(async () => {
    try { applySnapshot(await fetchLibrarySnapshot(client)) }
    catch (err) {
      if (err instanceof ApiClientError) setPageProblem(err)
      setLoading(false)
    }
  }, [applySnapshot, client])
  const loadVersions = useCallback(async (docId: string) => {
    setLoadingVersionsDocId(docId)
    try {
      const list = await listDocumentVersions(docId, client)
      setVersionsByDoc((prev) => ({ ...prev, [docId]: list }))
    } catch (err) {
      if (err instanceof ApiClientError) setPageProblem(err)
    } finally {
      setLoadingVersionsDocId((curr) => (curr === docId ? null : curr))
    }
  }, [client])

  useInitialLibraryLoad({ client, applySnapshot, onProblem: setPageProblem, onDone: finishLoading })

  return {
    activeDocuments, setActiveDocuments, trashedDocuments, recentJobs, versionsByDoc,
    setVersionsByDoc, loadingVersionsDocId, loading, pageProblem, setPageProblem,
    refreshAll, loadVersions,
  }
}
