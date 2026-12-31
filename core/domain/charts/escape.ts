export const MAX_CHART_STRING_LEN = 120

const HTML_ENTITY_MAP: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}

export function escapeChartHtml(raw: string): string {
  return raw.replace(/[&<>"']/g, (ch) => HTML_ENTITY_MAP[ch] ?? ch)
}

function stripControlChars(raw: string): string {
  let out = ""
  for (const ch of raw) {
    const code = ch.charCodeAt(0)
    if (code <= 0x1f || code === 0x7f) {
      out += " "
    } else {
      out += ch
    }
  }
  return out
}

const URL_SCHEME_RE = /\b(?:https?:\/\/|javascript:|data:|vbscript:)/gi

export function sanitizeChartString(raw: string, maxLen = MAX_CHART_STRING_LEN): string {
  const normalized = stripControlChars(raw).replace(URL_SCHEME_RE, "").replace(/\s+/g, " ").trim()
  const escaped = escapeChartHtml(normalized)
  if (escaped.length <= maxLen) {
    return escaped
  }
  const sliced = escaped.slice(0, maxLen)
  // Avoid cutting in the middle of an HTML entity such as &quot;
  const lastAmp = sliced.lastIndexOf("&")
  if (lastAmp !== -1 && !sliced.slice(lastAmp).includes(";")) {
    return sliced.slice(0, lastAmp)
  }
  return sliced
}
