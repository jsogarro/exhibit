import { describe, expect, it } from "vitest"

import { createHistoryPolicy, filterChangeAction } from "../../../../ui/url/history"

describe("history", () => {
  it("history: the first settled search from Home or Enter pushes, later typing replaces", () => {
    const policy = createHistoryPolicy("")
    // Keystrokes before anything settled leave the Home entry alone.
    expect(policy.typing("h")).toBe("none")
    expect(policy.typing("ho")).toBe("none")
    // The first settled search from Home pushes one entry.
    expect(policy.settle("household")).toBe("push")
    // Later typing and later settles replace that entry.
    expect(policy.typing("household d")).toBe("replace")
    expect(policy.settle("household d")).toBe("replace")
    // Enter on a new query pushes; Enter on the same query replaces.
    expect(policy.enter("household debt")).toBe("push")
    expect(policy.enter("household debt")).toBe("replace")
  })

  it("history: Enter from Home pushes at once", () => {
    const policy = createHistoryPolicy("")
    expect(policy.enter("fsr")).toBe("push")
    expect(policy.typing("fsr 2025")).toBe("replace")
  })

  it("history: a query already in the URL means the next settle replaces", () => {
    const policy = createHistoryPolicy("debt")
    expect(policy.typing("debt t")).toBe("replace")
    expect(policy.settle("debt t")).toBe("replace")
  })

  it("history: filter, view and group changes push; local-only changes replace", () => {
    expect(filterChangeAction("filter")).toBe("push")
    expect(filterChangeAction("view")).toBe("push")
    expect(filterChangeAction("group")).toBe("push")
    expect(filterChangeAction("local")).toBe("replace")
  })
})
