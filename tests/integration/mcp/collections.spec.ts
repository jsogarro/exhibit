import { expect, it } from "vitest"
import { generateOpenApiDocument } from "../../../http/openapi"
import { V1_ROUTES } from "../../../http/routes"
import { buildMcpToolRegistry, invokeMcpTool } from "../../../mcp/tools"
import { memberFixture } from "../../fixtures/catalog/members/seed"

it("AC-58@M8: list_collections and get_collection equal the REST data and their input schemas equal the REST schemas", async (ctx) => {
  const h = await memberFixture(ctx)
  const tools = buildMcpToolRegistry(V1_ROUTES)
  const paths = generateOpenApiDocument(V1_ROUTES).paths
  for (const name of ["list_collections", "get_collection"]) {
    const get = name === "get_collection"
    const tool = tools.find((t) => t.name === name)
    expect(tool?.readOnly).toBe(true)
    const op = paths[get ? "/v1/collections/{id}" : "/v1/collections"].get as {
      parameters?: { name: string; schema: unknown; required?: boolean }[]
    }
    const params = op.parameters ?? []
    const required = params.filter((p) => p.required).map((p) => p.name)
    expect(tool?.inputSchema).toEqual({
      type: "object",
      properties: Object.fromEntries(params.map((p) => [p.name, p.schema])),
      ...(required.length ? { required } : {}),
    })
    const res = await invokeMcpTool({
      tools,
      name,
      args: get ? { id: h.collection } : {},
      principal: h.principal,
      services: h.container.services,
      sseHub: h.container.sseHub,
      requestId: "test",
    })
    const rest = await h.request("GET", get ? h.board : "collections")
    expect(rest.status).toBe(200)
    expect(res.data).toEqual(await rest.json())
  }
})
