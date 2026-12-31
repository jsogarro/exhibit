import { useSyncExternalStore } from "react"
import { useSlots } from "../shell/slot-types"
import { LIGHTBOX_STRINGS as words } from "../strings/lightbox"
import { buttonClass, type Item } from "./api"
import { CopyImageButton } from "./CopyImageButton"
import { CopyLinkButton } from "./CopyLinkButton"
import { ExportButton } from "./ExportButton"

export function pdfHref(item: Item) {
  return "/v1/documents/" + encodeURIComponent(item.documentId) + "/versions/" + encodeURIComponent(item.documentVersionId) + "/pdf#page=" + String(item.pageNo)
}

const subscribeEmpty = () => () => { /* No collection registered. */ }

export function ActionBar({
  item,
  hasCells,
  showStructuredExports = false,
}: {
  item: Item
  hasCells: boolean
  showStructuredExports?: boolean
}) {
  const { collect, readAloud } = useSlots()
  const count = useSyncExternalStore(collect?.subscribe ?? subscribeEmpty, () => collect?.count ?? 0, () => 0)
  const collected = useSyncExternalStore(collect?.subscribe ?? subscribeEmpty, () => collect?.isCollected(item.itemId) ?? false, () => false)
  return <div className="my-3 flex flex-wrap gap-2">
    <a className="inline-flex min-h-11 items-center rounded bg-accent px-3 text-sm font-medium text-on-accent" href={pdfHref(item)} rel="noopener noreferrer" target="_blank">{words.pdf(item.pageNo)}</a>
    <CopyImageButton item={item} /><CopyLinkButton />
    {showStructuredExports && hasCells && <><ExportButton item={item} format="csv" /><ExportButton item={item} format="tsv" /></>}
    {collect && <button type="button" className={buttonClass} aria-pressed={collected} onClick={() => { collect.toggle(item.itemId) }}>Collect ({count})</button>}
    {readAloud?.render({ kind: "itemSummary", subjectId: item.itemId })}
  </div>
}
