"use client"

import { useState } from "react"

export const CROP_WIDTHS = [320, 480, 640, 960] as const

export interface CropImageProps {
  readonly itemId: string
  readonly alt: string
  readonly sizes: string
  readonly src?: string
  readonly className?: string
}

function cropUrl(itemId: string, width: number): string {
  return `/v1/items/${encodeURIComponent(itemId)}/crop?w=${String(width)}`
}

// A fixed 4:3 frame letterboxed on --paper, so a late or failed crop never moves the layout.
export function CropImage({ itemId, alt, sizes, src, className }: CropImageProps) {
  const [failed, setFailed] = useState(false)
  const resolvedSrc = src ?? cropUrl(itemId, 480)
  const resolvedSrcSet = src ? undefined : CROP_WIDTHS.map((w) => `${cropUrl(itemId, w)} ${String(w)}w`).join(", ")
  return (
    <div className={`relative aspect-[4/3] w-full overflow-hidden rounded-sm bg-paper ${className ?? ""}`}>
      {failed ? null : (
        <img
          src={resolvedSrc}
          srcSet={resolvedSrcSet}
          sizes={src ? undefined : sizes}
          alt={alt}
          loading="lazy"
          decoding="async"
          onError={() => {
            setFailed(true)
          }}
          className="absolute inset-0 h-full w-full object-contain"
        />
      )}
    </div>
  )
}
