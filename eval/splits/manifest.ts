import { splitByDocument } from "../charts/split"

export function buildSplitManifest(items: readonly { readonly docSha256: string }[]) {
  const documents = new Set(items.map(item => item.docSha256))
  return splitByDocument([...documents].toSorted(), sha => sha)
}
