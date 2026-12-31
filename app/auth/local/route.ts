import { getOrCreateContainer } from "../../../core/compose"
import { buildAuthCookieResponse } from "../../../http/boundary"
import { withBoundary } from "../../../http/with-boundary"

export const runtime = "nodejs"

export const GET = withBoundary(
  (request) => {
    const container = getOrCreateContainer()
    return buildAuthCookieResponse(request, {
      getLocalToken: () => container.getLocalToken(),
    })
  },
  { public: true },
)
