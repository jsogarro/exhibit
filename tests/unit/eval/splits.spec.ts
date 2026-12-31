import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { splitByDocument } from "../../../eval/charts/split"
import { buildSplitManifest } from "../../../eval/splits/manifest"

it("AC-72: splits are disjoint by document across dev, calib and test", () => {
  const docs = Array.from({ length: 130 }, (_, i) => createHash("sha256").update(`doc-${String(i)}`).digest("hex"))
  const items = docs.flatMap(docSha256 => [0, 1].map(regionOrdinal => ({ docSha256, regionOrdinal })))
  const expected = splitByDocument(docs.toSorted(), sha => sha)
  expect(buildSplitManifest(items)).toEqual(expected)
  expect(buildSplitManifest(items.toReversed())).toEqual(expected)
  const cases = JSON.parse(readFileSync("eval/public/t1.json", "utf8")) as { gold: { docSha256: string } }[]
  expect(JSON.parse(readFileSync("eval/splits/manifest.json", "utf8"))).toEqual(buildSplitManifest(cases.map(c => c.gold)))
})
