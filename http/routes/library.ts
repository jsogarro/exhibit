import { z } from "zod"

import { ProblemError } from "../problems"
import { route } from "../route"
import { DocumentSummarySchema } from "./documents"

const LibraryQuerySchema = z.object({
  trash: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
})

const LibraryResponseSchema = z.object({
  data: z.array(DocumentSummarySchema),
})

export const getLibraryRoute = route({
  method: "GET",
  path: "/v1/library",
  operationId: "getLibrary",
  permission: "document:read",
  scope: "read",
  rateClass: "read",
  readOnly: true,
  query: LibraryQuerySchema,
  response: LibraryResponseSchema,
  handler: async ({ principal, query, services }) => {
    if (!services.documents) throw new ProblemError(500, "internal", "Documents service unavailable")
    const res = await services.documents.listLibrary(principal, { trash: query.trash })
    return { status: 200, body: LibraryResponseSchema.parse(res) }
  },
})
