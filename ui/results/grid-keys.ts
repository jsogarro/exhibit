export interface GridKeyInput {
  readonly index: number
  readonly count: number
  readonly columns: number
  readonly view: "grid" | "list"
  readonly key: string
  readonly ctrlKey: boolean
}

function clamp(index: number, count: number): number {
  return Math.min(Math.max(index, 0), count - 1)
}

function rowMove({ index, count, columns }: Pick<GridKeyInput, "index" | "count" | "columns">, delta: number): number {
  const target = index + delta * columns
  if (target >= 0 && target < count) return target
  if (delta > 0) {
    const lastRowStart = Math.floor((count - 1) / columns) * columns
    return index >= lastRowStart ? index : count - 1
  }
  return index
}

function homeEnd(input: GridKeyInput, edge: "Home" | "End"): number {
  const { index, count, columns, ctrlKey } = input
  if (ctrlKey) return edge === "Home" ? 0 : count - 1
  const rowStart = Math.floor(index / columns) * columns
  return edge === "Home" ? rowStart : clamp(rowStart + columns - 1, count)
}

// The 2-D grid's roving-focus model; null means "not a grid key", so the caller leaves the event alone.
export function moveGridFocus(input: GridKeyInput): number | null {
  const { index, count, view, key } = input
  if (count <= 0) return null
  const columns = view === "list" ? 1 : Math.max(1, input.columns)
  switch (key) {
    case "ArrowRight":
      return view === "list" ? null : clamp(index + 1, count)
    case "ArrowLeft":
      return view === "list" ? null : clamp(index - 1, count)
    case "ArrowDown":
      return rowMove({ index, count, columns }, 1)
    case "ArrowUp":
      return rowMove({ index, count, columns }, -1)
    case "Home":
    case "End":
      return homeEnd({ ...input, columns }, key)
    default:
      return null
  }
}

export interface StripKeyInput {
  readonly index: number
  readonly rowLengths: readonly number[]
  readonly key: string
  readonly ctrlKey: boolean
}

function locate(rowLengths: readonly number[], index: number): { readonly row: number; readonly col: number; readonly start: number } {
  let start = 0
  for (const [row, length] of rowLengths.entries()) {
    if (index < start + length) return { row, col: index - start, start }
    start += length
  }
  return { row: rowLengths.length - 1, col: 0, start }
}

// Group by report: each strip is one row of its own length. Arrows move inside a strip, up and down hop to the
// neighbouring strip keeping the column where it exists.
export function moveStripFocus(input: StripKeyInput): number | null {
  const { index, rowLengths, key, ctrlKey } = input
  const total = rowLengths.reduce((sum, length) => sum + length, 0)
  if (total === 0) return null
  const { row, col, start } = locate(rowLengths, index)
  const length = rowLengths[row]
  const hop = (target: number): number => {
    if (target < 0 || target >= rowLengths.length) return index
    const targetStart = rowLengths.slice(0, target).reduce((sum, n) => sum + n, 0)
    return targetStart + Math.min(col, rowLengths[target] - 1)
  }
  switch (key) {
    case "ArrowRight":
      return start + Math.min(col + 1, length - 1)
    case "ArrowLeft":
      return start + Math.max(col - 1, 0)
    case "ArrowDown":
      return hop(row + 1)
    case "ArrowUp":
      return hop(row - 1)
    case "Home":
      return ctrlKey ? 0 : start
    case "End":
      return ctrlKey ? total - 1 : start + length - 1
    default:
      return null
  }
}
