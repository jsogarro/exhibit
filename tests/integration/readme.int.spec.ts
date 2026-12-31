import { readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { CLI_COMMANDS } from "../../cli/chart-search"
import { CONFIG_KEYS } from "../../core/config/schema"

const ROOT = process.cwd()

describe("README.md", () => {
  it("AC-3: every script, command and variable named in README exists and every schema variable is documented", () => {
    const readme = readFileSync(path.join(ROOT, "README.md"), "utf8")
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      readonly scripts: Readonly<Record<string, string>>
    }

    const referencedScripts = Array.from(readme.matchAll(/npm run ([a-zA-Z0-9:_-]+)/g), (m) => m[1])
    expect(referencedScripts.length).toBeGreaterThan(0)
    const missingScripts = referencedScripts.filter((name) => !(name in pkg.scripts))
    expect(missingScripts).toEqual([])

    const referencedCommands = Array.from(
      readme.matchAll(/chart-search ([a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*)?)/g),
      (m) => m[1],
    )
    expect(referencedCommands.length).toBeGreaterThan(0)
    const knownCommands = new Set<string>(CLI_COMMANDS.map((c) => c.name))
    const unknownCommands = referencedCommands.filter((cmd) => !knownCommands.has(cmd))
    expect(unknownCommands).toEqual([])

    const documentedVars = Array.from(
      readme.matchAll(/`\b((?:CS_[A-Z0-9_]+|OPENROUTER_API_KEY))\b`/g),
      (m) => m[1],
    )
    const schemaSet = new Set<string>(CONFIG_KEYS)
    const unknownVars = documentedVars.filter((v) => !schemaSet.has(v))
    expect(unknownVars).toEqual([])

    const undocumentedVars = CONFIG_KEYS.filter((k) => !readme.includes(`\`${k}\``))
    expect(undocumentedVars).toEqual([])
  })
})
