import { useEffect, useState } from "react"
import { apiClient } from "../api/client"
import { LIGHTBOX_STRINGS as words } from "../strings/lightbox"
import type { Item } from "./api"

interface Neighbour { itemId: string; title: string }

export function similarRequest(version: string) {
  return { similarTo: version, mode: "hybrid", limit: 6 }
}

export function similarItems(hits: readonly Neighbour[], open: string) {
  return hits.filter(hit => hit.itemId !== open).slice(0, 6)
}

export function MoreLikeThis({ item, href, navigate }: { item: Item; href: (id: string) => string; navigate: (id: string) => void }) {
  const [hits, setHits] = useState<readonly Neighbour[]>([])
  useEffect(() => {
    const ctl = new AbortController()
    void apiClient.requestJson<{ data: Neighbour[] }>("/v1/search", { method: "POST", body: similarRequest(item.itemVersionId), signal: ctl.signal }).then(({ data }) => {
      if (!ctl.signal.aborted) setHits(similarItems(data.data, item.itemId))
    }).catch(() => { /* Related results are optional. */ })
    return () => { ctl.abort() }
  }, [item.itemId, item.itemVersionId])
  if (!hits.length) return null
  return <section aria-label={words.similar}><h3>{words.similar}</h3><ul>{hits.map(hit =>
    <li key={hit.itemId}><a href={href(hit.itemId)} onClick={event => {
      if (!event.metaKey && !event.ctrlKey) { event.preventDefault(); navigate(hit.itemId) }
    }}>{hit.title}</a></li>)}</ul></section>
}
