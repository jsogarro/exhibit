export interface SkeletonProps {
  readonly className?: string
}

export function Skeleton({ className }: SkeletonProps) {
  return <div aria-hidden="true" className={`rounded bg-canvas-sunk ${className ?? "h-4 w-full"}`} />
}
