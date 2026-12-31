import { readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { formatMcpHelp } from "../../../cli/mcp"

describe("mcp/help", () => {
  it("AC-3@M5: mcp --help and the README MCP section contain the §8.2 residual-risk text; the README security section states the cookie residual", () => {
    const help = formatMcpHelp()
    const readme = readFileSync(path.resolve(process.cwd(), "README.md"), "utf8")

    // Both mcp --help and README MCP section state §8.2 residual risks (steering, spend / no spend cap by default, outbound exfiltration)
    for (const text of [help, readme]) {
      expect(text.toLowerCase()).toContain("no spend cap is set")
      expect(text.toLowerCase()).toContain("steered")
      expect(text.toLowerCase()).toContain("outbound")
      expect(text.toLowerCase()).toContain("exfiltration")
    }

    // README has an explicit ## MCP section
    expect(readme).toMatch(/^## MCP$/m)

    // README Local Server Boundary section states the §10 rule 3 host-scoped cookie residual
    const secIdx = readme.indexOf("## Local Server Boundary")
    expect(secIdx).toBeGreaterThan(-1)
    const secSlice = readme.slice(secIdx, readme.indexOf("\n## ", secIdx + 1))
    expect(secSlice.toLowerCase()).toContain("host")
    expect(secSlice.toLowerCase()).toContain("port")
    expect(secSlice.toLowerCase()).toContain("os account")
  })
})
