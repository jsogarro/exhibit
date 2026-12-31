import { useEffect, useRef, useState, type CSSProperties } from "react"
import { LIGHTBOX_STRINGS as words } from "../strings/lightbox"
import { buttonClass, itemPath, type Item } from "./api"
import { copyCropUrl } from "./copy"
import { zoomStep } from "./zoom"

interface Position { x: number; y: number }

export function ZoomStage({ item, percent, zoom }: { item: Item; percent: number; zoom: (n: number) => void }) {
  const ref = useRef<HTMLElement>(null)
  const pointers = useRef(new Map<number, Position>())
  const pinch = useRef(0)
  const [width, setWidth] = useState(640)
  const [scroll, setScroll] = useState({ x: 0, y: 0 })
  useEffect(() => {
    const stage = ref.current
    if (!stage) return
    const observer = new ResizeObserver(() => { setWidth(Math.max(1, Math.round(stage.clientWidth * window.devicePixelRatio))) })
    observer.observe(stage)
    function wheel(event: WheelEvent) {
      event.preventDefault()
      zoom(zoomStep(percent, event.deltaY < 0 ? "in" : "out"))
    }
    stage.addEventListener("wheel", wheel, { passive: false })
    return () => { observer.disconnect(); stage.removeEventListener("wheel", wheel) }
  }, [percent, zoom])
  const src = item.status !== "live" || item.supersededBy ? copyCropUrl(item) : itemPath(item.itemId, "/crop") + "?w=" + String(width)
  const controls = (["out", "reset", "in"] as const).map(action =>
    <button key={action} type="button" className={buttonClass} onClick={() => { zoom(zoomStep(percent, action)) }}>{words[action]}</button>)
  return <div className="relative min-w-0">
    {/* biome-ignore lint/a11y/noNoninteractiveTabindex: The scrollable crop receives keyboard pan and zoom commands. */}
    <section ref={ref} aria-label={words.crop} tabIndex={0} data-zoom-stage="" data-zoom-percent={percent}
      className="lightbox-stage h-[min(52vh,540px)] overflow-auto rounded bg-paper"
      onScroll={event => {
        const el = event.currentTarget
        setScroll({ x: el.scrollLeft / el.scrollWidth, y: el.scrollTop / el.scrollHeight })
      }}
      onPointerDown={event => {
        event.currentTarget.focus()
        event.currentTarget.setPointerCapture(event.pointerId)
        pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
        if (pointers.current.size === 2) {
          const [a, b] = [...pointers.current.values()]
          pinch.current = Math.hypot(a.x - b.x, a.y - b.y) / percent
        }
      }}
      onPointerMove={event => {
        const previous = pointers.current.get(event.pointerId)
        if (!previous) return
        pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
        if (pointers.current.size === 2 && pinch.current > 0) {
          const [a, b] = [...pointers.current.values()]
          zoom(Math.max(25, Math.min(400, Math.round(Math.hypot(a.x - b.x, a.y - b.y) / pinch.current))))
        } else event.currentTarget.scrollBy(previous.x - event.clientX, previous.y - event.clientY)
      }}
      onLostPointerCapture={event => { pointers.current.delete(event.pointerId) }}
    ><img alt={item.title} src={src} draggable={false} style={{ "--scale": String(percent) + "%" } as CSSProperties}
      className="lightbox-crop mx-auto block h-[var(--scale)] w-[var(--scale)] max-w-none select-none object-contain" /></section>
    {percent > 100 && <div aria-hidden="true" className="pointer-events-none absolute right-3 top-3 h-12 w-16 overflow-hidden rounded border bg-paper">
      <img src={src} alt="" className="h-full w-full object-contain" />
      <span className="absolute border-2 border-accent" style={{
        "--x": String(scroll.x * 100) + "%", "--y": String(scroll.y * 100) + "%", "--extent": String(10000 / percent) + "%",
      } as CSSProperties} /></div>}
    <div className="mt-2 flex items-center justify-center gap-2">{controls}<output className="tabular-nums">{percent}%</output></div>
  </div>
}
