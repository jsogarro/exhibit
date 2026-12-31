import { expect, it } from "vitest"
import { zoomStep, pan } from "../../../../ui/lightbox/zoom"

it("zoom: clamps 25–400 %, fit resets, arrow pan stays inside the image", () => {
  expect(zoomStep(400, "in")).toBe(400)
  expect(zoomStep(25, "out")).toBe(25)
  expect(zoomStep(200, "reset")).toBe(100)
  expect(zoomStep(100, "in")).toBeGreaterThan(100)
  expect(pan(4, -32, 300)).toBe(0)
  expect(pan(290, 32, 300)).toBe(300)
})
