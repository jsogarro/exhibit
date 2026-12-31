import { z } from "zod"

import { generateOpenApiDocument } from "../openapi"
import { type AnyRouteDef, route } from "../route"

export function createOpenApiRoute(getRoutes: () => readonly AnyRouteDef[]): AnyRouteDef {
  return route({
    method: "GET",
    path: "/v1/openapi.json",
    operationId: "getOpenApi",
    permission: "meta:read",
    scope: "read",
    rateClass: "read",
    response: z.object({
      openapi: z.literal("3.1.0"),
      info: z.object({
        title: z.string(),
        version: z.string(),
      }),
      paths: z.record(z.string(), z.record(z.string(), z.unknown())),
      components: z.object({
        schemas: z.record(z.string(), z.unknown()),
      }),
    }),
    handler: () => {
      const doc = generateOpenApiDocument(getRoutes())
      return Promise.resolve({
        body: {
          openapi: doc.openapi,
          info: { ...doc.info },
          paths: { ...doc.paths },
          components: { schemas: { ...doc.components.schemas } },
        },
      })
    },
  })
}
