import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { withBoundary } from "../../../http/with-boundary"

export const runtime = "nodejs"

const dispatchV1 = createV1Dispatcher({ routes: V1_ROUTES })

export const GET = withBoundary((request) => dispatchV1(request))
export const POST = withBoundary((request) => dispatchV1(request))
export const PUT = withBoundary((request) => dispatchV1(request))
export const PATCH = withBoundary((request) => dispatchV1(request))
export const DELETE = withBoundary((request) => dispatchV1(request))
