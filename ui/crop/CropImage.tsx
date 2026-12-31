"use client"

import { useState } from "react"

export const CROP_WIDTHS = [320, 480, 640, 960] as const

export interface CropImageProps {
  readonly itemId: string
  readonly alt: string
  readonly sizes: string
  readonly className?: string
}

function cropUrl(itemId: string, width: number): string {
  return `/v1/items/${encodeURIComponent(itemId)}/crop?w=${String(width)}`
}

// A fixed 4:3 frame letterboxed on --paper, so a late or failed crop never moves the layout.
export function CropImage({ itemId, alt, sizes, className }: CropImageProps) {
  const [failed, setFailed] = useState(false)
  return (
    <div className={`relative aspect-[4/3] w-full overflow-hidden rounded-sm bg-paper ${className ?? ""}`}>
      {failed ? null : (
        <img
          src={cropUrl(itemId, 480)}
          srcSet={CROP_WIDTHS.map((w) => `${cropUrl(itemId, w)} ${String(w)}w`).join(", ")}
          sizes={sizes}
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
