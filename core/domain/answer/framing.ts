import { renderQuestionPhrase } from "./question-phrase"
import { lintTemplateText } from "./template-lint"

// Closed, versioned framing set (AC-66). Slots: {count} from recomputed coverage, {question_phrase} from the question.
export const FRAMING_SET_VERSION = "framing/1"
export const FRAMING_TEMPLATE_IDS = ["intro.found", "intro.question", "coverage.sources", "outro.crops"] as const
export type FramingTemplateId = (typeof FRAMING_TEMPLATE_IDS)[number]

export interface FramingTemplate { readonly id: string; readonly text: string }
export interface FramingSlots { readonly count: number; readonly questionPhrase: string }

export const FRAMING_TEMPLATES: readonly FramingTemplate[] = [
  { id: "intro.found", text: "Here is what the extracted data shows." },
  { id: "intro.question", text: "{question_phrase}" },
  { id: "coverage.sources", text: "These statements cite {count} sources." },
  { id: "outro.crops", text: "Each statement links to the crop it cites." },
]

export interface FramingRegistry {
  register(t: FramingTemplate): void
  get(id: string): FramingTemplate
}

export function createFramingRegistry(templates: readonly FramingTemplate[] = []): FramingRegistry {
  const byId = new Map<string, FramingTemplate>()
  const registry: FramingRegistry = {
    register(t) {
      const violations = lintTemplateText(t.text)
      if (violations.length > 0) {
        throw new Error(`framing template "${t.id}" rejected: ${violations.map((v) => `${v.rule} "${v.token}"`).join(", ")}`)
      }
      byId.set(t.id, t)
    },
    get(id) {
      const t = byId.get(id)
      if (!t) throw new Error(`unknown framing template "${id}"`)
      return t
    },
  }
  for (const t of templates) registry.register(t)
  return registry
}

export const FRAMING = createFramingRegistry(FRAMING_TEMPLATES)

export function renderFraming(t: FramingTemplate, slots: FramingSlots): string {
  return t.text
    .replace("{count}", String(slots.count))
    .replace("{question_phrase}", () => renderQuestionPhrase(slots.questionPhrase))
}
