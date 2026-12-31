"use client"

import type { ReactNode } from "react"

import type { ResultGroup } from "./api"
import { groupHeading } from "./caption"

function kindWord(group: ResultGroup): "chart" | "table" | "item" {
  if (group.hits.every((h) => h.kind === "chart")) return "chart"
  if (group.hits.every((h) => h.kind === "table")) return "table"
  return "item"
}

// One report edition: a heading row, then a horizontal strip of its cards.
export function ReportStrip({ group, children }: { readonly group: ResultGroup; readonly children: ReactNode }) {
  const heading = groupHeading({ ...group, count: group.hits.length, kindWord: kindWord(group) })
  return (
    <tbody className="mb-5 block" data-testid="report-strip">
      <tr className="block">
        <th scope="col" className="mb-2 block text-left">
          <h3 className="m-0 text-sm font-medium text-ink-2">{heading}</h3>
        </th>
      </tr>
      <tr className="flex gap-3 overflow-x-auto pb-2 [&>td]:w-[220px] [&>td]:shrink-0">
        {children}
      </tr>
    </tbody>
  )
}
