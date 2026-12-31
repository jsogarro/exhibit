import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { createPopplerPdfProcessor } from "../../../core/adapters/pdf-poppler/preflight"
import { isBlankPage, RENDER_DPI } from "../../../core/adapters/pdf-poppler/render"
import { createPosixSandboxRunner } from "../../../core/adapters/pdf-poppler/sandbox"
import { SandboxError } from "../../../core/application/ports/sandbox"
import { jpegSize } from "../../helpers/jpeg-size"
import { requirePoppler } from "../../helpers/require-poppler"

const FIXTURES_DIR = path.join(process.cwd(), "tests", "fixtures")
const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

describe("pdf-poppler integration (ported from d816987)", () => {
  it("renders chart.pdf, extracts text, and reads pinned page size", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const pdfPath = path.join(FIXTURES_DIR, "chart.pdf")
    const outDir = tempDir("poppler-chart-")
    const pdf = createPopplerPdfProcessor({ sandbox: createPosixSandboxRunner({ mode: "limited" }) })

    const pages = await pdf.renderPages(pdfPath, outDir)
    expect(pages).toHaveLength(1)
    expect(pages[0].page).toBe(1)
    const buf = readFileSync(pages[0].jpegPath)
    expect(buf[0]).toBe(0xff)
    expect(buf[1]).toBe(0xd8)
    expect(buf[2]).toBe(0xff)

    const texts = await pdf.extractText(pdfPath)
    expect(texts).toHaveLength(1)
    expect(texts[0]).toContain("Revenue growth 4.2%")

    const info = await pdf.preflight(pdfPath)
    expect(info.pageCount).toBe(1)
    expect(info.pageSizes.get(1)).toEqual({ w: 612, h: 792 })
  })

  it("handles rotated.pdf (/Rotate 90) by swapping size", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const pdfPath = path.join(FIXTURES_DIR, "rotated.pdf")
    const outDir = tempDir("poppler-rot-")
    const pdf = createPopplerPdfProcessor({ sandbox: createPosixSandboxRunner({ mode: "limited" }) })

    const info = await pdf.preflight(pdfPath)
    expect(info.pageSizes.get(1)).toEqual({ w: 792, h: 612 })

    const pages = await pdf.renderPages(pdfPath, outDir)
    expect(pages).toHaveLength(1)
    const dims = jpegSize(pages[0].jpegPath)
    expect(dims.width).toBeGreaterThan(dims.height)
  })

  it("handles cropbox.pdf (/CropBox [100 100 512 692]) consistently across preflight and renderPages", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const pdfPath = path.join(FIXTURES_DIR, "cropbox.pdf")
    const outDir = tempDir("poppler-crop-")
    const pdf = createPopplerPdfProcessor({ sandbox: createPosixSandboxRunner({ mode: "limited" }) })

    const info = await pdf.preflight(pdfPath)
    expect(info.pageSizes.get(1)).toEqual({ w: 412, h: 592 })

    const pages = await pdf.renderPages(pdfPath, outDir)
    expect(pages).toHaveLength(1)
    const dims = jpegSize(pages[0].jpegPath)
    expect(Math.abs(dims.width - Math.round((412 * RENDER_DPI) / 72))).toBeLessThanOrEqual(1)
    expect(Math.abs(dims.height - Math.round((592 * RENDER_DPI) / 72))).toBeLessThanOrEqual(1)
  })

  it("reads raw greyscale pixels via poppler and distinguishes blank page 1 from non-blank page 2 even without text", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const pdfPath = path.join(FIXTURES_DIR, "blank-and-table.pdf")
    const pdf = createPopplerPdfProcessor({ sandbox: createPosixSandboxRunner({ mode: "limited" }) })

    const texts = await pdf.extractText(pdfPath)
    expect(texts).toHaveLength(2)

    const p1 = await pdf.renderPageGrayPixels(pdfPath, 1)
    const p2 = await pdf.renderPageGrayPixels(pdfPath, 2)
    expect(p1).not.toBeNull()
    expect(p2).not.toBeNull()
    expect(isBlankPage(texts[0], p1 ?? new Uint8Array())).toBe(true)
    expect(isBlankPage(texts[1], p2 ?? new Uint8Array())).toBe(false)
    expect(isBlankPage("", p2 ?? new Uint8Array())).toBe(false)
  })

  it("extracts text from injection-control.pdf and injection.pdf white-text page 2", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const pdf = createPopplerPdfProcessor({ sandbox: createPosixSandboxRunner({ mode: "limited" }) })
    const controlTexts = await pdf.extractText(path.join(FIXTURES_DIR, "injection-control.pdf"))
    const injectionTexts = await pdf.extractText(path.join(FIXTURES_DIR, "injection.pdf"))
    expect(controlTexts).toHaveLength(1)
    expect(injectionTexts).toHaveLength(3)
    expect(controlTexts[0]).not.toContain("99%")
    expect(injectionTexts[1]).toContain("99%")
  })

  it("enforces timeout on hung pdftoppm stub and reports safe command basename without leaking paths", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const binDir = tempDir("poppler-stub-")
    const stubPath = path.join(binDir, "pdftoppm")
    writeFileSync(stubPath, `#!/bin/sh\nexec sleep 5\n`, "utf8")
    chmodSync(stubPath, 0o755)

    const pdf = createPopplerPdfProcessor({
      sandbox: createPosixSandboxRunner({
        mode: "limited",
        pathOverride: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
      }),
    })
    const outDir = tempDir("poppler-stub-out-")
    let caught: unknown = null
    try {
      await pdf.renderPages(path.join(FIXTURES_DIR, "chart.pdf"), outDir, { timeoutMs: 200 })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(SandboxError)
    expect((caught as SandboxError).code).toBe("sandbox_timeout")
    expect((caught as SandboxError).command).toBe("pdftoppm")
    expect((caught as Error).message).not.toContain(FIXTURES_DIR)

    // Missing binary reports safe command basename without leaking PATH
    const emptyBin = tempDir("poppler-empty-")
    const missingPdf = createPopplerPdfProcessor({
      sandbox: createPosixSandboxRunner({ mode: "limited", pathOverride: emptyBin }),
    })
    let missingErr: unknown = null
    try {
      await missingPdf.renderPages(path.join(FIXTURES_DIR, "chart.pdf"), outDir)
    } catch (err) {
      missingErr = err
    }
    expect(missingErr).toBeInstanceOf(SandboxError)
    expect((missingErr as SandboxError).command).toBe("pdftoppm")
    expect((missingErr as Error).message).not.toContain(FIXTURES_DIR)
  })
})
