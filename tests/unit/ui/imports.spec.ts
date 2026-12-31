import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { scanUiImports } from "../../ui/harness/style-scan"

const ROOT = process.cwd()

describe("ui and gallery import boundaries and D150 style props", () => {
  it("ui/** and app/(gallery)/** import nothing from core/, http/, worker/, mcp/ or cli/ except the generated API types; app/(gallery)/** imports only ui/**, page-gate.ts, react, next/* and relative siblings; ui/** imports nothing from app/", () => {
    expect(existsSync(path.join(ROOT, "ui/shell/slot-types.ts")), "ui/shell/slot-types.ts must exist").toBe(true)
    expect(scanUiImports(ROOT)).toEqual([])

    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-ui-imp-"))
    try {
      mkdirSync(path.join(tmp, "ui/search"), { recursive: true })
      mkdirSync(path.join(tmp, "app/(gallery)"), { recursive: true })
      writeFileSync(path.join(tmp, "ui/search/bad.ts"), 'import { x } from "../../core/compose"\nexport const y = x\n', "utf8")
      writeFileSync(path.join(tmp, "ui/search/bad-app.ts"), 'import L from "../../app/layout"\nexport const y = L\n', "utf8")
      writeFileSync(path.join(tmp, "ui/search/bad-style.tsx"), 'export const C = () => <div style={{ color: "red" }} />\n', "utf8")
      writeFileSync(path.join(tmp, "ui/search/ok-style.tsx"), 'export const C = () => <div style={{ "--x": "1" } as React.CSSProperties} />\n', "utf8")
      writeFileSync(path.join(tmp, "app/(gallery)/bad.tsx"), 'import { p } from "../../http/problems"\nexport const y = p\n', "utf8")

      const errs = scanUiImports(tmp)
      expect(errs.some((e) => e.file === "ui/search/bad.ts")).toBe(true)
      expect(errs.some((e) => e.file === "ui/search/bad-app.ts")).toBe(true)
      expect(errs.some((e) => e.file === "ui/search/bad-style.tsx")).toBe(true)
      expect(errs.some((e) => e.file === "ui/search/ok-style.tsx")).toBe(false)
      expect(errs.some((e) => e.file === "app/(gallery)/bad.tsx")).toBe(true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
