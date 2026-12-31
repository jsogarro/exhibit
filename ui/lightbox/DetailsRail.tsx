import type { ComponentType } from "react"
import { Tabs } from "../primitives/Tabs"
import { useSlots, type LightboxTabSlot } from "../shell/slot-types"
import { itemPath, useItemResource, type Figures, type Item } from "./api"
import { FigureRows } from "./FigureRows"
import { MetaField } from "./MetaField"
import { MoreLikeThis } from "./MoreLikeThis"

export interface ItemTab {
  id: "history" | "comments"
  label: string
  count?: (item: Item) => number
  Panel: ComponentType<{ item: Item }>
  Below?: ComponentType<{ item: Item }>
  keys?: (event: KeyboardEvent, item: Item) => void
}

function RegisteredPanel({ id, slot }: { id: string; slot: ItemTab }) {
  const item = useItemResource<Item>(itemPath(id))?.value
  return item ? <slot.Panel item={item} /> : null
}

export function lightboxTab(slot: ItemTab): LightboxTabSlot & ItemTab {
  return { ...slot, render: id => <RegisteredPanel id={id} slot={slot} /> }
}

export function isItemTab(slot: LightboxTabSlot | ItemTab): slot is ItemTab {
  return "Panel" in slot
}

interface DetailsProps {
  item: Item; data?: Figures; tab: string; setTab: (id: string) => void
  open: (target: string) => void; href: (id: string) => string; navigate: (id: string) => void
}

export function DetailsRail({ item, data, tab, setTab, open, href, navigate }: DetailsProps) {
  const { lightboxTabs } = useSlots()
  const fields: [string, string | null | undefined, string][] = [
    ["Title", item.title, "field=title"], ["Report", item.documentTitle, "wholePage=1"],
    ["Publisher", item.publisherName, "field=publisher"], ["Edition", item.editionLabel, "field=edition_date"],
    ["Page", String(item.pageNo), "wholePage=1"], ["Source note", data?.sourceLine, "field=source_line"],
  ]
  const details = <><p className="my-3 text-sm text-muted">{item.kind === "chart" ? "Chart" : "Table"} · {item.titlePrinted ? "Printed title" : "Descriptive title"}</p>
    <dl>{fields.map(([label, value, target]) => value ? <MetaField key={label} label={label} value={value} target={target} open={open} /> : null)}</dl>
    {item.summary && <section><h3>Summary <small>AI-written</small></h3><p>{item.summary}</p></section>}
    <FigureRows data={data} open={open} /><MoreLikeThis item={item} href={href} navigate={navigate} /></>
  const tabs = [{ id: "details", label: "Details", content: details }, ...lightboxTabs.map(slot => {
    const entry: ItemTab | LightboxTabSlot = slot
    if (!isItemTab(entry)) return { id: slot.id, label: slot.label, content: slot.render(item.itemId) }
    const count = entry.count?.(item)
    return { id: entry.id, label: count === undefined ? entry.label : entry.label + " (" + String(count) + ")", content: <entry.Panel item={item} /> }
  })]
  return <Tabs label="Item details" tabs={tabs} activeId={tabs.some(entry => entry.id === tab) ? tab : "details"} onChange={setTab} />
}
