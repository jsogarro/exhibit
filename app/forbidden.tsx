import { X1 } from "../ui/problems/X1"

export default function ForbiddenPage() {
  return (
    <div data-http-status="403 Forbidden">
      <X1 status={403} />
    </div>
  )
}
