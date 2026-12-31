"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { ApiClientError, type ParsedProblem } from "../api/client"
import type { DocumentSummary } from "../documents/api"
import { TERMINAL_JOB_STATES } from "../sse"
import { SOURCES_STRINGS } from "../strings/sources"
import {
  fetchJob,
  listDocuments,
  listDocumentVersions,
  listFolderSources,
  listRecentJobs,
  type DocumentVersionSummary,
  type FolderSourceView,
  type JobSummaryView,
} from "./api"
import { completeUploadWithKey, uploadFileBatch } from "./upload"
import type { UploadRowItem } from "./UploadRow"

export function readDocParam(): string | null {
  if (typeof window === "undefined") return null
  return new URLSearchParams(window.location.search).get("doc")
}

export function writeDocParam(docId: string | null): void {
  if (typeof window === "undefined") return
  const url = new URL(window.location.href)
  if (docId) url.searchParams.set("doc", docId)
  else url.searchParams.delete("doc")
  window.history.replaceState(null, "", url.pathname + url.search)
}

export async function waitForSyncAndPreflight(jobId: string): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    const job = await fetchJob(jobId)
    if (TERMINAL_JOB_STATES.has(job.state)) break
    await new Promise((resolve) => { setTimeout(resolve, 150) })
  }
  for (let i = 0; i < 20; i += 1) {
    const jobs = await listRecentJobs()
    if (!jobs.some((j) => j.type === "ingest.preflight" && (j.state === "queued" || j.state === "leased"))) break
    await new Promise((resolve) => { setTimeout(resolve, 150) })
  }
}

interface SourcesSnapshot {
  readonly docs: readonly DocumentSummary[]
  readonly srcs: readonly FolderSourceView[]
  readonly jobs: readonly JobSummaryView[]
}

async function fetchSourcesSnapshot(): Promise<SourcesSnapshot> {
  const jobs = await listRecentJobs()
  const [docs, srcs] = await Promise.all([listDocuments(), listFolderSources()])
  return { docs, srcs, jobs }
}

function useInitialSourcesLoad(params: {
  readonly applySnapshot: (snap: SourcesSnapshot) => void
  readonly loadVersions: (docId: string) => Promise<void>
  readonly onError: (problem: ParsedProblem) => void
  readonly onDone: () => void
}): void {
  const { applySnapshot, loadVersions, onError, onDone } = params
  useEffect(() => {
    document.title = SOURCES_STRINGS.pageTitle
    let active = true
    const initialDocId = readDocParam()
    void fetchSourcesSnapshot().then(
      (snap) => {
        if (!active) return
        applySnapshot(snap)
        if (initialDocId) void loadVersions(initialDocId)
      },
      (err: unknown) => {
        if (!active) return
        if (err instanceof ApiClientError) onError(err)
        onDone()
      },
    )
    return () => { active = false }
  }, [applySnapshot, loadVersions, onError, onDone])
}

export function useSourcesData() {
  const [documents, setDocuments] = useState<readonly DocumentSummary[]>([])
  const [sources, setSources] = useState<readonly FolderSourceView[]>([])
  const [recentJobs, setRecentJobs] = useState<readonly JobSummaryView[]>([])
  const [versionsByDoc, setVersionsByDoc] = useState<Readonly<Record<string, readonly DocumentVersionSummary[] | undefined>>>({})
  const [loadingVersionsDocId, setLoadingVersionsDocId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [pageProblem, setPageProblem] = useState<ParsedProblem | null>(null)

  const applySnapshot = useCallback((snap: SourcesSnapshot) => {
    setDocuments(snap.docs)
    setSources(snap.srcs)
    setRecentJobs(snap.jobs)
    setPageProblem(null)
    setLoading(false)
  }, [])

  const finishLoading = useCallback(() => { setLoading(false) }, [])

  const refreshAll = useCallback(async () => {
    try { applySnapshot(await fetchSourcesSnapshot()) }
    catch (err) {
      if (err instanceof ApiClientError) setPageProblem(err)
      setLoading(false)
    }
  }, [applySnapshot])

  const loadVersions = useCallback(async (docId: string) => {
    setLoadingVersionsDocId(docId)
    try {
      const list = await listDocumentVersions(docId)
      setVersionsByDoc((prev) => ({ ...prev, [docId]: list }))
    } catch (err) {
      if (err instanceof ApiClientError) setPageProblem(err)
    } finally {
      setLoadingVersionsDocId((curr) => (curr === docId ? null : curr))
    }
  }, [])

  useInitialSourcesLoad({ applySnapshot, loadVersions, onError: setPageProblem, onDone: finishLoading })

  return {
    documents, setDocuments, sources, setSources, recentJobs, versionsByDoc,
    setVersionsByDoc, loadingVersionsDocId, loading, pageProblem, setPageProblem,
    refreshAll, loadVersions,
  }
}

export async function waitForPreflightJobs(jobIds: readonly string[]): Promise<void> {
  const pending = new Set(jobIds.filter((id) => id.length > 0))
  for (let i = 0; i < 40 && pending.size > 0; i += 1) {
    for (const jobId of Array.from(pending)) {
      const job = await fetchJob(jobId).catch(() => null)
      if (!job || TERMINAL_JOB_STATES.has(job.state)) pending.delete(jobId)
    }
    if (pending.size > 0) await new Promise((resolve) => { setTimeout(resolve, 150) })
  }
}

export function useUploadQueue(refreshAll: () => Promise<void>) {
  const [uploads, setUploads] = useState<readonly UploadRowItem[]>([])
  const counterRef = useRef(0)

  const handleFilesSelected = (files: readonly File[]): void => {
    const base = counterRef.current
    counterRef.current += files.length
    const keys = files.map((_, idx) => `up-${String(base + idx)}`)
    setUploads((prev) => [
      ...files.map((file, idx) => ({ key: keys[idx], fileIndex: idx, filename: file.name, phase: "queued" as const })),
      ...prev,
    ])
    void uploadFileBatch(files, {
      onProgress: (update) => {
        const key = keys[update.fileIndex]
        setUploads((prev) => prev.map((row) => (row.key === key ? { ...row, ...update } : row)))
      },
    }).then(async (outcomes) => {
      const preflightIds = outcomes
        .filter((o): o is typeof o & { readonly jobId: string } => o.status === "completed" && typeof o.jobId === "string")
        .map((o) => o.jobId)
      if (preflightIds.length > 0) await waitForPreflightJobs(preflightIds)
      await refreshAll()
    })
  }

  const handleRetryComplete = (item: UploadRowItem): void => {
    if (!item.uploadId || !item.idempotencyKey) return
    setUploads((prev) => prev.map((r) => (r.key === item.key ? { ...r, phase: "completing", problem: undefined } : r)))
    void completeUploadWithKey({ uploadId: item.uploadId, idempotencyKey: item.idempotencyKey }).then(
      async (res) => {
        setUploads((prev) => prev.map((r) => (r.key === item.key ? { ...r, phase: "completed", jobId: res.jobId, estimate: res.estimate } : r)))
        await waitForPreflightJobs([res.jobId])
        await refreshAll()
      },
      (err: unknown) => {
        const problem = err instanceof ApiClientError ? err : undefined
        setUploads((prev) => prev.map((r) => (r.key === item.key ? { ...r, phase: "error", problem, errorMessage: err instanceof Error ? err.message : "Retry failed" } : r)))
      },
    )
  }

  const removeUpload = (key: string): void => {
    setUploads((prev) => prev.filter((row) => row.key !== key))
  }

  return { uploads, handleFilesSelected, handleRetryComplete, removeUpload }
}
