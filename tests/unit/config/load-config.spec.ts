import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { loadConfig } from "../../../core/config/load"
import { formatConfigPrint } from "../../../core/config/print"
import { CONFIG_KEYS } from "../../../core/config/schema"
import { spawnGuarded } from "../../helpers/spawn"

const ROOT = process.cwd()
const PLACEHOLDER_RE = /^(|<.*>|changeme.*|example.*)$/

describe("core/config", () => {
  it("AC-3: missing and malformed variables exit 1 listing every name and no value", () => {
    const secretVal = "sk-or-super-secret-value-99999"
    const res = spawnGuarded(
      path.join(ROOT, "bin/chart-search"),
      ["config", "print"],
      {
        cwd: ROOT,
        env: {
          PATH: process.env.PATH,
          CS_DATA_ROOT: "   ",
          CS_BACKUP_DIR: "/tmp/bad\nline",
          OPENROUTER_API_KEY: `bad ${secretVal}`,
        },
      },
    )
    expect(res.status).toBe(1)
    expect(res.stderr).toContain("CS_DATA_ROOT")
    expect(res.stderr).toContain("CS_BACKUP_DIR")
    expect(res.stderr).toContain("OPENROUTER_API_KEY")
    expect(res.stderr).not.toContain(secretVal)
    expect(res.stderr).not.toContain("/tmp/bad")
  })

  it("AC-3: X_FILE is honoured and an unknown CS_* warns", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-cfg-"))
    try {
      const secretFile = path.join(dir, "openrouter.key")
      writeFileSync(secretFile, "sk-or-v1-from-file-token-12345\n", "utf8")
      const warnings: string[] = []
      const loaded = loadConfig(
        {
          OPENROUTER_API_KEY_FILE: secretFile,
          CS_DATAROOT: "/tmp/wrong",
        },
        { onWarn: (msg) => warnings.push(msg) },
      )
      expect(loaded.config.OPENROUTER_API_KEY).toBe("sk-or-v1-from-file-token-12345")
      expect(loaded.sources.OPENROUTER_API_KEY).toBe("env file var")
      expect(warnings.some((w) => w.includes("CS_DATAROOT") && w.includes("did you mean CS_DATA_ROOT"))).toBe(
        true,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("AC-3: config print redacts secrets and shows sources", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-print-"))
    try {
      const secretVal = "sk-or-v1-never-print-this-secret-88888"
      const secretFile = path.join(dir, "key.txt")
      writeFileSync(secretFile, `${secretVal}\n`, "utf8")
      const loaded = loadConfig({
        OPENROUTER_API_KEY_FILE: secretFile,
      })
      const printed = formatConfigPrint(loaded)
      expect(printed).toContain("OPENROUTER_API_KEY: (set, from env file var)")
      expect(printed).not.toContain(secretVal)
      expect(printed).toContain("CS_DATA_ROOT: ./data (from default)")

      const cliRes = spawnGuarded(path.join(ROOT, "bin/chart-search"), ["config", "print"], {
        cwd: ROOT,
        env: {
          PATH: process.env.PATH,
          OPENROUTER_API_KEY_FILE: secretFile,
        },
      })
      expect(cliRes.status).toBe(0)
      expect(cliRes.stdout).toContain("OPENROUTER_API_KEY: (set, from env file var)")
      expect(cliRes.stdout).not.toContain(secretVal)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("AC-3: .env.example holds exactly the schema's variables with placeholder values", () => {
    const raw = readFileSync(path.join(ROOT, ".env.example"), "utf8")
    const entries = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"))
      .map((line) => {
        const idx = line.indexOf("=")
        expect(idx, `expected KEY=VALUE in .env.example line: ${line}`).toBeGreaterThan(0)
        return [line.slice(0, idx), line.slice(idx + 1)] as const
      })

    const fileKeys = entries.map(([k]) => k).toSorted()
    const schemaKeys = CONFIG_KEYS.toSorted()
    expect(fileKeys).toEqual(schemaKeys)
    for (const [key, value] of entries) {
      expect(value, `${key} value must be a placeholder`).toMatch(PLACEHOLDER_RE)
    }
  })

  it("parses optional finite CS_CHAT_MAX_USD_PER_TURN and CS_CHAT_MAX_USD_PER_THREAD caps, treats blank values as unset, and rejects invalid values", () => {
    const defaults = loadConfig({})
    expect(defaults.config.CS_CHAT_MAX_USD_PER_TURN).toBeUndefined()
    expect(defaults.config.CS_CHAT_MAX_USD_PER_THREAD).toBeUndefined()

    const blankExample = loadConfig({
      CS_CHAT_MAX_USD_PER_TURN: "",
      CS_CHAT_MAX_USD_PER_THREAD: "   ",
    })
    expect(blankExample.config.CS_CHAT_MAX_USD_PER_TURN).toBeUndefined()
    expect(blankExample.config.CS_CHAT_MAX_USD_PER_THREAD).toBeUndefined()

    const configured = loadConfig({
      CS_CHAT_MAX_USD_PER_TURN: "0.25",
      CS_CHAT_MAX_USD_PER_THREAD: "2.50",
    })
    expect(configured.config.CS_CHAT_MAX_USD_PER_TURN).toBe(0.25)
    expect(configured.config.CS_CHAT_MAX_USD_PER_THREAD).toBe(2.5)

    expect(() => loadConfig({ CS_CHAT_MAX_USD_PER_TURN: "0" })).toThrow(/CS_CHAT_MAX_USD_PER_TURN/)
    expect(() => loadConfig({ CS_CHAT_MAX_USD_PER_TURN: "-1" })).toThrow(/CS_CHAT_MAX_USD_PER_TURN/)
    expect(() => loadConfig({ CS_CHAT_MAX_USD_PER_THREAD: "Infinity" })).toThrow(/CS_CHAT_MAX_USD_PER_THREAD/)
    expect(() => loadConfig({ CS_CHAT_MAX_USD_PER_THREAD: "abc" })).toThrow(/CS_CHAT_MAX_USD_PER_THREAD/)
  })
})
