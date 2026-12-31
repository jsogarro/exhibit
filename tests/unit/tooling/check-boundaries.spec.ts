import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { checkBoundaries } from "../../../scripts/check-boundaries"

const ROOT = process.cwd()

function withFixtureTree(
  files: Readonly<Record<string, string>>,
  fn: (dir: string) => void,
): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-bounds-"))
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel)
      mkdirSync(path.dirname(full), { recursive: true })
      writeFileSync(full, content, "utf8")
    }
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("check:boundaries", () => {
  it("AC-2: each planted import violation fails", () => {
    const violations: readonly { readonly name: string; readonly files: Record<string, string> }[] = [
      {
        name: "domain imports node:*",
        files: {
          "core/domain/bad.ts": 'import fs from "node:fs"\nexport const x = fs\n',
        },
      },
      {
        name: "domain imports non-zod package",
        files: {
          "core/domain/bad.ts": 'import Database from "better-sqlite3"\nexport const x = Database\n',
        },
      },
      {
        name: "application imports adapters",
        files: {
          "core/adapters/store.ts": "export const store = 1\n",
          "core/application/svc.ts": 'import { store } from "../adapters/store"\nexport const s = store\n',
        },
      },
      {
        name: "http imports core/adapters",
        files: {
          "core/adapters/store.ts": "export const store = 1\n",
          "http/routes/bad.ts": 'import { store } from "../../core/adapters/store"\nexport const s = store\n',
        },
      },
      {
        name: "cli imports better-sqlite3",
        files: {
          "cli/bad.ts": 'import Database from "better-sqlite3"\nexport const d = Database\n',
        },
      },
      {
        name: "non-compose core imports core/adapters",
        files: {
          "core/adapters/store.ts": "export const store = 1\n",
          "core/other.ts": 'import { store } from "./adapters/store"\nexport const s = store\n',
        },
      },
      {
        name: "core imports http",
        files: {
          "http/routes/index.ts": "export const routes = []\n",
          "core/application/bad.ts": 'import { routes } from "../../http/routes/index"\nexport const r = routes\n',
        },
      },
      {
        name: "core imports bench/eval/scripts/next/app",
        files: {
          "core/application/bad.ts": 'import Link from "next/link"\nexport const l = Link\n',
        },
      },
      {
        name: "http imports next/*",
        files: {
          "http/routes/bad.ts": 'import { NextResponse } from "next/server"\nexport const r = NextResponse\n',
        },
      },
      {
        name: "Services member typed from core/adapters or storage port",
        files: {
          "core/adapters/catalog-sqlite/index.ts": "export interface SqliteCatalog { readonly ok: boolean }\n",
          "core/application/ports/catalog.ts": "export interface CatalogStore { readonly ok: boolean }\n",
          "core/compose.ts": [
            'import type { SqliteCatalog } from "./adapters/catalog-sqlite/index"',
            'import type { CatalogStore } from "./application/ports/catalog"',
            "export interface Services {",
            "  readonly badAdapter: SqliteCatalog",
            "  readonly badPort: CatalogStore",
            "}",
          ].join("\n"),
        },
      },
      {
        name: "ui imports core",
        files: {
          "core/domain/stats.ts": "export const x = 1\n",
          "ui/shell/bad.ts": 'import { x } from "../../core/domain/stats"\nexport const y = x\n',
        },
      },
      {
        name: "app/(gallery) imports outside allowed roots",
        files: {
          "core/config/load.ts": "export const load = () => ({})\n",
          "app/(gallery)/page.tsx": 'import { load } from "../../core/config/load"\nexport default function Page() { return load() }\n',
        },
      },
      {
        name: "ui imports app",
        files: {
          "app/layout.tsx": "export default function L() { return null }\n",
          "ui/shell/bad.ts": 'import L from "../../app/layout"\nexport const x = L\n',
        },
      },
      {
        name: "compose override imported outside tests",
        files: {
          "core/compose-overrides.ts": "export const override = {}\n",
          "app/page.tsx": 'import { override } from "../core/compose-overrides"\nexport const x = override\n',
        },
      },
      {
        name: "alias specifier @/",
        files: {
          "core/application/bad.ts": 'import { x } from "@/core/domain/stats"\nexport const y = x\n',
        },
      },
      {
        name: "alias specifier from tsconfig paths",
        files: {
          "tsconfig.json": JSON.stringify({
            compilerOptions: {
              paths: {
                "@app/*": ["./app/*"],
              },
            },
          }),
          "core/application/bad.ts": 'import { x } from "@app/layout"\nexport const y = x\n',
        },
      },
    ]

    for (const tc of violations) {
      withFixtureTree(tc.files, (dir) => {
        const result = checkBoundaries(dir)
        expect(result.length, `expected boundary violation for: ${tc.name}`).toBeGreaterThan(0)
      })
    }

    withFixtureTree(
      {
        "core/compose.ts": [
          'import type Database from "better-sqlite3"',
          "export interface Services {",
          "  readonly db: Database.Database",
          "}",
        ].join("\n"),
      },
      (dir) => {
        symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"))
        const result = checkBoundaries(dir)
        expect(result.some((v) => v.rule === "services-no-storage-ports")).toBe(true)
      },
    )

    withFixtureTree(
      {
        "core/domain/ok.ts": 'import { z } from "zod"\nexport const s = z.string()\n',
        "ui/shell/ok.ts": 'import AxeBuilder from "@axe-core/playwright"\nexport const a = AxeBuilder\n',
        "app/(gallery)/page.tsx": [
          'import React from "react"',
          'import Link from "next/link"',
          'import { requirePage } from "../_boundary/page-gate"',
          'import { Shell } from "../../ui/shell/AppShell"',
          "export const ok = [React, Link, requirePage, Shell]",
        ].join("\n"),
        "app/_boundary/page-gate.ts": "export const requirePage = () => true\n",
        "ui/shell/AppShell.tsx": "export const Shell = () => null\n",
      },
      (dir) => {
        const result = checkBoundaries(dir)
        expect(result).toEqual([])
      },
    )
  })

  it("AC-2: new Database( is allowed only in the SQLite adapters, the vacuum entry and bench", () => {
    const forbidden: readonly { readonly name: string; readonly files: Record<string, string> }[] = [
      {
        name: "queue-sqlite calls new Database(",
        files: {
          "core/adapters/queue-sqlite/index.ts":
            'import Database from "better-sqlite3"\nexport const d = new Database(":memory:")\n',
        },
      },
      {
        name: "blob-fs calls new Database(",
        files: {
          "core/adapters/blob-fs/index.ts":
            'import Database from "better-sqlite3"\nexport const d = new Database(":memory:")\n',
        },
      },
      {
        name: "catalog-sqlite non-writer opens writable Database",
        files: {
          "core/adapters/catalog-sqlite/rogue.ts":
            'import Database from "better-sqlite3"\nexport const d = new Database("x.db")\n',
        },
      },
      {
        name: "worker calls new Database(",
        files: {
          "worker/bad.ts":
            'import Database from "better-sqlite3"\nexport const d = new Database("x.db")\n',
        },
      },
    ]

    for (const tc of forbidden) {
      withFixtureTree(tc.files, (dir) => {
        const result = checkBoundaries(dir)
        expect(result.length, `expected boundary violation for: ${tc.name}`).toBeGreaterThan(0)
      })
    }

    withFixtureTree(
      {
        "core/adapters/catalog-sqlite/writer.ts":
          'import Database from "better-sqlite3"\nexport const open = (p: string) => new Database(p)\n',
        "core/adapters/catalog-sqlite/files.ts":
          'import Database from "better-sqlite3"\nexport const open = (p: string) => new Database(p, { readonly: true })\n',
        "core/adapters/catalog-sqlite/vacuum-worker.ts":
          'import Database from "better-sqlite3"\nexport const open = (p: string) => new Database(p)\n',
        "core/adapters/catalog-sqlite/read.ts":
          'import Database from "better-sqlite3"\nexport const open = (p: string) => new Database(p, { readonly: true })\n',
        "core/adapters/search-sqlite/index.ts":
          'import Database from "better-sqlite3"\nexport const open = (p: string) => new Database(p)\n',
        "core/adapters/embed-cache/index.ts":
          'import Database from "better-sqlite3"\nexport const open = (p: string) => new Database(p)\n',
        "bench/vector/run.ts":
          'import Database from "better-sqlite3"\nexport const open = (p: string) => new Database(p)\n',
      },
      (dir) => {
        const result = checkBoundaries(dir)
        expect(result).toEqual([])
      },
    )
  })
})
