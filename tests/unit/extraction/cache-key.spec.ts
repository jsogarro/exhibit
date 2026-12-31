import { describe, expect, it } from "vitest"

import { nodeHasher } from "../../../core/adapters/hash"
import {
  computeExtractionCacheKey,
  computeExtractorFingerprint,
  isReusableArtifactStatus,
  type ExtractorFingerprintInput,
} from "../../../core/application/extraction-cache"

describe("extraction-cache/key", () => {
  it("AC-42: the extraction cache key changes when task rule (rowVersion), model, prompt, schema, renderer or input changes and not otherwise; a prompt edit never returns a cached response", () => {
    const base: ExtractorFingerprintInput = {
      task: "extract.page.detect",
      rowVersion: "row_v1_abc123",
      model: "google/gemini-2.5-flash-lite",
      promptSha: "a".repeat(64),
      schemaSha: "b".repeat(64),
      rendererVersion: "poppler-26.02.0",
      dpi: 120,
    }
    const inputSha = "c".repeat(64)

    const fpBase = computeExtractorFingerprint(base, nodeHasher)
    const keyBase = computeExtractionCacheKey(fpBase, inputSha, nodeHasher)

    // Determinism: identical inputs produce identical fingerprint and cache key
    expect(computeExtractorFingerprint({ ...base }, nodeHasher)).toBe(fpBase)
    expect(computeExtractionCacheKey(fpBase, inputSha, nodeHasher)).toBe(keyBase)
    expect(fpBase).toMatch(/^[0-9a-f]{64}$/)
    expect(keyBase).toMatch(/^[0-9a-f]{64}$/)

    // Every single component must invalidate the fingerprint/key
    const variants: readonly [string, ExtractorFingerprintInput][] = [
      ["task", { ...base, task: "extract.table.cells" }],
      ["rowVersion", { ...base, rowVersion: "row_v2_def456" }],
      ["model", { ...base, model: "google/gemini-2.5-flash" }],
      ["promptSha", { ...base, promptSha: "d".repeat(64) }],
      ["schemaSha", { ...base, schemaSha: "e".repeat(64) }],
      ["rendererVersion", { ...base, rendererVersion: "poppler-26.03.0" }],
      ["dpi", { ...base, dpi: 150 }],
    ]
    for (const [label, variant] of variants) {
      const fpVar = computeExtractorFingerprint(variant, nodeHasher)
      expect(fpVar, `changing ${label} must change extractor fingerprint`).not.toBe(fpBase)
      expect(
        computeExtractionCacheKey(fpVar, inputSha, nodeHasher),
        `changing ${label} must change cache key`,
      ).not.toBe(keyBase)
    }

    // Input change invalidates cache key
    expect(computeExtractionCacheKey(fpBase, "f".repeat(64), nodeHasher)).not.toBe(keyBase)

    // Only ok and blank artifacts are reusable; partial and refused are NEVER reused
    expect(isReusableArtifactStatus("ok")).toBe(true)
    expect(isReusableArtifactStatus("blank")).toBe(true)
    expect(isReusableArtifactStatus("partial")).toBe(false)
    expect(isReusableArtifactStatus("refused")).toBe(false)
    expect(isReusableArtifactStatus("failed")).toBe(false)
  })
})
