import type { Principal } from "../core/application/local/principal"
import type { Services } from "../core/compose"
import type { Id } from "../core/domain/ids"

export interface McpResourceTemplate {
  readonly uriTemplate: string
  readonly name: string
  readonly description: string
  readonly mimeType: string
}

export const MCP_RESOURCE_TEMPLATES: readonly McpResourceTemplate[] = [
  {
    uriTemplate: "chart-search://item/{id}",
    name: "item",
    description: "Resolved item detail JSON (matches GET /v1/items/{id})",
    mimeType: "application/json",
  },
  {
    uriTemplate: "chart-search://item/{id}/crop",
    name: "item_crop",
    description: "Original item crop image bytes (matches GET /v1/items/{id}/crop)",
    mimeType: "image/jpeg",
  },
]

export interface McpResourceContent {
  readonly uri: string
  readonly mimeType: string
  readonly text?: string
  readonly blob?: string
}

const ITEM_URI_RE = /^chart-search:\/\/item\/([^/]+)$/
const CROP_URI_RE = /^chart-search:\/\/item\/([^/]+)\/crop$/

async function readItemCropResource(
  uri: string,
  itemId: string,
  params: { readonly principal: Principal; readonly services: Services },
): Promise<McpResourceContent> {
  if (!params.services.assets) throw new Error("Assets service unavailable")
  const crop = await params.services.assets.getItemCrop(params.principal, itemId, {})
  if (!crop) throw new Error(`Item crop not found: ${itemId}`)
  const buf =
    crop.body instanceof Uint8Array
      ? Buffer.from(crop.body)
      : Buffer.from(await new Response(crop.body).arrayBuffer())
  return { uri, mimeType: crop.headers["Content-Type"] ?? "image/jpeg", blob: buf.toString("base64") }
}

async function readItemJsonResource(
  uri: string,
  itemId: Id<"itm">,
  params: { readonly principal: Principal; readonly services: Services },
): Promise<McpResourceContent> {
  if (!params.services.items) throw new Error("Items service unavailable")
  const resolved = await params.services.items.resolveItem(params.principal, itemId)
  if (!resolved) throw new Error(`Item not found: ${itemId}`)
  return { uri, mimeType: "application/json", text: JSON.stringify(resolved) }
}

export async function readMcpResource(params: {
  readonly uri: string
  readonly principal: Principal
  readonly services: Services
}): Promise<McpResourceContent> {
  const cropMatch = CROP_URI_RE.exec(params.uri)
  if (cropMatch) {
    return readItemCropResource(params.uri, decodeURIComponent(cropMatch[1]), params)
  }
  const itemMatch = ITEM_URI_RE.exec(params.uri)
  if (itemMatch) {
    return readItemJsonResource(params.uri, decodeURIComponent(itemMatch[1]) as Id<"itm">, params)
  }
  throw new Error(`Unsupported MCP resource URI: ${params.uri}`)
}
