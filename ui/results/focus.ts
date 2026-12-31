export interface GridFocusHandle {
  readonly focusTabStop: () => boolean
  readonly focusCard: (itemId: string) => boolean
}

let mounted: GridFocusHandle | null = null

export function registerGrid(handle: GridFocusHandle): () => void {
  mounted = handle
  return () => {
    if (mounted === handle) mounted = null
  }
}

// slots.resultsFocus: false when no grid is mounted, so the query box keeps focus.
export function focusResults(): boolean {
  return mounted?.focusTabStop() ?? false
}

// Lightbox close and similar flows put focus back on the card they opened from.
export function focusCard(itemId: string): boolean {
  return mounted?.focusCard(itemId) ?? false
}
