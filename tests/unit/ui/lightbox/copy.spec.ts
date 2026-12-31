import { it, expect, vi, afterEach } from "vitest"
import type { Item } from "../../../../ui/lightbox/api"
import { copyImage, writeImage } from "../../../../ui/lightbox/copy"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const SAMPLE_ITEM: Item = {
  itemId: "itm_vtest",
  itemVersionId: "itv_v1_pinned",
  documentId: "doc_1",
  documentVersionId: "dv_v1",
  documentTitle: "Financial Stability Report",
  publisherName: "Fed",
  seriesName: "FSR",
  editionLabel: "Nov 2025",
  editionPeriod: "2025-11-01",
  pageNo: 4,
  ordinal: 0,
  kind: "chart",
  title: "Corporate Debt Ratio (v1)",
  titlePrinted: true,
  summary: "v1 summary",
  status: "superseded",
  cropSha256: null,
  pageImageSha256: null,
  supersededBy: "itv_v2_live",
}

it("copy: ClipboardItem is constructed synchronously with promised PNG, plain text and escaped HTML", async () => {
  const constructed = vi.fn()
  vi.stubGlobal("ClipboardItem", function ClipboardEntry(parts: Record<string, Promise<Blob>>) { constructed(parts) })
  const png = Promise.resolve(new Blob(["png"], { type: "image/png" }))
  const write = vi.fn().mockResolvedValue(undefined)
  const result = writeImage({ png, citation: Promise.resolve("A & B"), title: "<hostile>" }, write)
  expect(constructed).toHaveBeenCalledTimes(1)
  const parts = constructed.mock.calls[0][0] as Record<string, Promise<Blob>>
  expect(parts["image/png"]).toBe(png)
  expect((await parts["text/plain"]).type).toBe("text/plain")
  const htmlBlob = await parts["text/html"]
  const html = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.addEventListener("load", () => { resolve(reader.result as string) })
    reader.addEventListener("error", () => { reject(new Error("HTML blob read failed")) })
    reader.readAsText(htmlBlob)
  })
  expect(html).toContain("&lt;hostile&gt;")
  expect(html).toContain("data:image/png;base64,")
  expect(html).toContain("A &amp; B")
  await result
})

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input
  return input instanceof URL ? input.href : input.url
}

it("copy: copyImage pins both PNG crop and citation requests to item.itemVersionId", async () => {
  const seenUrls: string[] = []
  vi.stubGlobal("ClipboardItem", function ClipboardEntry(parts: Record<string, Promise<Blob>>) { return parts })
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
    const url = requestUrl(input)
    seenUrls.push(url)
    if (url.includes("/citation")) {
      return Promise.resolve(Response.json({ text: "Corporate Debt Ratio (v1) - Financial Stability Report, p. 4" }))
    }
    return Promise.resolve(new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "Content-Type": "image/png" } }))
  }))
  const write = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } })

  const show = vi.fn()
  await copyImage(SAMPLE_ITEM, show)

  expect(seenUrls).toContain("/v1/items/itm_vtest/export?format=png&view=crop&version=itv_v1_pinned")
  expect(seenUrls).toContain("/v1/items/itm_vtest/citation?version=itv_v1_pinned")
  expect(show).toHaveBeenCalledWith("Copied image with citation: Corporate Debt Ratio (v1) - Financial Stability Report, p. 4")
})

it("copy: clipboard-denied fallback downloads the exact versioned PNG without clobbering server filename and reports versioned citation", async () => {
  vi.stubGlobal("ClipboardItem", function ClipboardEntry(parts: Record<string, Promise<Blob>>) { return parts })
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
    const url = requestUrl(input)
    if (url.includes("/citation")) {
      return Promise.resolve(Response.json({ text: "Corporate Debt Ratio (v1) - Financial Stability Report, p. 4" }))
    }
    return Promise.resolve(new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "Content-Type": "image/png" } }))
  }))
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { write: vi.fn().mockRejectedValue(new DOMException("Denied", "NotAllowedError")) },
  })

  const clicked: { href: string; download: string }[] = []
  const origCreate = document.createElement.bind(document)
  vi.spyOn(document, "createElement").mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    const el = origCreate(tag, options)
    if (tag === "a") {
      const anchor = el as HTMLAnchorElement
      anchor.click = () => {
        clicked.push({ href: anchor.getAttribute("href") ?? "", download: anchor.getAttribute("download") ?? "__missing__" })
      }
    }
    return el
  }) as typeof document.createElement)

  const show = vi.fn()
  await copyImage(SAMPLE_ITEM, show)

  expect(clicked).toEqual([
    { href: "/v1/items/itm_vtest/export?format=png&view=crop&version=itv_v1_pinned", download: "" },
  ])
  expect(show).toHaveBeenCalledWith(
    "Couldn't copy; downloaded the image instead. Corporate Debt Ratio (v1) - Financial Stability Report, p. 4",
  )
})
