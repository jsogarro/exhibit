import { getContainerCreationCount } from "../../../core/compose"
import { withBoundary } from "../../../http/with-boundary"

export const runtime = "nodejs"

export const GET = withBoundary(
  () => Response.json({ count: getContainerCreationCount() }),
  { public: true },
)
