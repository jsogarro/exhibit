import { z } from "zod"

import { route } from "../route"

export const PrincipalViewSchema = z.object({
  user: z.object({
    id: z.string(),
    displayName: z.string(),
  }),
  workspace: z.object({
    id: z.string(),
    slug: z.string(),
    name: z.string(),
  }),
  role: z.enum(["owner", "admin", "editor", "viewer"]),
  via: z.literal("local"),
  capabilities: z.object({
    speech: z.object({
      stt: z.boolean(),
      tts: z.boolean(),
    }),
  }),
})

export const meRoute = route({
  method: "GET",
  path: "/v1/me",
  operationId: "getMe",
  permission: "meta:read",
  scope: "read",
  rateClass: "read",
  response: PrincipalViewSchema,
  handler: async ({ services }) => ({
    body: await services.local.getPrincipalView(),
  }),
})
