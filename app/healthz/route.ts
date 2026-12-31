import { getOrCreateContainer } from "../../core/compose"
import { withBoundary } from "../../http/with-boundary"

export const runtime = "nodejs"

export const GET = withBoundary(
  async () => {
    const health = await getOrCreateContainer().services.health()
    return Response.json({ ok: health.ok }, { status: health.ok ? 200 : 503 })
  },
  { public: true },
)
