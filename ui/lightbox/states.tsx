import { LIGHTBOX_STRINGS as words } from "../strings/lightbox"

export function LoadingItem() {
  return <div role="status" data-testid="loading-item" className="grid gap-4 p-4 md:grid-cols-[2fr_1fr]">
    <span className="sr-only">{words.loading}</span><div className="aspect-[4/3] rounded bg-canvas-sunk" />
    <div className="space-y-2">{[1, 2, 3].map(line => <div key={line} className="h-4 rounded bg-canvas-sunk" />)}</div>
  </div>
}

export function Superseded({ href }: { href: string }) {
  return <p className="rounded bg-canvas-sunk p-2">{words.newer} <a href={href} className="inline-flex min-h-8 items-center text-accent-ink underline">{words.current}</a></p>
}
