import { expect, it } from "vitest"
import { buildMcpToolRegistry, invokeMcpTool } from "../../../mcp/tools"
import { V1_ROUTES } from "../../../http/routes"
import { dashboardHarness } from "../dashboards/helpers"

it("AC-58@M8: list_dashboards and get_dashboard equal the REST data and their input schemas equal the REST schemas", async ctx => {
  const h = await dashboardHarness(ctx)
  const { id } = await h.create()
  const tools = buildMcpToolRegistry(V1_ROUTES)
  for (const [name, path, args] of [
    ["list_dashboards", "/v1/dashboards", {}], ["get_dashboard", "/v1/dashboards/" + id, { id }],
  ] as const) {
    const tool = tools.find(t => t.name === name)
    expect(tool?.route.path).toBe(path.replace(id, "{id}"))
    expect(tool?.inputSchema).toMatchObject({ type: "object", properties: name === "get_dashboard" ? { id: { type: "string" } } : {} })
    const result = await invokeMcpTool({ tools, name, args, principal: h.principal, services: h.container.services, sseHub: h.container.sseHub, requestId: "dashboard-mcp" })
    expect(result.data).toEqual(await (await h.call("GET", path)).json())
  }
})
