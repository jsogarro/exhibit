import { describe, expect, it } from "vitest"

import { moveGridFocus, moveStripFocus, type GridKeyInput } from "../../../../ui/results/grid-keys"

const grid = (index: number, key: string, over: Partial<GridKeyInput> = {}): number | null =>
  moveGridFocus({ index, count: 10, columns: 4, view: "grid", key, ctrlKey: false, ...over })

const list = (index: number, key: string, ctrlKey = false): number | null =>
  moveGridFocus({ index, count: 5, columns: 1, view: "list", key, ctrlKey })

describe("grid keys", () => {
  it("grid keys: arrows wrap rows, Home/End row ends, Ctrl+Home/End first and last, list view ↑↓ only", () => {
    // → wraps from the last card of a row to the first of the next
    expect(grid(3, "ArrowRight")).toBe(4)
    expect(grid(1, "ArrowRight")).toBe(2)
    expect(grid(9, "ArrowRight")).toBe(9)
    // ← wraps back
    expect(grid(4, "ArrowLeft")).toBe(3)
    expect(grid(0, "ArrowLeft")).toBe(0)
    // ↓ moves one row; in a ragged last row it lands on the last card
    expect(grid(1, "ArrowDown")).toBe(5)
    expect(grid(6, "ArrowDown")).toBe(9)
    expect(grid(8, "ArrowDown")).toBe(8)
    expect(grid(9, "ArrowDown")).toBe(9)
    // ↑ moves one row, never above the first row
    expect(grid(5, "ArrowUp")).toBe(1)
    expect(grid(2, "ArrowUp")).toBe(2)
    // Home / End are row ends; the ragged row ends at the last card
    expect(grid(6, "Home")).toBe(4)
    expect(grid(5, "End")).toBe(7)
    expect(grid(8, "End")).toBe(9)
    expect(grid(2, "End")).toBe(3)
    // Ctrl+Home / Ctrl+End are first and last
    expect(grid(6, "Home", { ctrlKey: true })).toBe(0)
    expect(grid(2, "End", { ctrlKey: true })).toBe(9)
    // other keys are not grid keys
    expect(grid(2, "a")).toBeNull()
    expect(grid(2, "Tab")).toBeNull()
    expect(grid(2, "Enter")).toBeNull()
  })

  it("grid keys: list view moves with ↑ and ↓ only", () => {
    expect(list(1, "ArrowDown")).toBe(2)
    expect(list(1, "ArrowUp")).toBe(0)
    expect(list(4, "ArrowDown")).toBe(4)
    expect(list(1, "ArrowRight")).toBeNull()
    expect(list(1, "ArrowLeft")).toBeNull()
    expect(list(3, "Home", true)).toBe(0)
    expect(list(1, "End", true)).toBe(4)
  })

  it("grid keys: an empty grid never moves", () => {
    expect(grid(0, "ArrowDown", { count: 0 })).toBeNull()
  })

  it("grid keys: grouped strips: ←/→ stay in a strip, ↑/↓ hop to the next strip in the same column, Home/End are strip ends", () => {
    // strips of 3, 1 and 2 cards: flat indices 0-2, 3, 4-5
    const rows = [3, 1, 2]
    const strip = (index: number, key: string, ctrlKey = false): number | null =>
      moveStripFocus({ index, rowLengths: rows, key, ctrlKey })
    expect(strip(0, "ArrowRight")).toBe(1)
    expect(strip(2, "ArrowRight")).toBe(2)
    expect(strip(1, "ArrowLeft")).toBe(0)
    expect(strip(0, "ArrowLeft")).toBe(0)
    expect(strip(2, "ArrowDown")).toBe(3)
    expect(strip(3, "ArrowDown")).toBe(4)
    expect(strip(1, "ArrowDown")).toBe(3)
    expect(strip(5, "ArrowUp")).toBe(3)
    expect(strip(4, "ArrowUp")).toBe(3)
    expect(strip(0, "ArrowUp")).toBe(0)
    expect(strip(5, "ArrowDown")).toBe(5)
    expect(strip(1, "End")).toBe(2)
    expect(strip(2, "Home")).toBe(0)
    expect(strip(5, "Home")).toBe(4)
    expect(strip(1, "Home", true)).toBe(0)
    expect(strip(1, "End", true)).toBe(5)
    expect(strip(1, "x")).toBeNull()
  })
})
