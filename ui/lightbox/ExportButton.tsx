import { buttonClass, itemPath, type Item } from "./api"

export function ExportButton({ item, format }: { item: Item; format: "csv" | "tsv" }) {
  const query = new URLSearchParams({ format, version: item.itemVersionId })
  return <a download className={buttonClass} href={itemPath(item.itemId, "/export", query)}>{format.toUpperCase()}</a>
}
