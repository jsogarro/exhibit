const levels = [25, 50, 75, 100, 125, 150, 200, 250, 300, 350, 400]

export function zoomStep(percent: number, direction: "in" | "out" | "reset") {
  if (direction === "reset") return 100
  return direction === "in" ? levels.find(level => level > percent) ?? 400 : levels.findLast(level => level < percent) ?? 25
}

export function pan(offset: number, delta: number, maxOffset: number) {
  return Math.max(0, Math.min(maxOffset, offset + delta))
}

export function panStage(element: HTMLElement, key: string) {
  const deltas: Record<string, [number, number]> = { ArrowUp: [0, -48], ArrowDown: [0, 48], ArrowRight: [48, 0], ArrowLeft: [-48, 0] }
  const [dx, dy] = deltas[key] ?? [0, 0]
  element.scrollTo(pan(element.scrollLeft, dx, element.scrollWidth - element.clientWidth),
    pan(element.scrollTop, dy, element.scrollHeight - element.clientHeight))
}
