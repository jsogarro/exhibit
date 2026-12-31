import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import * as path from "node:path"

import ts from "typescript"
import { describe, expect, it } from "vitest"

interface LegacyPortRow {
  readonly file: string
  readonly title: string
  readonly wave: string
  readonly status: "open" | "ported" | "dropped"
  readonly portedTo?: { readonly file: string; readonly title: string }
  readonly reason?: string
}

const ROOT = process.cwd()
const TEST_MODIFIERS = new Set(["only", "skip", "todo", "concurrent"])
const ACTIVE_TEST_MODIFIERS = new Set(["only", "concurrent"])
const DESCRIBE_MODIFIERS = new Set(["only", "concurrent"])

interface VitestProjectGlobs {
  readonly include: readonly string[]
  readonly exclude: readonly string[]
}

function hasBaselineCommit(rootDir: string, sha: string): boolean {
  try {
    execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], {
      cwd: rootDir,
      stdio: "ignore",
    })
    return true
  } catch {
    return false
  }
}

function isCallOfBase(expr: ts.Expression, bases: ReadonlySet<string>, modifiers: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(expr)) {
    return bases.has(expr.text)
  }
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    return bases.has(expr.expression.text) && modifiers.has(expr.name.text)
  }
  if (
    ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    ts.isIdentifier(expr.expression.expression)
  ) {
    return bases.has(expr.expression.expression.text) && expr.expression.name.text === "each"
  }
  return false
}

const TEST_BASES = new Set(["it", "test"])
const DESCRIBE_BASES = new Set(["describe"])

function getFirstStringArg(node: ts.Node): string | null {
  if (!ts.isCallExpression(node) || node.arguments.length === 0) {
    return null
  }
  const arg0 = node.arguments[0]
  return ts.isStringLiteralLike(arg0) ? arg0.text : null
}

function extractTestTitlesFromSource(
  file: string,
  src: string,
  opts: { readonly includeSkipped: boolean; readonly includeDescribePrefix: boolean },
): readonly string[] {
  const sf = ts.createSourceFile(
    file,
    src,
    ts.ScriptTarget.Latest,
    false,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const modifiers = opts.includeSkipped ? TEST_MODIFIERS : ACTIVE_TEST_MODIFIERS
  const titles: string[] = []
  const suiteStack: string[] = []

  const visit = (node: ts.Node): void => {
    const label = getFirstStringArg(node)
    if (label !== null && ts.isCallExpression(node)) {
      if (isCallOfBase(node.expression, DESCRIBE_BASES, DESCRIBE_MODIFIERS)) {
        suiteStack.push(label)
        ts.forEachChild(node, visit)
        suiteStack.pop()
        return
      }
      if (isCallOfBase(node.expression, TEST_BASES, modifiers)) {
        const prefix = opts.includeDescribePrefix && suiteStack.length > 0 ? `${suiteStack.join(" > ")} > ` : ""
        titles.push(`${prefix}${label}`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return titles
}

function readGitBlobsBatch(rootDir: string, sha: string, files: readonly string[]): readonly string[] {
  if (files.length === 0) {
    return []
  }
  const input = `${files.map((file) => `${sha}:${file}`).join("\n")}\n`
  const raw = execFileSync("git", ["cat-file", "--batch"], {
    cwd: rootDir,
    input,
    maxBuffer: 64 * 1024 * 1024,
  })
  const contents: string[] = []
  let offset = 0
  for (const file of files) {
    const headerEnd = raw.indexOf(0x0a, offset)
    if (headerEnd === -1) {
      throw new Error(`Unexpected EOF in git cat-file --batch for ${sha}:${file}`)
    }
    const header = raw.subarray(offset, headerEnd).toString("utf8")
    const parts = header.split(" ")
    const size = Number(parts[2])
    if (parts[1] !== "blob" || !Number.isInteger(size) || size < 0) {
      throw new Error(`Unexpected git cat-file header for ${sha}:${file}: ${header}`)
    }
    const bodyStart = headerEnd + 1
    const bodyEnd = bodyStart + size
    contents.push(raw.subarray(bodyStart, bodyEnd).toString("utf8"))
    offset = bodyEnd + 1
  }
  return contents
}

function extractLegacyTestTitles(
  rootDir: string,
  sha: string,
): readonly { readonly file: string; readonly title: string }[] {
  const files = execFileSync("git", ["ls-tree", "-r", "--name-only", sha, "--", "tests/"], {
    cwd: rootDir,
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .filter((f) => /\.(spec|test|demo)\.(ts|tsx)$/.test(f))

  const sources = readGitBlobsBatch(rootDir, sha, files)
  const titles: { readonly file: string; readonly title: string }[] = []
  for (let i = 0; i < files.length; i += 1) {
    for (const title of extractTestTitlesFromSource(files[i], sources[i], {
      includeSkipped: true,
      includeDescribePrefix: false,
    })) {
      titles.push({ file: files[i], title })
    }
  }
  return titles
}

function readStringArrayProp(obj: ts.ObjectLiteralExpression, propName: string): readonly string[] {
  for (const prop of obj.properties) {
    if (
      ts.isPropertyAssignment(prop) &&
      ts.isIdentifier(prop.name) &&
      prop.name.text === propName &&
      ts.isArrayLiteralExpression(prop.initializer)
    ) {
      return prop.initializer.elements
        .filter((el): el is ts.StringLiteralLike => ts.isStringLiteralLike(el))
        .map((el) => el.text)
    }
  }
  return []
}

function extractProjectGlobs(el: ts.Expression): VitestProjectGlobs | null {
  if (!ts.isObjectLiteralExpression(el)) {
    return null
  }
  const testProp = el.properties.find(
    (p): p is ts.PropertyAssignment =>
      ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "test",
  )
  if (!testProp || !ts.isObjectLiteralExpression(testProp.initializer)) {
    return null
  }
  const include = readStringArrayProp(testProp.initializer, "include")
  if (include.length === 0) {
    return null
  }
  return { include, exclude: readStringArrayProp(testProp.initializer, "exclude") }
}

function readVitestProjectGlobs(rootDir: string): readonly VitestProjectGlobs[] {
  const configPath = path.join(rootDir, "vitest.config.ts")
  const sf = ts.createSourceFile(configPath, readFileSync(configPath, "utf8"), ts.ScriptTarget.Latest, false)
  const projects: VitestProjectGlobs[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "projects" &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      for (const el of node.initializer.elements) {
        const globs = extractProjectGlobs(el)
        if (globs) {
          projects.push(globs)
        }
      }
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return projects
}

function isIncludedByVitest(relFile: string, projects: readonly VitestProjectGlobs[]): boolean {
  return projects.some(
    (project) =>
      project.include.some((glob) => path.matchesGlob(relFile, glob)) &&
      !project.exclude.some((glob) => path.matchesGlob(relFile, glob)),
  )
}

function collectCurrentVitestTitles(
  rootDir: string,
  candidateFiles: readonly string[],
): readonly { readonly file: string; readonly name: string }[] {
  const projects = readVitestProjectGlobs(rootDir)
  expect(projects.length).toBeGreaterThan(0)
  const listed: { readonly file: string; readonly name: string }[] = []
  for (const relFile of new Set(candidateFiles)) {
    const fullPath = path.join(rootDir, relFile)
    if (!isIncludedByVitest(relFile, projects) || !existsSync(fullPath)) {
      continue
    }
    const src = readFileSync(fullPath, "utf8")
    for (const name of extractTestTitlesFromSource(relFile, src, {
      includeSkipped: false,
      includeDescribePrefix: true,
    })) {
      listed.push({ file: relFile, name })
    }
  }
  return listed
}

function checkPortedRow(
  row: LegacyPortRow,
  listedTests: readonly { readonly file: string; readonly name: string }[],
): string | null {
  if (!row.portedTo) {
    return `Ported row missing portedTo: ${row.file}::${row.title}`
  }
  const { file: targetFile, title: targetTitle } = row.portedTo
  const found = listedTests.some(
    (t) =>
      (t.file.endsWith(targetFile) || t.file === targetFile) &&
      (t.name === targetTitle ||
        t.name.endsWith(` > ${targetTitle}`) ||
        t.name.includes(targetTitle)),
  )
  return found ? null : `Ported row target not listed by vitest: ${targetFile} :: "${targetTitle}"`
}

function checkPortRow(
  row: LegacyPortRow,
  mergedWaveIds: Set<string>,
  listedTests: readonly { readonly file: string; readonly name: string }[],
): string | null {
  if (row.wave === "dropped") {
    return null
  }
  if (row.status === "open" && mergedWaveIds.has(row.wave)) {
    return `Row still open after wave ${row.wave} merged: ${row.file}::${row.title}`
  }
  return row.status === "ported" ? checkPortedRow(row, listedTests) : null
}

function validateLegacyPortMap(params: {
  readonly rows: readonly LegacyPortRow[]
  readonly legacyTitles: readonly { readonly file: string; readonly title: string }[]
  readonly listedTests: readonly { readonly file: string; readonly name: string }[]
  readonly mergeSubjects: readonly string[]
}): { readonly ok: boolean; readonly errors: readonly string[] } {
  const errors: string[] = []
  const byKey = new Map(params.rows.map((row) => [`${row.file}::${row.title}`, row]))
  for (const legacy of params.legacyTitles) {
    const key = `${legacy.file}::${legacy.title}`
    if (!byKey.has(key)) {
      errors.push(`Unmapped legacy test: ${key}`)
    }
  }

  const mergedWaveIds = new Set<string>()
  for (const subject of params.mergeSubjects) {
    const m = /wave\/(\d{2}[a-z]?)-/i.exec(subject)
    if (m) {
      mergedWaveIds.add(`W${m[1].toUpperCase()}`)
    }
  }

  for (const row of params.rows) {
    const err = checkPortRow(row, mergedWaveIds, params.listedTests)
    if (err) {
      errors.push(err)
    }
  }

  return { ok: errors.length === 0, errors }
}

describe("legacy-port-map", () => {
  it("tooling: every deleted legacy test title is mapped", { timeout: 60_000 }, () => {
    if (!hasBaselineCommit(ROOT, "d816987")) {
      console.log("skipped: source-only (legacy-port-map)")
      return
    }

    const mapPath = path.join(ROOT, "tests/fixtures/legacy-port-map.json")
    expect(existsSync(mapPath)).toBe(true)
    const rows = JSON.parse(readFileSync(mapPath, "utf8")) as readonly LegacyPortRow[]

    const allowlistPath = path.join(ROOT, "release/allowlist.txt")
    if (existsSync(allowlistPath)) {
      expect(readFileSync(allowlistPath, "utf8")).not.toContain("legacy-port-map.json")
    }

    const legacyTitles = extractLegacyTestTitles(ROOT, "d816987")
    const targetFiles = rows.flatMap((row) =>
      row.status === "ported" && row.portedTo ? [row.portedTo.file] : [],
    )
    const listedTests = collectCurrentVitestTitles(ROOT, [
      ...targetFiles,
      "tests/unit/stats/stats.spec.ts",
    ])
    const mergeLog = execFileSync("git", ["log", "--merges", "--format=%s"], {
      cwd: ROOT,
      encoding: "utf8",
    })

    const realCheck = validateLegacyPortMap({
      rows,
      legacyTitles,
      listedTests,
      mergeSubjects: mergeLog.split("\n").filter(Boolean),
    })
    expect(realCheck.errors).toEqual([])
    expect(realCheck.ok).toBe(true)

    expect(
      validateLegacyPortMap({ rows: rows.slice(1), legacyTitles, listedTests, mergeSubjects: [] }).ok,
    ).toBe(false)

    expect(
      validateLegacyPortMap({
        rows: [
          ...rows.slice(1),
          {
            file: rows[0].file,
            title: rows[0].title,
            wave: "W00",
            status: "ported",
            portedTo: { file: "tests/unit/stats/stats.spec.ts", title: "nonexistent title" },
          },
        ],
        legacyTitles,
        listedTests,
        mergeSubjects: [],
      }).ok,
    ).toBe(false)

    const openRow: LegacyPortRow = { ...legacyTitles[0], wave: "W15", status: "open" }
    const sample = { rows: [openRow], legacyTitles: [openRow], listedTests: [] }
    expect(validateLegacyPortMap({ ...sample, mergeSubjects: [] })).toEqual({ ok: true, errors: [] })
    expect(validateLegacyPortMap({
      ...sample, mergeSubjects: ["Merge branch 'wave/15-sample' into oss-v1"],
    })).toEqual({
      ok: false, errors: [`Row still open after wave W15 merged: ${openRow.file}::${openRow.title}`],
    })
  })
})
