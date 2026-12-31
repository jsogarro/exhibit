import { describe, expect, it } from "vitest"

import { validateSampleManifest } from "../../../scripts/release-check"

const ROOT = process.cwd()

describe("sample-corpus/manifest.json", () => {
  it("AC-4: sample-corpus/manifest.json rows validate (licence, URL, retrieval date, sha256)", () => {
    const real = validateSampleManifest(ROOT)
    expect(real.errors).toEqual([])
    expect(real.ok).toBe(true)

    const bad = validateSampleManifest(ROOT, {
      version: 1,
      files: [
        {
          path: "sample-corpus/doc1.pdf",
          title: "Sample Report",
          publisher: "Public Agency",
          url: "https://example.org/doc1.pdf",
          retrievedAt: "2026-12-24",
          licence: "",
          sha256: "a".repeat(64),
        },
      ],
    })
    expect(bad.ok).toBe(false)
    expect(bad.errors.join("\n")).toMatch(/licence/i)
  })
})
