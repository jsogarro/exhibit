import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, expectTypeOf, it } from "vitest"

import { checkBoundaries } from "../../../../scripts/check-boundaries"
import {
  SlotsContext,
  useSlots,
  type AskRootViewSlot,
  type AskSubmitSlot,
  type CardBadgeSlot,
  type CollectSlot,
  type InputAccessorySlot,
  type LightboxTabSlot,
  type ReadAloudSlot,
  type ResultsFocusSlot,
  type ShellSlots,
} from "../../../../ui/shell/slot-types"

describe("shell slot types and boundary rule", () => {
  it("slots: every slot has its typed contract before any registration", () => {
    expect(SlotsContext).toBeDefined()
    expect(typeof useSlots).toBe("function")
    expectTypeOf<ShellSlots["askSubmit"]>().toEqualTypeOf<AskSubmitSlot | null>()
    expectTypeOf<AskSubmitSlot["submit"]>().toEqualTypeOf<(q: string) => void>()
    expectTypeOf<AskSubmitSlot["pending"]>().toEqualTypeOf<boolean>()
    expectTypeOf<AskSubmitSlot["subscribe"]>().toEqualTypeOf<(listener: () => void) => () => void>()

    expectTypeOf<ShellSlots["rootViews"]["ask"]>().toEqualTypeOf<AskRootViewSlot | null>()
    expectTypeOf<AskRootViewSlot["active"]>().toEqualTypeOf<
      (params: URLSearchParams, pending: boolean) => boolean
    >()

    expectTypeOf<ShellSlots["collect"]>().toEqualTypeOf<CollectSlot | null>()
    expectTypeOf<CollectSlot["toggle"]>().toEqualTypeOf<(itemId: string) => void>()
    expectTypeOf<CollectSlot["isCollected"]>().toEqualTypeOf<(itemId: string) => boolean>()
    expectTypeOf<CollectSlot["count"]>().toEqualTypeOf<number>()
    expectTypeOf<CollectSlot["subscribe"]>().toEqualTypeOf<(listener: () => void) => () => void>()

    expectTypeOf<ShellSlots["resultsFocus"]>().toEqualTypeOf<ResultsFocusSlot | null>()
    expectTypeOf<ResultsFocusSlot>().toEqualTypeOf<() => boolean>()

    expectTypeOf<ShellSlots["cardBadges"]>().toEqualTypeOf<readonly CardBadgeSlot[]>()
    expectTypeOf<ShellSlots["inputAccessories"]>().toEqualTypeOf<readonly InputAccessorySlot[]>()
    expectTypeOf<ShellSlots["readAloud"]>().toEqualTypeOf<ReadAloudSlot | null>()
    expectTypeOf<ShellSlots["lightboxTabs"]>().toEqualTypeOf<readonly LightboxTabSlot[]>()

    // Planted ui/results file importing ui/shell/slots.tsx must fail check:boundaries
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-slots-bound-"))
    try {
      mkdirSync(path.join(dir, "ui/shell"), { recursive: true })
      mkdirSync(path.join(dir, "ui/results"), { recursive: true })
      writeFileSync(path.join(dir, "ui/shell/slots.tsx"), "export const slots = {}\n", "utf8")
      writeFileSync(
        path.join(dir, "ui/results/bad.ts"),
        'import { slots } from "../shell/slots"\nexport const s = slots\n',
        "utf8",
      )
      const violations = checkBoundaries(dir)
      expect(violations.some((v) => v.rule === "ui-slots-single-importer" && v.file === "ui/results/bad.ts")).toBe(
        true,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
