import { expect, it } from "vitest"
import { motionFrames } from "../../../../ui/lightbox/opener"

it("motion: the open animation's origin rect equals the card rect", () => {
  expect(motionFrames({ x: 50, y: 120, width: 200, height: 150 }, { x: 20, y: 50, width: 800, height: 600 })[0]).toMatchObject({
    transformOrigin: "top left", transform: "translate(30px, 70px) scale(0.25, 0.25)",
  })
})
