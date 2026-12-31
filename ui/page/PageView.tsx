import { itemPath, useItemResource, type Item, type Source } from "../lightbox/api"
import { RegionOutline } from "./RegionOutline"

export function PageView({ item, target }: { item: Item; target: string }) {
  const query = new URLSearchParams(target)
  const wholePage = query.has("wholePage")
  query.delete("wholePage")
  query.set("version", item.itemVersionId)
  const source = useItemResource<Source>(itemPath(item.itemId, "/source", query))
  if (!source) return <p role="status">Loading page…</p>
  if (!source.value?.pageUrl) return <p>Page image unavailable. Open the PDF to see this page.</p>
  const data = source.value
  const box = data.target ? data.target.bbox : data.bbox
  return <div className="flex justify-center rounded bg-canvas-sunk">
    <div className="relative max-w-full overflow-hidden">
      <img data-testid="source-page" className="block max-h-[58vh] max-w-full object-contain" src={data.pageUrl ?? undefined} alt={item.documentTitle + ", page " + String(item.pageNo)} />
      {box && !wholePage && <RegionOutline bbox={box} />}
    </div>
  </div>
}
