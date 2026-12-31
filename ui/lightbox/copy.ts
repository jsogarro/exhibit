import { apiClient } from "../api/client"
import { LIGHTBOX_STRINGS as words } from "../strings/lightbox"
import { itemPath, type Item } from "./api"

function escaped(text: string) {
  const span = document.createElement("span")
  span.textContent = text
  return span.innerHTML.replaceAll('"', "&quot;")
}

function dataUrl(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.addEventListener("load", () => { resolve(reader.result as string) })
    reader.addEventListener("error", () => { reject(new Error("Image could not be read")) })
    reader.readAsDataURL(blob)
  })
}

interface ImageParts { png: Promise<Blob>; citation: Promise<string>; title: string }

export function writeImage({ png, citation, title }: ImageParts, write: (items: ClipboardItem[]) => Promise<void>) {
  const html = Promise.all([png.then(dataUrl), citation]).then(([image, caption]) =>
    new Blob(['<figure><img src="' + image + '" alt="' + escaped(title) + '"><figcaption>' + escaped(caption) + "</figcaption></figure>"], { type: "text/html" }))
  const plain = citation.then(text => new Blob([text], { type: "text/plain" }))
  // Browsers may reject the clipboard before consuming its promised representations.
  void Promise.allSettled([html, plain, png])
  const entry = new ClipboardItem({ "image/png": png, "text/plain": plain, "text/html": html })
  return write([entry])
}

export function copyCropUrl(item: Pick<Item, "itemId" | "itemVersionId">) {
  return itemPath(item.itemId, "/export", new URLSearchParams({ format: "png", view: "crop", version: item.itemVersionId }))
}

export async function copyImage(item: Item, show: (message: string) => void) {
  const url = copyCropUrl(item)
  const citation = apiClient
    .requestJson<{ text: string }>(itemPath(item.itemId, "/citation", new URLSearchParams({ version: item.itemVersionId })))
    .then(response => response.data.text)
  try {
    const png = apiClient.requestRaw(url).then(response => response.blob())
    await writeImage({ png, citation, title: item.title }, entries => navigator.clipboard.write(entries))
    show(words.copied + await citation)
  } catch {
    const link = document.createElement("a")
    link.download = ""
    link.href = url
    link.click()
    const text = await citation.catch(() => null)
    show(text ? words.fallback + " " + text : words.fallback)
  }
}

export async function copyLink(show: (message: string) => void) {
  const url = new URL(window.location.href)
  if (!url.searchParams.has("v")) url.searchParams.set("v", "crop")
  try {
    await navigator.clipboard.writeText(url.href)
    show(words.link)
  } catch {
    show(words.linkFailed)
  }
}
