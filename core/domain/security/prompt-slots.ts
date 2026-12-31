import type { Untrusted } from "./untrusted"

declare const PROMPT: unique symbol

/** Repo-authored instruction text (system and task slots). Untrusted text never converts to it. */
export type PromptText = string & { readonly [PROMPT]: true }

export function promptText(text: string): PromptText {
  return text as PromptText
}

export interface DataBlock { readonly id: string; readonly text: Untrusted }

export interface ChatPrompt {
  readonly kind: "chat"
  readonly messages: readonly [{ readonly role: "system"; readonly content: PromptText }, { readonly role: "user"; readonly content: string }]
}

const DELIMITER = /<\/?(?:doc|data)\b/i
const MIN_LEAK = 12

const escapeData = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
const escapeId = (s: string) => escapeData(s).replace(/"/g, "&quot;")

function assertInstructionSlot(name: "system" | "task", text: string, data: readonly DataBlock[]): void {
  for (const block of data) {
    if (block.text.length >= MIN_LEAK && text.includes(block.text)) throw new Error(`prompt lint: data slot text in ${name} slot`)
  }
  if (DELIMITER.test(text)) throw new Error(`prompt lint: data delimiter in ${name} slot`)
}

/** The one builder for model calls that see untrusted text: static system, static task, delimited escaped data (B§8.3.1). */
export function buildPrompt(slots: { readonly system: PromptText; readonly task: PromptText; readonly data: readonly DataBlock[] }): ChatPrompt {
  assertInstructionSlot("system", slots.system, slots.data)
  assertInstructionSlot("task", slots.task, slots.data)
  const blocks = slots.data.map((b) => `<doc id="${escapeId(b.id)}">${escapeData(b.text)}</doc>`).join("\n")
  return {
    kind: "chat",
    messages: [
      { role: "system", content: slots.system },
      { role: "user", content: `${slots.task}\n\n<data>\n${blocks}\n</data>` },
    ],
  }
}

/** Untrusted-context calls offer no tools: there is nothing a planted instruction could invoke (B§8.3.2). */
export function assertNoTools(payload: object): void {
  if ("tools" in payload || "tool_choice" in payload || "functions" in payload) {
    throw new Error("untrusted-context call must not offer tools")
  }
}
