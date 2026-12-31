import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

const ROOT = process.cwd()
const SCRIPT = path.join(ROOT, "scripts/compat-last-tag.sh")

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim()
}

describe("scripts/compat-last-tag.sh", () => {
  it("AC-12: the last-tag read-path suite runs against a HEAD-migrated database", () => {
    expect(existsSync(SCRIPT)).toBe(true)

    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-compat-"))
    try {
      // 1. Repo with no tag exits 0 printing "no release tag"
      const noTagRepo = path.join(tmp, "no-tag")
      mkdirSync(noTagRepo, { recursive: true })
      git(noTagRepo, ["init", "-q"])
      writeFileSync(path.join(noTagRepo, "README.md"), "# test\n")
      git(noTagRepo, ["add", "."])
      git(noTagRepo, ["commit", "-q", "-m", "init"])

      const noTagRes = spawnSync("bash", [SCRIPT], { cwd: noTagRepo, encoding: "utf8" })
      expect(noTagRes.status).toBe(0)
      expect(noTagRes.stdout + noTagRes.stderr).toMatch(/no release tag/i)

      // 2. Repo with a tag runs that tag's tests/contract read suite against HEAD's DB
      const taggedRepo = path.join(tmp, "tagged")
      mkdirSync(path.join(taggedRepo, "migrations"), { recursive: true })
      mkdirSync(path.join(taggedRepo, "tests/contract"), { recursive: true })
      git(taggedRepo, ["init", "-q"])
      writeFileSync(
        path.join(taggedRepo, "migrations/0001_init.sql"),
        "create table items (id text primary key, title text not null);\n",
      )
      writeFileSync(
        path.join(taggedRepo, "tests/contract/read-compat.mjs"),
        [
          'import Database from "better-sqlite3"',
          "const db = new Database(process.env.CS_COMPAT_DB, { readonly: true })",
          'db.prepare("select id, title from items").all()',
          "db.close()",
        ].join("\n"),
      )
      git(taggedRepo, ["add", "."])
      git(taggedRepo, ["commit", "-q", "-m", "v0.1.0"])
      git(taggedRepo, ["tag", "v0.1.0"])

      // Compatible additive migration on HEAD -> passes
      writeFileSync(
        path.join(taggedRepo, "migrations/0002_add_col.sql"),
        "alter table items add column extra text;\n",
      )
      git(taggedRepo, ["add", "."])
      git(taggedRepo, ["commit", "-q", "-m", "additive migration"])

      const okRes = spawnSync("bash", [SCRIPT], {
        cwd: taggedRepo,
        encoding: "utf8",
        env: { ...process.env, CS_COMPAT_NODE_MODULES: path.join(ROOT, "node_modules") },
      })
      expect(okRes.status, okRes.stdout + okRes.stderr).toBe(0)

      // Breaking migration on HEAD drops column read by tag -> fails
      writeFileSync(
        path.join(taggedRepo, "migrations/0003_drop_title.sql"),
        "alter table items drop column title;\n",
      )
      git(taggedRepo, ["add", "."])
      git(taggedRepo, ["commit", "-q", "-m", "breaking migration"])

      const failRes = spawnSync("bash", [SCRIPT], {
        cwd: taggedRepo,
        encoding: "utf8",
        env: { ...process.env, CS_COMPAT_NODE_MODULES: path.join(ROOT, "node_modules") },
      })
      expect(failRes.status).not.toBe(0)

      // 3. Shallow clone of a repo whose remote has a tag, with no local tags -> exits 1 ("tags not fetched")
      const shallowRepo = path.join(tmp, "shallow")
      git(tmp, ["clone", "--depth", "1", "--no-tags", `file://${taggedRepo}`, shallowRepo])
      expect(git(shallowRepo, ["rev-parse", "--is-shallow-repository"])).toBe("true")
      const shallowRes = spawnSync("bash", [SCRIPT], { cwd: shallowRepo, encoding: "utf8" })
      expect(shallowRes.status).toBe(1)
      expect(shallowRes.stdout + shallowRes.stderr).toMatch(/tags not fetched/i)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
