"use client"

import { useId, useState, type SyntheticEvent } from "react"

import { ApiClientError, type ParsedProblem } from "../api/client"
import { ProblemMessage } from "../problems/ProblemMessage"
import { SOURCES_STRINGS } from "../strings/sources"
import type { FolderSourceView } from "./api"

export interface WatchFolderFormProps {
  readonly sources: readonly FolderSourceView[]
  readonly syncingIds: ReadonlySet<string>
  readonly onCreate: (input: { readonly name: string; readonly rootPath: string }) => Promise<void>
  readonly onSync: (sourceId: string) => Promise<void>
  readonly onRemove: (sourceId: string) => Promise<void>
}

function parseRootPath(configJson: string): string {
  try {
    const parsed = JSON.parse(configJson) as { readonly rootPath?: unknown }
    return typeof parsed.rootPath === "string" ? parsed.rootPath : ""
  } catch (err) {
    if (err instanceof SyntaxError) return ""
    throw err
  }
}

function WatchFolderRow({
  folder,
  syncing,
  onSync,
  onRemove,
}: {
  readonly folder: FolderSourceView
  readonly syncing: boolean
  readonly onSync: (sourceId: string) => Promise<void>
  readonly onRemove: (sourceId: string) => Promise<void>
}) {
  const folderPath = parseRootPath(folder.configJson)
  return (
    <li data-testid="watch-folder-row" className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
      <div className="min-w-0 flex-1">
        <p className="m-0 font-medium text-ink">{folder.name}</p>
        {folderPath ? <p className="m-0 mt-0.5 break-all text-xs text-muted">{folderPath}</p> : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={syncing}
          aria-busy={syncing || undefined}
          onClick={() => { void onSync(folder.id) }}
          className="inline-flex min-h-[34px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2 disabled:opacity-50"
        >
          {syncing ? SOURCES_STRINGS.watchFolder.syncing : SOURCES_STRINGS.watchFolder.syncNow}
        </button>
        <button
          type="button"
          disabled={syncing}
          onClick={() => { void onRemove(folder.id) }}
          className="inline-flex min-h-[34px] items-center rounded border border-control-border bg-surface px-3 text-sm text-muted hover:bg-surface-2 hover:text-ink disabled:opacity-50"
        >
          {SOURCES_STRINGS.watchFolder.removeButton}
        </button>
      </div>
    </li>
  )
}

function AddFolderInputs({
  onCreate,
  onProblem,
}: {
  readonly onCreate: (input: { readonly name: string; readonly rootPath: string }) => Promise<void>
  readonly onProblem: (p: ParsedProblem | null) => void
}) {
  const nameId = useId()
  const pathId = useId()
  const [name, setName] = useState("")
  const [rootPath, setRootPath] = useState("")
  const [submitting, setSubmitting] = useState(false)

  const handleSubmit = async (e: SyntheticEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault()
    const cleanName = name.trim()
    const cleanPath = rootPath.trim()
    if (!cleanName || !cleanPath) return
    setSubmitting(true)
    onProblem(null)
    try {
      await onCreate({ name: cleanName, rootPath: cleanPath })
      setName("")
      setRootPath("")
    } catch (err) {
      if (err instanceof ApiClientError) onProblem(err)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form
      onSubmit={(e) => { void handleSubmit(e) }}
      className="grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] md:items-end"
    >
      <div className="flex flex-col gap-1">
        <label htmlFor={nameId} className="text-sm font-medium text-ink">{SOURCES_STRINGS.watchFolder.nameLabel}</label>
        <input
          id={nameId}
          type="text"
          required
          placeholder={SOURCES_STRINGS.watchFolder.namePlaceholder}
          value={name}
          disabled={submitting}
          onChange={(e) => { setName(e.target.value) }}
          className="min-h-[34px] rounded border border-control-border bg-surface px-3 text-sm text-ink"
        />
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={pathId} className="text-sm font-medium text-ink">{SOURCES_STRINGS.watchFolder.pathLabel}</label>
        <input
          id={pathId}
          type="text"
          required
          placeholder={SOURCES_STRINGS.watchFolder.pathPlaceholder}
          value={rootPath}
          disabled={submitting}
          onChange={(e) => { setRootPath(e.target.value) }}
          className="min-h-[34px] rounded border border-control-border bg-surface px-3 text-sm text-ink"
        />
      </div>

      <button
        type="submit"
        disabled={submitting || !name.trim() || !rootPath.trim()}
        aria-busy={submitting || undefined}
        className="inline-flex min-h-[34px] items-center justify-center rounded bg-accent px-4 text-sm font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50"
      >
        {submitting ? SOURCES_STRINGS.watchFolder.adding : SOURCES_STRINGS.watchFolder.addButton}
      </button>
    </form>
  )
}

export function WatchFolderForm({ sources, syncingIds, onCreate, onSync, onRemove }: WatchFolderFormProps) {
  const [problem, setProblem] = useState<ParsedProblem | null>(null)
  const localFolders = sources.filter((s) => s.kind === "local_folder")

  return (
    <section aria-labelledby="watch-folder-heading" className="rounded-lg border border-hairline bg-surface p-5 shadow-sh-1">
      <h2 id="watch-folder-heading" className="m-0 mb-3 text-base font-semibold text-ink">
        {SOURCES_STRINGS.watchFolder.sectionHeading}
      </h2>
      {problem ? <ProblemMessage problem={problem} blocking className="mb-3" /> : null}
      <AddFolderInputs onCreate={onCreate} onProblem={setProblem} />
      {localFolders.length === 0 ? (
        <p className="m-0 mt-4 text-sm text-muted">{SOURCES_STRINGS.watchFolder.empty}</p>
      ) : (
        <ul className="m-0 mt-4 flex list-none flex-col divide-y divide-hairline border-t border-hairline p-0">
          {localFolders.map((folder) => (
            <WatchFolderRow key={folder.id} folder={folder} syncing={syncingIds.has(folder.id)} onSync={onSync} onRemove={onRemove} />
          ))}
        </ul>
      )}
    </section>
  )
}
