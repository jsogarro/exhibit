import { createHash } from "node:crypto"
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { loadAllowlist, releaseCheck, validatePdfManifest, validateSampleManifest } from "../../../scripts/release-check"

const ROOT = process.cwd()
const EXPORT_SCRIPT = path.join(ROOT, "scripts/release-export.sh")
const OWNER_NAME = "Fixture Owner"
const OWNER_EMAIL = "owner@example.test"
const AUTHOR_SPEC = `${OWNER_NAME} <${OWNER_EMAIL}>`
const EXCLUDED_NAME_RE = "synthvendor|synthcorp"

function git(cwd: string, args: readonly string[], env?: Record<string, string>): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: OWNER_NAME,
      GIT_AUTHOR_EMAIL: OWNER_EMAIL,
      GIT_COMMITTER_NAME: OWNER_NAME,
      GIT_COMMITTER_EMAIL: OWNER_EMAIL,
      ...env,
    },
  }).trim()
}

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex")
}

function makeFixtureSourceRepo(): {
  readonly dir: string
  readonly excludedCommits: readonly string[]
  readonly excludedLine: string
} {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-src-"))
  git(dir, ["init", "-b", "main"])
  const excludedLine = "export const uniqueVendorImplementationLineFortyChars = 42"
  const shas: string[] = []
  for (let i = 1; i <= 3; i += 1) {
    const n = String(i)
    writeFileSync(
      path.join(dir, `vendor-${n}.ts`),
      i === 1 ? `${excludedLine}\nexport const short = 1\n` : `export const otherVendorLineNumber${n}Long = ${n}\n`,
      "utf8",
    )
    git(dir, ["add", "-A"])
    git(dir, ["commit", "-m", `vendor commit ${n}`], {
      GIT_AUTHOR_NAME: `SynthVendor Dev ${n}`,
      GIT_AUTHOR_EMAIL: `dev${n}@synthvendor.test`,
      GIT_COMMITTER_NAME: `SynthVendor Dev ${n}`,
      GIT_COMMITTER_EMAIL: `dev${n}@synthvendor.test`,
    })
    shas.push(git(dir, ["rev-parse", "HEAD"]))
  }
  // Tag d816987 at the baseline commit so release-check resolves it identically to production
  git(dir, ["tag", "d816987"])
  return { dir, excludedCommits: shas, excludedLine }
}

function makeCleanExportFiles(extra?: Record<string, string>): Record<string, string> {
  const samplePdf = "%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n"
  const pdfHash = sha256(samplePdf)
  return {
    "package.json": JSON.stringify({ name: "exhibit", version: "0.1.0", private: true }, null, 2),
    ".env.example": "CS_DATA_ROOT=\nOPENROUTER_API_KEY=<key>\n",
    "README.md": "# exhibit\n",
    "release/allowlist.txt": [
      "package.json",
      ".env.example",
      "README.md",
      "release/allowlist.txt",
      "release/pdf-manifest.json",
      "criteria.milestones.json",
      "sample-corpus/manifest.json",
      "src/**",
      "tests/fixtures/*.pdf",
      "config/routes/*.json",
      "eval/runs/*.json",
      "eval/gates.json",
      "eval/calibration/**",
      "eval/densities/**",
      "eval/recordings/t1/**",
      "eval/recordings/release/**",
    ].join("\n") + "\n",
    "release/pdf-manifest.json": JSON.stringify(
      {
        files: [
          {
            path: "tests/fixtures/sample.pdf",
            sha256: pdfHash,
            origin: "synthetic test fixture",
            rightsBasis: "author-created",
          },
        ],
      },
      null,
      2,
    ),
    "sample-corpus/manifest.json": JSON.stringify({ version: 1, files: [] }, null, 2),
    "criteria.milestones.json": JSON.stringify(
      {
        milestones: [
          {
            id: "M0",
            requires: { milestones: [], merges: [], records: [] },
            closedAt: null,
            commit: null,
            mergeShas: [],
          },
        ],
        criteria: {},
        r7: [],
      },
      null,
      2,
    ),
    "tests/fixtures/sample.pdf": samplePdf,
    "eval/runs/run-1.json": JSON.stringify({ id: "run-1", result: "pass" }),
    "eval/gates.json": JSON.stringify({ interpolated: false }),
    "eval/calibration/strength.json": JSON.stringify({ placeholder: false, threshold: 0.7 }),
    "eval/densities/items.json": JSON.stringify({ placeholder: false, p95: 3 }),
    "eval/recordings/t1/sample.json": JSON.stringify({ ok: true }),
    "eval/recordings/release/sample.json": JSON.stringify({ ok: true }),
    "src/clean.ts": "export const hello = 'world'\n",
    ...extra,
  }
}

function buildExportRepo(files: Record<string, string>, opts?: { readonly author?: string; readonly email?: string }): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-exp-"))
  git(dir, ["init", "-b", "main"])
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, content, "utf8")
  }
  git(dir, ["add", "-A"])
  git(dir, ["commit", "-m", "initial export"], {
    GIT_AUTHOR_NAME: opts?.author ?? OWNER_NAME,
    GIT_AUTHOR_EMAIL: opts?.email ?? OWNER_EMAIL,
    GIT_COMMITTER_NAME: opts?.author ?? OWNER_NAME,
    GIT_COMMITTER_EMAIL: opts?.email ?? OWNER_EMAIL,
  })
  return dir
}

interface PlantedCase {
  readonly name: string
  readonly extraFiles?: Record<string, string>
  readonly setup?: (expDir: string) => void
  readonly cleanup?: (expDir: string) => void
  readonly env?: Record<string, string>
  readonly attestDir?: string
  readonly needsCommit?: boolean
}

function overlayExportFiles(
  expDir: string,
  extraFiles: Readonly<Record<string, string>>,
): () => void {
  const originals: { readonly full: string; readonly content: Buffer | null }[] = []
  const createdDirs: string[] = []

  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(expDir, rel)
    originals.push({ full, content: existsSync(full) ? readFileSync(full) : null })

    const missingDirs: string[] = []
    let cur = path.dirname(full)
    while (cur !== expDir && !existsSync(cur)) {
      missingDirs.push(cur)
      cur = path.dirname(cur)
    }
    if (missingDirs.length > 0) {
      mkdirSync(path.dirname(full), { recursive: true })
      createdDirs.push(...missingDirs)
    }
    writeFileSync(full, content, "utf8")
  }

  return () => {
    for (let i = originals.length - 1; i >= 0; i -= 1) {
      const { full, content } = originals[i]
      if (content === null) rmSync(full, { force: true })
      else writeFileSync(full, content)
    }
    for (const dir of createdDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function assertPlantedCaseFails(
  tc: PlantedCase,
  ctx: {
    readonly baseExpDir: string
    readonly sourceRepo: string
    readonly baseEnv: Readonly<Record<string, string>>
  },
): void {
  if (tc.needsCommit) {
    const committedExpDir = buildExportRepo(makeCleanExportFiles(tc.extraFiles))
    try {
      const res = releaseCheck({
        exportDir: committedExpDir,
        sourceRepo: ctx.sourceRepo,
        initialExport: true,
        attestDir: tc.attestDir,
        env: { ...ctx.baseEnv, ...tc.env },
      })
      expect(res.ok, `expected planted condition "${tc.name}" to fail`).toBe(false)
    } finally {
      rmSync(committedExpDir, { recursive: true, force: true })
    }
    return
  }

  const restore = tc.extraFiles ? overlayExportFiles(ctx.baseExpDir, tc.extraFiles) : null
  try {
    tc.setup?.(ctx.baseExpDir)
    const res = releaseCheck({
      exportDir: ctx.baseExpDir,
      sourceRepo: ctx.sourceRepo,
      initialExport: true,
      attestDir: tc.attestDir,
      env: { ...ctx.baseEnv, ...tc.env },
    })
    expect(res.ok, `expected planted condition "${tc.name}" to fail`).toBe(false)
  } finally {
    tc.cleanup?.(ctx.baseExpDir)
    restore?.()
  }
}

describe("release:check", () => {
  it("AC-4: each planted condition fails", { timeout: 90_000 }, () => {
    const src = makeFixtureSourceRepo()
    const baseEnv = {
      CS_RELEASE_AUTHORS: AUTHOR_SPEC,
      CS_RELEASE_EXCLUDED_COMMITS: src.excludedCommits.join(","),
      CS_RELEASE_EXCLUDED_NAMES: EXCLUDED_NAME_RE,
    }
    const cleanFiles = makeCleanExportFiles()
    const baseExpDir = buildExportRepo(cleanFiles)
    const denylistDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-deny-"))
    const attestDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-att-"))
    try {
      const samplePdfHash = sha256("%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n")
      const denylistFile = path.join(denylistDir, "denylist.txt")
      writeFileSync(denylistFile, `${samplePdfHash}\n`, "utf8")

      const plantedCases: readonly PlantedCase[] = [
        {
          name: "extra .env.local (even if allowlisted)",
          extraFiles: {
            ".env.local": "FOO=bar\n",
            "release/allowlist.txt": `${cleanFiles["release/allowlist.txt"]}.env.local\n`,
          },
        },
        { name: "BRIEF.md", extraFiles: { "BRIEF.md": "# brief\n" } },
        { name: "SUBMISSION.md", extraFiles: { "SUBMISSION.md": "# sub\n" } },
        { name: "scripts/package-submission.sh", extraFiles: { "scripts/package-submission.sh": "#!/bin/sh\n" } },
        { name: "path outside allowlist", extraFiles: { "unlisted/file.txt": "nope\n" } },
        { name: "*.webm", extraFiles: { "src/demo.webm": "fake-video" } },
        { name: "unmanifested PDF", extraFiles: { "tests/fixtures/unlisted.pdf": "%PDF-1.4\n%%EOF\n" } },
        {
          name: "denylisted hash",
          env: { CS_RELEASE_DENYLIST: denylistFile },
        },
        {
          name: "nested .git",
          setup: (expDir) => {
            mkdirSync(path.join(expDir, "src/nested/.git"), { recursive: true })
            writeFileSync(path.join(expDir, "src/nested/.git/HEAD"), "ref: refs/heads/main\n", "utf8")
          },
          cleanup: (expDir) => {
            rmSync(path.join(expDir, "src/nested"), { recursive: true, force: true })
          },
        },
        {
          name: "gitleaks pattern hit",
          needsCommit: true,
          extraFiles: {
            "src/leak.ts": `export const k = "${["sk-or", "v1", "0123456789abcdef".repeat(3)].join("-")}"\n`,
          },
        },
        {
          name: "literal credential from process.env",
          extraFiles: { "src/cred.ts": "export const token = 'live-secret-token-xyz-99999'\n" },
          env: { OPENROUTER_API_KEY: "live-secret-token-xyz-99999" },
        },
        { name: "private/ file", extraFiles: { "private/importer.ts": "export const x = 1\n" } },
        {
          name: "placeholder calibration",
          extraFiles: { "eval/calibration/strength.json": JSON.stringify({ placeholder: true }) },
        },
        {
          name: "placeholder density",
          extraFiles: { "eval/densities/items.json": JSON.stringify({ placeholder: true }) },
        },
        {
          name: "gated rule row without gate",
          extraFiles: {
            "config/routes/routes-2026-12-24.1.json": JSON.stringify({
              rules: [{ task: "extract.chart.series", model: "m1" }],
            }),
          },
        },
        {
          name: "candidate rule table",
          extraFiles: {
            "config/routes/routes-2026-12-24.1.json": JSON.stringify({
              candidate: true,
              rules: [],
            }),
          },
        },
        {
          name: "rule table with measure field",
          extraFiles: {
            "config/routes/routes-2026-12-24.1.json": JSON.stringify({
              measure: true,
              rules: [],
            }),
          },
        },
        {
          name: "missing attest record for closed milestone",
          extraFiles: {
            "criteria.milestones.json": JSON.stringify({
              milestones: [
                {
                  id: "M0",
                  requires: { milestones: [], merges: [], records: ["attest:AC-6"] },
                  closedAt: "2026-12-24T00:00:00Z",
                  commit: "abc",
                  mergeShas: [],
                },
              ],
              criteria: {
                "AC-6": { tag: "v1", milestone: "M0", attest: true, attestOnly: true, attestParts: ["AC-6"] },
              },
              r7: [],
            }),
          },
          attestDir,
        },
      ]

      for (const tc of plantedCases) {
        assertPlantedCaseFails(tc, { baseExpDir, sourceRepo: src.dir, baseEnv })
      }

      const afterLoop = releaseCheck({
        exportDir: baseExpDir,
        sourceRepo: src.dir,
        initialExport: true,
        env: baseEnv,
      })
      expect(afterLoop.errors).toEqual([])
      expect(afterLoop.ok).toBe(true)
    } finally {
      rmSync(denylistDir, { recursive: true, force: true })
      rmSync(attestDir, { recursive: true, force: true })
      rmSync(baseExpDir, { recursive: true, force: true })
      rmSync(src.dir, { recursive: true, force: true })
    }
  })

  it("AC-4: the export fails on a foreign or excluded author, committer or name", () => {
    const src = makeFixtureSourceRepo()
    const baseEnv = {
      CS_RELEASE_AUTHORS: AUTHOR_SPEC,
      CS_RELEASE_EXCLUDED_COMMITS: src.excludedCommits.join(","),
      CS_RELEASE_EXCLUDED_NAMES: EXCLUDED_NAME_RE,
    }
    try {
      const foreignDir = buildExportRepo(makeCleanExportFiles())
      try {
        writeFileSync(path.join(foreignDir, "src/clean.ts"), "export const hello = 'foreign'\n", "utf8")
        git(foreignDir, ["add", "-A"])
        git(foreignDir, ["commit", "--amend", "--no-edit", "--reset-author"], {
          GIT_AUTHOR_NAME: "Stranger Person",
          GIT_AUTHOR_EMAIL: "stranger@other.test",
          GIT_COMMITTER_NAME: OWNER_NAME,
          GIT_COMMITTER_EMAIL: OWNER_EMAIL,
        })
        expect(
          releaseCheck({ exportDir: foreignDir, sourceRepo: src.dir, initialExport: true, env: baseEnv }).ok,
        ).toBe(false)
      } finally {
        rmSync(foreignDir, { recursive: true, force: true })
      }

      // Excluded author fails even when listed in CS_RELEASE_AUTHORS
      const excludedAuthorDir = buildExportRepo(makeCleanExportFiles(), {
        author: "SynthCorp Engineer",
        email: "eng@synthcorp.test",
      })
      try {
        expect(
          releaseCheck({
            exportDir: excludedAuthorDir,
            sourceRepo: src.dir,
            initialExport: true,
            env: {
              ...baseEnv,
              CS_RELEASE_AUTHORS: `${AUTHOR_SPEC},SynthCorp Engineer <eng@synthcorp.test>`,
            },
          }).ok,
        ).toBe(false)
      } finally {
        rmSync(excludedAuthorDir, { recursive: true, force: true })
      }

      // Excluded name in tree content fails
      const treeMatchDir = buildExportRepo(
        makeCleanExportFiles({ "src/note.ts": "// reference to SynthVendor here\n" }),
      )
      try {
        expect(
          releaseCheck({ exportDir: treeMatchDir, sourceRepo: src.dir, initialExport: true, env: baseEnv }).ok,
        ).toBe(false)
      } finally {
        rmSync(treeMatchDir, { recursive: true, force: true })
      }
    } finally {
      rmSync(src.dir, { recursive: true, force: true })
    }
  })

  it("AC-4: an exported line equal to a line the three excluded commits authored at d816987 fails", () => {
    const src = makeFixtureSourceRepo()
    const baseEnv = {
      CS_RELEASE_AUTHORS: AUTHOR_SPEC,
      CS_RELEASE_EXCLUDED_COMMITS: src.excludedCommits.join(","),
      CS_RELEASE_EXCLUDED_NAMES: EXCLUDED_NAME_RE,
    }
    try {
      // Normalized copy (different spacing) of >=20 non-space char line fails
      const copiedDir = buildExportRepo(
        makeCleanExportFiles({
          "src/copied.ts": `  export   const uniqueVendorImplementationLineFortyChars = 42  \n`,
        }),
      )
      try {
        const res = releaseCheck({
          exportDir: copiedDir,
          sourceRepo: src.dir,
          initialExport: true,
          env: baseEnv,
        })
        expect(res.ok).toBe(false)
        expect(res.errors.join("\n")).toContain("src/copied.ts")
      } finally {
        rmSync(copiedDir, { recursive: true, force: true })
      }

      // Short line (<20 non-space chars) passes
      const shortDir = buildExportRepo(
        makeCleanExportFiles({ "src/short.ts": "export const short = 1\n" }),
      )
      try {
        const res = releaseCheck({
          exportDir: shortDir,
          sourceRepo: src.dir,
          initialExport: true,
          env: baseEnv,
        })
        expect(res.errors).toEqual([])
        expect(res.ok).toStrictEqual(true)
      } finally {
        rmSync(shortDir, { recursive: true, force: true })
      }
    } finally {
      rmSync(src.dir, { recursive: true, force: true })
    }
  })

  it("AC-4: release:check fails closed on missing clean-room inputs", () => {
    const src = makeFixtureSourceRepo()
    const expDir = buildExportRepo(makeCleanExportFiles())
    const validEnv = {
      CS_RELEASE_AUTHORS: AUTHOR_SPEC,
      CS_RELEASE_EXCLUDED_COMMITS: src.excludedCommits.join(","),
      CS_RELEASE_EXCLUDED_NAMES: EXCLUDED_NAME_RE,
    }
    try {
      // Missing each clean-room env var individually fails closed
      for (const omitKey of [
        "CS_RELEASE_AUTHORS",
        "CS_RELEASE_EXCLUDED_COMMITS",
        "CS_RELEASE_EXCLUDED_NAMES",
      ] as const) {
        const partialEnv = { ...validEnv, [omitKey]: "" }
        expect(
          releaseCheck({ exportDir: expDir, sourceRepo: src.dir, initialExport: true, env: partialEnv })
            .ok,
          `expected missing ${omitKey} to fail`,
        ).toBe(false)
      }
      // Missing --source-repo fails in release mode
      expect(
        releaseCheck({ exportDir: expDir, initialExport: true, env: validEnv }).ok,
      ).toBe(false)
      // Fewer than 3 distinct full-length ids fails
      expect(
        releaseCheck({
          exportDir: expDir,
          sourceRepo: src.dir,
          initialExport: true,
          env: {
            ...validEnv,
            CS_RELEASE_EXCLUDED_COMMITS: `${src.excludedCommits[0]},${src.excludedCommits[0]},${src.excludedCommits[1]}`,
          },
        }).ok,
      ).toBe(false)
      // Non-ancestor commit fails
      writeFileSync(path.join(src.dir, "after.ts"), "export const after = 1\n", "utf8")
      git(src.dir, ["add", "-A"])
      git(src.dir, ["commit", "-m", "after baseline"])
      const afterSha = git(src.dir, ["rev-parse", "HEAD"])
      expect(
        releaseCheck({
          exportDir: expDir,
          sourceRepo: src.dir,
          initialExport: true,
          env: {
            ...validEnv,
            CS_RELEASE_EXCLUDED_COMMITS: [
              src.excludedCommits[0],
              src.excludedCommits[1],
              afterSha,
            ].join(","),
          },
        }).ok,
      ).toBe(false)

      // Explicit --public-ci skips line comparison loudly
      const pubRes = releaseCheck({
        exportDir: expDir,
        publicCi: true,
        env: { CS_RELEASE_AUTHORS: AUTHOR_SPEC },
      })
      expect(pubRes.ok, pubRes.errors.join("\n")).toBe(true)
      expect(pubRes.skips.some((s) => s.includes("skipped"))).toBe(true)
    } finally {
      rmSync(src.dir, { recursive: true, force: true })
      rmSync(expDir, { recursive: true, force: true })
    }
  })

  it("AC-4: --initial-export runs after the export commit and refuses more than one commit or a configured remote", () => {
    const src = makeFixtureSourceRepo()
    const baseEnv = {
      CS_RELEASE_AUTHORS: AUTHOR_SPEC,
      CS_RELEASE_EXCLUDED_COMMITS: src.excludedCommits.join(","),
      CS_RELEASE_EXCLUDED_NAMES: EXCLUDED_NAME_RE,
    }
    const expDir = buildExportRepo(makeCleanExportFiles())
    try {
      // 2 commits -> fails
      writeFileSync(path.join(expDir, "src/second.ts"), "export const two = 2\n", "utf8")
      git(expDir, ["add", "-A"])
      git(expDir, ["commit", "-m", "second commit"])
      expect(
        releaseCheck({ exportDir: expDir, sourceRepo: src.dir, initialExport: true, env: baseEnv }).ok,
      ).toBe(false)

      // Configured remote -> fails
      const remoteDir = buildExportRepo(makeCleanExportFiles())
      try {
        git(remoteDir, ["remote", "add", "origin", "https://example.invalid/repo.git"])
        expect(
          releaseCheck({ exportDir: remoteDir, sourceRepo: src.dir, initialExport: true, env: baseEnv }).ok,
        ).toBe(false)
      } finally {
        rmSync(remoteDir, { recursive: true, force: true })
      }
    } finally {
      rmSync(src.dir, { recursive: true, force: true })
      rmSync(expDir, { recursive: true, force: true })
    }
  })

  it("AC-4: a clean export passes and carries the shipped eval data", () => {
    const src = makeFixtureSourceRepo()
    const baseEnv = {
      CS_RELEASE_AUTHORS: AUTHOR_SPEC,
      CS_RELEASE_EXCLUDED_COMMITS: src.excludedCommits.join(","),
      CS_RELEASE_EXCLUDED_NAMES: EXCLUDED_NAME_RE,
    }
    const cleanDir = buildExportRepo(makeCleanExportFiles())
    const privateRecDir = buildExportRepo(
      makeCleanExportFiles({ "eval/recordings/private-corpus/doc1.json": "{}" }),
    )
    try {
      const okRes = releaseCheck({
        exportDir: cleanDir,
        sourceRepo: src.dir,
        initialExport: true,
        env: baseEnv,
      })
      expect(okRes.errors).toEqual([])
      expect(okRes.ok).toBe(true)
      expect(existsSync(path.join(cleanDir, "eval/runs/run-1.json"))).toBe(true)
      expect(existsSync(path.join(cleanDir, "eval/gates.json"))).toBe(true)
      expect(existsSync(path.join(cleanDir, "eval/recordings/t1/sample.json"))).toBe(true)

      const badRes = releaseCheck({
        exportDir: privateRecDir,
        sourceRepo: src.dir,
        initialExport: true,
        env: baseEnv,
      })
      expect(badRes.ok).toBe(false)
    } finally {
      rmSync(src.dir, { recursive: true, force: true })
      rmSync(cleanDir, { recursive: true, force: true })
      rmSync(privateRecDir, { recursive: true, force: true })
    }
  })

  it("AC-4: --smoke reports placeholder files as warnings and still fails every other condition", () => {
    const src = makeFixtureSourceRepo()
    const baseEnv = {
      CS_RELEASE_AUTHORS: AUTHOR_SPEC,
      CS_RELEASE_EXCLUDED_COMMITS: src.excludedCommits.join(","),
      CS_RELEASE_EXCLUDED_NAMES: EXCLUDED_NAME_RE,
    }
    const placeholderDir = buildExportRepo(
      makeCleanExportFiles({
        "eval/calibration/strength.json": JSON.stringify({ placeholder: true }),
      }),
    )
    const placeholderPlusEnvDir = buildExportRepo(
      makeCleanExportFiles({
        "eval/calibration/strength.json": JSON.stringify({ placeholder: true }),
        ".env.local": "SECRET=1\n",
      }),
    )
    try {
      const smokeOk = releaseCheck({
        exportDir: placeholderDir,
        sourceRepo: src.dir,
        initialExport: true,
        smoke: true,
        env: baseEnv,
      })
      expect(smokeOk.ok, smokeOk.errors.join("\n")).toBe(true)
      expect(smokeOk.warnings.length).toBeGreaterThan(0)

      const releaseFail = releaseCheck({
        exportDir: placeholderDir,
        sourceRepo: src.dir,
        initialExport: true,
        smoke: false,
        env: baseEnv,
      })
      expect(releaseFail.ok).toBe(false)

      const smokeOtherFail = releaseCheck({
        exportDir: placeholderPlusEnvDir,
        sourceRepo: src.dir,
        initialExport: true,
        smoke: true,
        env: baseEnv,
      })
      expect(smokeOtherFail.ok).toBe(false)
    } finally {
      rmSync(src.dir, { recursive: true, force: true })
      rmSync(placeholderDir, { recursive: true, force: true })
      rmSync(placeholderPlusEnvDir, { recursive: true, force: true })
    }
  })

  it("AC-4: release-export.sh forwards --smoke, --source-repo, --attest and --final to its embedded check", () => {
    const src = makeFixtureSourceRepo()
    const workFiles = makeCleanExportFiles({
      "eval/calibration/strength.json": JSON.stringify({ placeholder: true }),
    })
    for (const [rel, content] of Object.entries(workFiles)) {
      const full = path.join(src.dir, rel)
      mkdirSync(path.dirname(full), { recursive: true })
      writeFileSync(full, content, "utf8")
    }
    git(src.dir, ["add", "-A"])
    git(src.dir, ["commit", "-m", "add exportable files"])

    const stamp = String(Date.now())
    const outSmoke = path.join(os.tmpdir(), `exhibit-sh-smoke-${stamp}`)
    const outRelease = path.join(os.tmpdir(), `exhibit-sh-rel-${stamp}`)
    const outFinal = path.join(os.tmpdir(), `exhibit-sh-fin-${stamp}`)
    const attestDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-sh-att-"))
    const env = {
      ...process.env,
      CS_RELEASE_AUTHORS: AUTHOR_SPEC,
      CS_RELEASE_EXCLUDED_COMMITS: src.excludedCommits.join(","),
      CS_RELEASE_EXCLUDED_NAMES: EXCLUDED_NAME_RE,
      GIT_AUTHOR_NAME: OWNER_NAME,
      GIT_AUTHOR_EMAIL: OWNER_EMAIL,
      GIT_COMMITTER_NAME: OWNER_NAME,
      GIT_COMMITTER_EMAIL: OWNER_EMAIL,
    }
    try {
      const smokeRes = spawnSync(
        "bash",
        [EXPORT_SCRIPT, outSmoke, "--smoke", "--source-repo", src.dir],
        { cwd: ROOT, encoding: "utf8", env },
      )
      expect(smokeRes.status, `${smokeRes.stdout}\n${smokeRes.stderr}`).toBe(0)

      const relRes = spawnSync("bash", [EXPORT_SCRIPT, outRelease, "--source-repo", src.dir], {
        cwd: ROOT,
        encoding: "utf8",
        env,
      })
      expect(relRes.status).not.toBe(0)

      const finRes = spawnSync(
        "bash",
        [EXPORT_SCRIPT, outFinal, "--final", "--attest", attestDir, "--source-repo", src.dir],
        { cwd: ROOT, encoding: "utf8", env },
      )
      expect(finRes.status).not.toBe(0)
    } finally {
      rmSync(src.dir, { recursive: true, force: true })
      rmSync(outSmoke, { recursive: true, force: true })
      rmSync(outRelease, { recursive: true, force: true })
      rmSync(outFinal, { recursive: true, force: true })
      rmSync(attestDir, { recursive: true, force: true })
    }
  })

  it("AC-1: release:check --final refuses an export unless M0-M11 and MU are closed and records its identity", () => {
    const src = makeFixtureSourceRepo()
    const attestDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-fin-att-"))
    const baseEnv = {
      CS_RELEASE_AUTHORS: AUTHOR_SPEC,
      CS_RELEASE_EXCLUDED_COMMITS: src.excludedCommits.join(","),
      CS_RELEASE_EXCLUDED_NAMES: EXCLUDED_NAME_RE,
    }
    const allMilestoneIds = ["M0", "M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9", "M10", "MU", "M11"]

    // Planted: M11 open -> fails --final
    const openM11Cfg = {
      milestones: allMilestoneIds.map((id) => ({
        id,
        requires: { milestones: [], merges: [], records: [] },
        closedAt: id === "M11" ? null : "2026-12-24T00:00:00Z",
        commit: id === "M11" ? null : "abc",
        mergeShas: [],
      })),
      criteria: {},
      r7: [],
    }
    const openExp = buildExportRepo(
      makeCleanExportFiles({ "criteria.milestones.json": JSON.stringify(openM11Cfg, null, 2) }),
    )
    try {
      const openRes = releaseCheck({
        exportDir: openExp,
        sourceRepo: src.dir,
        initialExport: true,
        finalRelease: true,
        attestDir,
        env: baseEnv,
      })
      expect(openRes.ok).toBe(false)
      expect(openRes.errors.join("\n")).toContain("M11")

      // All M0-M11 and MU closed, source repo has open port-map row -> fails naming the row
      const closedAllCfg = {
        milestones: allMilestoneIds.map((id) => ({
          id,
          requires: { milestones: [], merges: [], records: id === "M0" ? ["attest:AC-6"] : [] },
          closedAt: "2026-12-24T00:00:00Z",
          commit: "abc",
          mergeShas: [],
        })),
        criteria: {
          "AC-6": { tag: "v1", milestone: "M0", attest: true, attestOnly: true, attestParts: ["AC-6"] },
        },
        r7: [],
      }
      writeFileSync(path.join(attestDir, "AC-6.json"), JSON.stringify({ id: "AC-6" }), "utf8")

      mkdirSync(path.join(src.dir, "tests/fixtures"), { recursive: true })
      writeFileSync(
        path.join(src.dir, "tests/fixtures/legacy-port-map.json"),
        JSON.stringify([{ file: "tests/legacy.spec.ts", title: "still open row", wave: "W09", status: "open" }]),
        "utf8",
      )
      const closedExp = buildExportRepo(
        makeCleanExportFiles({ "criteria.milestones.json": JSON.stringify(closedAllCfg, null, 2) }),
      )
      try {
        const openPortRes = releaseCheck({
          exportDir: closedExp,
          sourceRepo: src.dir,
          initialExport: true,
          finalRelease: true,
          attestDir,
          env: baseEnv,
        })
        expect(openPortRes.ok).toBe(false)
        expect(openPortRes.errors.join("\n")).toContain("still open row")

        // Close port-map row -> --final passes and writes export.json to attestDir
        writeFileSync(
          path.join(src.dir, "tests/fixtures/legacy-port-map.json"),
          JSON.stringify([{ file: "tests/legacy.spec.ts", title: "still open row", wave: "dropped", status: "dropped" }]),
          "utf8",
        )
        const passRes = releaseCheck({
          exportDir: closedExp,
          sourceRepo: src.dir,
          initialExport: true,
          finalRelease: true,
          attestDir,
          env: baseEnv,
        })
        expect(passRes.errors).toEqual([])
        expect(passRes.ok).toBe(true)

        const identityPath = path.join(attestDir, "export.json")
        expect(existsSync(identityPath)).toBe(true)
        const identity = JSON.parse(readFileSync(identityPath, "utf8")) as {
          readonly integrationCommit: string
          readonly exportCommit: string
          readonly tree: string
        }
        expect(identity.integrationCommit).toMatch(/^[0-9a-f]{40}$/)
        expect(identity.exportCommit).toMatch(/^[0-9a-f]{40}$/)
        expect(identity.tree).toMatch(/^[0-9a-f]{40}$/)
      } finally {
        rmSync(closedExp, { recursive: true, force: true })
      }
    } finally {
      rmSync(src.dir, { recursive: true, force: true })
      rmSync(openExp, { recursive: true, force: true })
      rmSync(attestDir, { recursive: true, force: true })
    }
  })

  it("tooling: allowlist glob matching handles ** across nested directories while keeping single * within one directory", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-glob-"))
    try {
      mkdirSync(path.join(dir, "release"), { recursive: true })
      writeFileSync(
        path.join(dir, "release/allowlist.txt"),
        ["a/**/*.ts", "b/**", "c/**.ts", "d/*.ts"].join("\n") + "\n",
        "utf8",
      )
      const patterns = loadAllowlist(dir)
      const matches = (p: string): boolean => patterns.some((re) => re.test(p))

      expect(matches("a/d.ts")).toBe(true)
      expect(matches("a/b/c/d.ts")).toBe(true)
      expect(matches("a/b/c/d.js")).toBe(false)

      expect(matches("b/x.ts")).toBe(true)
      expect(matches("b/x/y/z.ts")).toBe(true)

      expect(matches("c/x/y/z.ts")).toBe(true)

      expect(matches("d/file.ts")).toBe(true)
      expect(matches("d/b/c.ts")).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("tooling: release-export.sh exports deeply nested ** paths and excludes nested paths under single *", () => {
    const src = makeFixtureSourceRepo()
    const baseFiles = makeCleanExportFiles({
      "release/allowlist.txt": [
        makeCleanExportFiles()["release/allowlist.txt"].trim(),
        "pkg/**/*.ts",
        "single/*.ts",
      ].join("\n") + "\n",
      "src/nested/deep/file.ts": "export const deep = 1\n",
      "pkg/b/c/d.ts": "export const pkgDeep = 2\n",
      "single/top.ts": "export const top = 3\n",
      "single/b/c.ts": "export const excluded = 4\n",
    })
    for (const [rel, content] of Object.entries(baseFiles)) {
      const full = path.join(src.dir, rel)
      mkdirSync(path.dirname(full), { recursive: true })
      writeFileSync(full, content, "utf8")
    }
    git(src.dir, ["add", "-A"])
    git(src.dir, ["commit", "-m", "add nested glob fixture files"])

    const outDir = path.join(os.tmpdir(), `exhibit-sh-glob-${String(Date.now())}`)
    const env = {
      ...process.env,
      CS_RELEASE_AUTHORS: AUTHOR_SPEC,
      CS_RELEASE_EXCLUDED_COMMITS: src.excludedCommits.join(","),
      CS_RELEASE_EXCLUDED_NAMES: EXCLUDED_NAME_RE,
      GIT_AUTHOR_NAME: OWNER_NAME,
      GIT_AUTHOR_EMAIL: OWNER_EMAIL,
      GIT_COMMITTER_NAME: OWNER_NAME,
      GIT_COMMITTER_EMAIL: OWNER_EMAIL,
    }
    try {
      const res = spawnSync("bash", [EXPORT_SCRIPT, outDir, "--source-repo", src.dir], {
        cwd: ROOT,
        encoding: "utf8",
        env,
      })
      expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0)
      expect(existsSync(path.join(outDir, "src/nested/deep/file.ts"))).toBe(true)
      expect(existsSync(path.join(outDir, "pkg/b/c/d.ts"))).toBe(true)
      expect(existsSync(path.join(outDir, "single/top.ts"))).toBe(true)
      expect(existsSync(path.join(outDir, "single/b/c.ts"))).toBe(false)
    } finally {
      rmSync(src.dir, { recursive: true, force: true })
      rmSync(outDir, { recursive: true, force: true })
    }
  })

  it("tooling: allowlisted mutation manifests target only non-private allowlisted files", () => {
    const allowlist = loadAllowlist(ROOT)
    const mutDir = path.join(ROOT, "tests/mutations")
    const allowlistedMutFiles = readdirSync(mutDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => `tests/mutations/${f}`)
      .filter((rel) => allowlist.some((re) => re.test(rel)))
    expect(allowlistedMutFiles.length).toBeGreaterThan(0)
    const invalidTargets: string[] = []
    for (const rel of allowlistedMutFiles) {
      const entries = JSON.parse(readFileSync(path.join(ROOT, rel), "utf8")) as readonly { readonly id: string; readonly file: string }[]
      for (const entry of entries) {
        if (entry.file.startsWith("private/") || !allowlist.some((re) => re.test(entry.file))) {
          invalidTargets.push(`${rel}:${entry.id}->${entry.file}`)
        }
      }
    }
    expect(invalidTargets).toEqual([])
  })

  it("tooling: manifest validators export cleanly", () => {
    expect(typeof validatePdfManifest).toBe("function")
    expect(typeof validateSampleManifest).toBe("function")
  })
})
