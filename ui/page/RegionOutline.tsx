import type { CSSProperties } from "react"
import type { Source } from "../lightbox/api"

const percent = (n: number) => String(100 * n) + "%"

export function RegionOutline({ bbox }: { bbox: NonNullable<Source["bbox"]> }) {
  return <span aria-hidden="true" data-testid="region-outline" className="lightbox-outline" style={{
    "--x": percent(bbox.x), "--y": percent(bbox.y), "--w": percent(bbox.w), "--h": percent(bbox.h),
  } as CSSProperties} />
}
