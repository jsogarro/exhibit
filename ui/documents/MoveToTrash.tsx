"use client"

import { useState } from "react"

import { ApiClientError, apiClient, type ApiClient, type ParsedProblem } from "../api/client"
import { useToast } from "../primitives/Toast"
import { ProblemMessage } from "../problems/ProblemMessage"
import { SOURCES_STRINGS } from "../strings/sources"
import { restoreDocument, trashDocument } from "./api"

export interface MoveToTrashProps {
  readonly documentId: string
  readonly documentTitle: string
  readonly client?: ApiClient
  readonly onTrashed?: (documentId: string) => void
  readonly onRestored?: (documentId: string) => void
  readonly className?: string
}

export function MoveToTrash({
  documentId,
  documentTitle,
  client = apiClient,
  onTrashed,
  onRestored,
  className,
}: MoveToTrashProps) {
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<ParsedProblem | null>(null)

  const handleTrash = async (): Promise<void> => {
    setBusy(true)
    setProblem(null)
    try {
      await trashDocument(documentId, client)
      onTrashed?.(documentId)
      toast.show(`${SOURCES_STRINGS.documents.movedToTrashPrefix} ${documentTitle}`, {
        label: SOURCES_STRINGS.documents.undo,
        onAction: () => {
          void restoreDocument(documentId, client).then(
            () => {
              toast.announce(SOURCES_STRINGS.documents.restoredNotice)
              onRestored?.(documentId)
            },
            (err: unknown) => {
              if (err instanceof ApiClientError) setProblem(err)
            },
          )
        },
      })
    } catch (err) {
      if (err instanceof ApiClientError) setProblem(err)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="inline-flex flex-col items-start gap-2">
      <button
        type="button"
        disabled={busy}
        aria-busy={busy || undefined}
        onClick={() => {
          void handleTrash()
        }}
        className={`inline-flex min-h-[34px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-bad hover:bg-bad-soft disabled:opacity-50 ${className ?? ""}`}
      >
        {SOURCES_STRINGS.documents.moveToTrash}
      </button>
      {problem ? <ProblemMessage problem={problem} blocking /> : null}
    </div>
  )
}
