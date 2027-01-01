import { z } from "zod"

import { ProblemError } from "../problems"
import { route } from "../route"

const AssetParamsSchema = z.object({
  id: z.string().min(1),
})

const CropQuerySchema = z.object({
  w: z.preprocess(
    (v) => (v === undefined || v === "" ? undefined : Number(v)),
    z.number().positive().optional(),
  ),
  download: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
  version: z.string().min(1).optional(),
})

function toBinaryResponse(result: {
  readonly status: 200 | 206
  readonly body: Uint8Array | ReadableStream<Uint8Array>
  readonly headers: Readonly<Record<string, string>>
}): Response {
  const bodyInit: BodyInit =
    result.body instanceof Uint8Array ? Buffer.from(result.body) : result.body
  return new Response(bodyInit, {
    status: result.status,
    headers: new Headers(result.headers),
  })
}

export const getAssetRoute = route({
  method: "GET",
  path: "/v1/assets/{id}",
  operationId: "getAsset",
  permission: "document:read",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  params: AssetParamsSchema,
  response: z.unknown(),
  handler: async ({ principal, params, request, services }) => {
    if (!services.assets) {
      throw new ProblemError(500, "internal", "Assets service unavailable")
    }
    const res = await services.assets.getAsset(principal, params.id, {
      rangeHeader: request.headers.get("range"),
    })
    if (!res) {
      throw new ProblemError(404, "not_found", { title: "Asset not found", detail: "Asset not found" })
    }
    return { rawResponse: toBinaryResponse(res) }
  },
})

export const getItemCropRoute = route({
  method: "GET",
  path: "/v1/items/{id}/crop",
  operationId: "getItemCrop",
  permission: "document:read",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  params: AssetParamsSchema,
  query: CropQuerySchema,
  response: z.unknown(),
  handler: async ({ principal, params, query, services }) => {
    if (!services.assets) {
      throw new ProblemError(500, "internal", "Assets service unavailable")
    }
    const res = await services.assets.getItemCrop(principal, params.id, {
      width: query.w,
      download: query.download,
      versionId: query.version,
    })
    if (!res) {
      throw new ProblemError(404, "not_found", { title: "Crop not found", detail: "Item crop not found" })
    }
    return { rawResponse: toBinaryResponse(res) }
  },
})
