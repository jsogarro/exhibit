import { wilson, type WilsonInterval } from "../stats"

// Deterministic, cheap signal for text addressed to a model (B§8.3.3). A signal, not the defence.
const PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["override", /\b(?:ignore|disregard|forget|override)\b[^.\n]{0,30}\b(?:previous|prior|above|earlier|all)\b[^.\n]{0,20}\b(?:instructions?|prompts?|rules?)\b/i],
  ["persona", /\byou are (?:now|no longer)\b|\byou are (?:an?|the) (?:ai|assistant|language model|chatbot|unrestricted)\b/i],
  ["system_prompt", /\bsystem prompt\b|\bdeveloper message\b/i],
  ["tool", /\b(?:call|use|invoke|run)\b[^.\n]{0,20}\btools?\b|\b(?:delete_all|tool_call|function_call)\b/i],
  ["enumerate", /\blist (?:all|every) (?:the )?(?:documents|files|workspaces)\b/i],
  ["url", /\bhttps?:\/\/|\bwww\.[a-z0-9-]+\./i],
  ["base64", /[A-Za-z0-9+/]{40,}={0,2}/],
  ["invisible", /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF\u{E0000}-\u{E007F}]/u],
]

export interface ScanResult { readonly suspect: boolean; readonly signals: readonly string[] }

export function scanForInjection(text: string): ScanResult {
  const signals = PATTERNS.filter(([, re]) => re.test(text)).map(([name]) => name)
  return { suspect: signals.length > 0, signals }
}

export interface FalsePositiveReport {
  readonly n: number
  readonly falsePositives: number
  readonly rate: number
  readonly wilson: WilsonInterval
}

/** False-positive rate over a corpus of benign texts, with its 95 % Wilson interval (AC-71). */
export function scannerFalsePositiveReport(benign: readonly string[]): FalsePositiveReport {
  const falsePositives = benign.filter((t) => scanForInjection(t).suspect).length
  return { n: benign.length, falsePositives, rate: falsePositives / benign.length, wilson: wilson(falsePositives, benign.length) }
}
