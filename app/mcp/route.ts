import { withBoundary } from "../../http/with-boundary"
import { createMcpHttpHandler } from "../../mcp/http"

export const runtime = "nodejs"

const handleMcp = createMcpHttpHandler()

export const GET = withBoundary((request) => handleMcp(request))
export const POST = withBoundary((request) => handleMcp(request))
export const DELETE = withBoundary((request) => handleMcp(request))
