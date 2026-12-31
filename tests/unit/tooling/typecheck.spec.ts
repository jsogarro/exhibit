import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import ts from "typescript"
import { describe, expect, it } from "vitest"

const ROOT = process.cwd()

function createCachedHost(
  options: ts.CompilerOptions,
  libCache: Map<string, ts.SourceFile>,
): ts.CompilerHost {
  const host = ts.createCompilerHost(options)
  const origGetSourceFile = host.getSourceFile.bind(host)
  host.getSourceFile = (...args: Parameters<ts.CompilerHost["getSourceFile"]>) => {
    const [fileName] = args
    const nmIdx = fileName.indexOf("/node_modules/")
    if (nmIdx === -1) {
      return origGetSourceFile(...args)
    }
    const key = fileName.slice(nmIdx)
    const cached = libCache.get(key)
    if (cached) {
      return cached
    }
    const sf = origGetSourceFile(...args)
    if (sf) {
      libCache.set(key, sf)
    }
    return sf
  }
  return host
}

function runTypecheckOnTemp(
  files: Readonly<Record<string, string>>,
  libCache: Map<string, ts.SourceFile>,
): readonly { readonly file: string; readonly message: string }[] {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-tsc-"))
  try {
    copyFileSync(path.join(ROOT, "tsconfig.json"), path.join(dir, "tsconfig.json"))
    copyFileSync(
      path.join(ROOT, "tsconfig.typecheck.json"),
      path.join(dir, "tsconfig.typecheck.json"),
    )
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel)
      mkdirSync(path.dirname(full), { recursive: true })
      writeFileSync(full, content, "utf8")
    }
    const configPath = path.join(dir, "tsconfig.typecheck.json")
    const configFile = ts.readConfigFile(configPath, (p) => ts.sys.readFile(p))
    expect(configFile.error).toBeUndefined()
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, dir, undefined, configPath)
    expect(parsed.options.strict).toBe(true)
    expect(parsed.options.noEmit).toBe(true)
    expect(parsed.options.incremental).toBe(false)
    // Skip ambient @types/* and DOM/ES2023 libs so the fixture check does not parse ~190 .d.ts files under coverage.
    const checkOptions: ts.CompilerOptions = {
      ...parsed.options,
      types: [],
      lib: ["lib.es5.d.ts"],
    }
    const host = createCachedHost(checkOptions, libCache)
    const program = ts.createProgram({ rootNames: parsed.fileNames, options: checkOptions, host })
    const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)]
    return diagnostics.map((diag) => ({
      file: diag.file ? path.relative(dir, diag.file.fileName).split(path.sep).join("/") : "<config>",
      message: ts.flattenDiagnosticMessageText(diag.messageText, " "),
    }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("tsconfig.typecheck.json", () => {
  it("tooling: typecheck covers every source root and skips fixtures", () => {
    const badCode = "export const broken: number = 'not-a-number'\n"
    const libCache = new Map<string, ts.SourceFile>()

    const covered = runTypecheckOnTemp(
      {
        "worker/x.ts": badCode,
        "ui/x.ts": badCode,
        "proxy.ts": badCode,
        "tests/fixtures/bad.ts": badCode,
        "private/bad.ts": badCode,
      },
      libCache,
    )
    const reportedFiles = new Set(covered.map((d) => d.file))
    for (const target of ["worker/x.ts", "ui/x.ts", "proxy.ts"]) {
      expect(reportedFiles.has(target), `expected typecheck failure for ${target}`).toBe(true)
    }
    expect(reportedFiles.has("tests/fixtures/bad.ts")).toBe(false)
    expect(reportedFiles.has("private/bad.ts")).toBe(false)

    const ignored = runTypecheckOnTemp(
      {
        "app/ok.ts": "export const ok = 1\n",
        "tests/fixtures/bad.ts": badCode,
        "private/bad.ts": badCode,
      },
      libCache,
    )
    expect(ignored).toEqual([])
  })
})
