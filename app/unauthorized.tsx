import { X1 } from "../ui/problems/X1"

export default function UnauthorizedPage() {
  return (
    <div data-http-status="401 Unauthorized">
      <X1 status={401} />
    </div>
  )
}
