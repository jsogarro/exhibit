"use client"

import { useCallback, useEffect, useId, useState, type SyntheticEvent } from "react"

import { ApiClientError, apiClient, type ApiClient, type ParsedProblem } from "../api/client"
import { Dialog } from "../primitives/Dialog"
import { useToast } from "../primitives/Toast"
import { ProblemMessage } from "../problems/ProblemMessage"
import { SOURCES_STRINGS } from "../strings/sources"
import {
  fetchDocumentWithEtag,
  fetchLibraryTaxonomy,
  patchDocumentDetails,
  type DocumentSummary,
  type DocumentTaxonomyOptions,
  type TaxonomyOption,
} from "./api"

export interface EditDetailsProps {
  readonly open: boolean
  readonly documentId: string
  readonly client?: ApiClient
  readonly onClose: () => void
  readonly onSaved?: (document: DocumentSummary) => void
}

interface FormFieldsState {
  readonly title: string
  readonly publisherId: string
  readonly seriesId: string
  readonly editionId: string
  readonly etag: string | null
  readonly taxonomy: DocumentTaxonomyOptions
  readonly loading: boolean
}

const EMPTY_TAXONOMY: DocumentTaxonomyOptions = { publishers: [], series: [], editions: [] }
const INITIAL_FIELDS: FormFieldsState = {
  title: "",
  publisherId: "",
  seriesId: "",
  editionId: "",
  etag: null,
  taxonomy: EMPTY_TAXONOMY,
  loading: true,
}

function toFormFields(doc: DocumentSummary, etag: string | null, taxonomy: DocumentTaxonomyOptions): FormFieldsState {
  return {
    title: doc.title ?? "",
    publisherId: doc.publisherId ?? "",
    seriesId: doc.seriesId ?? "",
    editionId: doc.editionId ?? "",
    etag,
    taxonomy,
    loading: false,
  }
}

function TaxonomySelect({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string
  readonly value: string
  readonly options: readonly TaxonomyOption[]
  readonly onChange: (val: string) => void
}) {
  const id = useId()
  if (options.length === 0) return null
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium text-ink">{label}</label>
      <select
        id={id}
        value={value}
        onChange={(e) => { onChange(e.target.value) }}
        className="min-h-[34px] rounded border border-control-border bg-surface px-2.5 text-sm text-ink"
      >
        <option value="">{SOURCES_STRINGS.documents.noneOption}</option>
        {options.map((opt) => (
          <option key={opt.id} value={opt.id}>{opt.label}</option>
        ))}
      </select>
    </div>
  )
}

function useEditDetailsState(documentId: string, client: ApiClient) {
  const [fields, setFields] = useState<FormFieldsState>(INITIAL_FIELDS)
  const [problem, setProblem] = useState<ParsedProblem | null>(null)

  const reload = useCallback(async () => {
    try {
      const [{ document: doc, etag }, taxonomy] = await Promise.all([
        fetchDocumentWithEtag(documentId, client),
        fetchLibraryTaxonomy(client).catch(() => EMPTY_TAXONOMY),
      ])
      setFields(toFormFields(doc, etag, taxonomy))
      setProblem(null)
    } catch (err) {
      if (err instanceof ApiClientError) setProblem(err)
      setFields((prev) => ({ ...prev, loading: false }))
    }
  }, [documentId, client])

  useEffect(() => {
    let active = true
    void Promise.all([
      fetchDocumentWithEtag(documentId, client),
      fetchLibraryTaxonomy(client).catch(() => EMPTY_TAXONOMY),
    ]).then(
      ([{ document: doc, etag }, taxonomy]) => {
        if (active) setFields(toFormFields(doc, etag, taxonomy))
      },
      (err: unknown) => {
        if (!active) return
        if (err instanceof ApiClientError) setProblem(err)
        setFields((prev) => ({ ...prev, loading: false }))
      },
    )
    return () => { active = false }
  }, [documentId, client])

  return { fields, setFields, problem, setProblem, reload }
}

function EditDetailsForm({
  documentId,
  client,
  onClose,
  onSaved,
}: Omit<EditDetailsProps, "open"> & { readonly client: ApiClient }) {
  const toast = useToast()
  const titleId = useId()
  const { fields, setFields, problem, setProblem, reload } = useEditDetailsState(documentId, client)
  const [saving, setSaving] = useState(false)

  const handleSubmit = async (e: SyntheticEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault()
    const trimmed = fields.title.trim()
    if (!trimmed || !fields.etag) return
    setSaving(true)
    setProblem(null)
    try {
      const patch = { title: trimmed, publisherId: fields.publisherId || null, seriesId: fields.seriesId || null, editionId: fields.editionId || null }
      const updated = await patchDocumentDetails({ documentId, etag: fields.etag, patch }, client)
      setFields((prev) => ({ ...prev, etag: updated.etag }))
      toast.announce(SOURCES_STRINGS.documents.savedNotice)
      onSaved?.(updated.document)
      onClose()
    } catch (err) {
      if (err instanceof ApiClientError) setProblem(err)
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      {problem ? (
        <ProblemMessage
          problem={problem}
          blocking
          onAction={problem.code === "precondition_failed" ? () => { void reload() } : undefined}
          className="mb-4"
        />
      ) : null}

      <form onSubmit={(e) => { void handleSubmit(e) }} className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor={titleId} className="text-sm font-medium text-ink">
            {SOURCES_STRINGS.documents.titleLabel}
          </label>
          <input
            id={titleId}
            type="text"
            required
            disabled={fields.loading || saving}
            value={fields.title}
            onChange={(e) => { setFields((prev) => ({ ...prev, title: e.target.value })) }}
            className="min-h-[34px] rounded border border-control-border bg-surface px-3 text-sm text-ink"
          />
        </div>

        <TaxonomySelect label={SOURCES_STRINGS.documents.publisherLabel} value={fields.publisherId} options={fields.taxonomy.publishers} onChange={(v) => { setFields((prev) => ({ ...prev, publisherId: v })) }} />
        <TaxonomySelect label={SOURCES_STRINGS.documents.seriesLabel} value={fields.seriesId} options={fields.taxonomy.series} onChange={(v) => { setFields((prev) => ({ ...prev, seriesId: v })) }} />
        <TaxonomySelect label={SOURCES_STRINGS.documents.editionLabel} value={fields.editionId} options={fields.taxonomy.editions} onChange={(v) => { setFields((prev) => ({ ...prev, editionId: v })) }} />

        <div className="flex items-center justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} className="inline-flex min-h-[34px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2">
            {SOURCES_STRINGS.documents.cancelEdit}
          </button>
          <button
            type="submit"
            disabled={fields.loading || saving || !fields.title.trim() || !fields.etag}
            aria-busy={saving || undefined}
            className="inline-flex min-h-[34px] items-center rounded bg-accent px-4 text-sm font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50"
          >
            {saving ? SOURCES_STRINGS.documents.saving : SOURCES_STRINGS.documents.save}
          </button>
        </div>
      </form>
    </>
  )
}

export function EditDetails({ open, documentId, client = apiClient, onClose, onSaved }: EditDetailsProps) {
  return (
    <Dialog open={open} onClose={onClose} title={SOURCES_STRINGS.documents.editDetails} testId="edit-details-dialog">
      {open ? <EditDetailsForm documentId={documentId} client={client} onClose={onClose} onSaved={onSaved} /> : null}
    </Dialog>
  )
}
