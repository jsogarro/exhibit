import type { LoadedConfig } from "./load"
import { CONFIG_KEYS, SECRET_KEYS } from "./schema"

export function formatConfigPrint(loaded: LoadedConfig): string {
  const lines: string[] = []
  for (const key of CONFIG_KEYS) {
    const value = loaded.config[key]
    const source = loaded.sources[key]
    if (SECRET_KEYS.has(key)) {
      const status = value === undefined ? "(unset)" : `(set, from ${source})`
      lines.push(`${key}: ${status}`)
    } else if (value === undefined) {
      lines.push(`${key}: (unset, from ${source})`)
    } else {
      lines.push(`${key}: ${value} (from ${source})`)
    }
  }
  return `${lines.join("\n")}\n`
}
