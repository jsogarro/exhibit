import { z } from "zod"
import { runProducer } from "../../eval/report/producer"
import { quantile } from "../../eval/stats"

const measurements = z.object({
  source: z.literal("m7-public"),
  documents: z.array(z.object({
    docSha256: z.string().regex(/^[0-9a-f]{64}$/),
    documentClass: z.string().min(1),
    pageItemCounts: z.array(z.number().int().nonnegative()).min(1),
  })).min(1),
})

function summarize(counts: readonly number[]) {
  return { sampleCount: counts.length, medianItemsPerPage: quantile(counts, 0.5), p95ItemsPerPage: quantile(counts, 0.95) }
}

export function measureDensities(input: unknown, tableVersion: string) {
  const { source, documents } = measurements.parse(input)
  const classes = new Map<string, number[]>()
  const seen = new Set<string>()
  for (const doc of documents) {
    if (seen.has(doc.docSha256)) throw new Error("Duplicate document in density manifest")
    seen.add(doc.docSha256)
    const counts = classes.get(doc.documentClass) ?? []
    for (const count of doc.pageItemCounts) counts.push(count)
    classes.set(doc.documentClass, counts)
  }
  const byClass = Object.fromEntries([...classes].map(([name, pages]) => [name, summarize(pages)]))
  return { source, tableVersion, version: "m7-public-v1", ...summarize(documents.flatMap(doc => doc.pageItemCounts)), byClass }
}

if (import.meta.main) runProducer((input, table) => measureDensities(input, table.tableVersion))
