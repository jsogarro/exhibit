import { spawnSync } from "node:child_process"

const POPPLER_TOOLS = ["pdftoppm", "pdftotext", "pdfinfo"] as const

export function findMissingPoppler(): string[] {
  return POPPLER_TOOLS.filter((tool) => {
    const result = spawnSync(tool, ["-v"], { stdio: "ignore" })
    return Boolean(result.error)
  })
}

export function requirePoppler(ctx?: { skip: (note?: string) => void }): boolean {
  const missing = findMissingPoppler()
  if (missing.length === 0) {
    return true
  }

  const message = `poppler not found: ${missing.join(", ")}`
  if (process.env.REQUIRE_POPPLER === "1") {
    throw new Error(message)
  }

  console.warn(`SKIPPED: ${message}`)
  ctx?.skip(message)
  return false
}
