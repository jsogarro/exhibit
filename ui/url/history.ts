export type HistoryAction = "push" | "replace" | "none"

export interface HistoryPolicy {
  readonly typing: (q: string) => HistoryAction
  readonly settle: (q: string) => HistoryAction
  readonly enter: (q: string) => HistoryAction
}

// One history entry per search, not per keystroke: from Home the first settled search or Enter pushes and
// everything after replaces; typing leaves the Home entry alone until something settles.
export function createHistoryPolicy(initialQ: string): HistoryPolicy {
  let committed = initialQ
  return {
    typing: () => (committed === "" ? "none" : "replace"),
    settle: (q) => {
      if (committed !== "") return "replace"
      committed = q
      return "push"
    },
    enter: (q) => {
      if (q === committed) return "replace"
      committed = q
      return "push"
    },
  }
}

export function filterChangeAction(kind: "filter" | "view" | "group" | "local"): "push" | "replace" {
  return kind === "local" ? "replace" : "push"
}
