export type DayOfWeek = "SUN" | "MON" | "TUE" | "WED" | "THU" | "FRI" | "SAT"

export type ParsedScheduleSpec =
  | { readonly kind: "on_ingest" }
  | { readonly kind: "hourly" }
  | { readonly kind: "daily"; readonly hour: number; readonly minute: number }
  | { readonly kind: "weekly"; readonly dow: DayOfWeek; readonly hour: number; readonly minute: number }

const DOW_INDEX: Readonly<Record<DayOfWeek, number>> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
}

const DAILY_RE = /^daily@(\d{2}):(\d{2})$/
const WEEKLY_RE = /^weekly@(SUN|MON|TUE|WED|THU|FRI|SAT) (\d{2}):(\d{2})$/i

interface ZonedParts {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly weekday: number
}

const WEEKDAY_SHORT: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
    formatterCache.set(timeZone, fmt)
  }
  return fmt
}

function getZonedParts(utcMs: number, timeZone: string): ZonedParts {
  const byType = new Map<string, string>()
  for (const p of getFormatter(timeZone).formatToParts(new Date(utcMs))) {
    byType.set(p.type, p.value)
  }
  const rawHour = Number(byType.get("hour"))
  return {
    year: Number(byType.get("year")),
    month: Number(byType.get("month")),
    day: Number(byType.get("day")),
    hour: rawHour % 24,
    minute: Number(byType.get("minute")),
    weekday: WEEKDAY_SHORT[String(byType.get("weekday"))],
  }
}

function offsetMsAt(utcMs: number, timeZone: string): number {
  const p = getZonedParts(utcMs, timeZone)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0)
  const truncatedUtc = Math.floor(utcMs / 60_000) * 60_000
  return asUtc - truncatedUtc
}

function compareLocalTuple(
  a: { readonly year: number; readonly month: number; readonly day: number; readonly hour: number; readonly minute: number },
  b: { readonly year: number; readonly month: number; readonly day: number; readonly hour: number; readonly minute: number },
): number {
  return (
    a.year - b.year ||
    a.month - b.month ||
    a.day - b.day ||
    a.hour - b.hour ||
    a.minute - b.minute
  )
}

function resolveLocalWallTimeUtc(
  target: { readonly year: number; readonly month: number; readonly day: number; readonly hour: number; readonly minute: number },
  timeZone: string,
): number {
  const approxUtc = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute, 0, 0)
  const offBefore = offsetMsAt(approxUtc - 86_400_000, timeZone)
  const offAfter = offsetMsAt(approxUtc + 86_400_000, timeZone)
  const candidates = Array.from(new Set([approxUtc - offBefore, approxUtc - offAfter])).toSorted(
    (a, b) => a - b,
  )

  for (const c of candidates) {
    if (compareLocalTuple(getZonedParts(c, timeZone), target) === 0) {
      return c
    }
  }

  let lo = Math.floor((Math.min(...candidates) - 3_600_000) / 60_000) * 60_000
  let hi = Math.ceil((Math.max(...candidates) + 3_600_000) / 60_000) * 60_000
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 120_000) * 60_000
    if (compareLocalTuple(getZonedParts(mid, timeZone), target) >= 0) {
      hi = mid
    } else {
      lo = mid + 60_000
    }
  }
  return lo
}

function addCalendarDays(
  date: { readonly year: number; readonly month: number; readonly day: number },
  days: number,
): { readonly year: number; readonly month: number; readonly day: number } {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + days))
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }
}

export function parseScheduleSpec(spec: string): ParsedScheduleSpec {
  const trimmed = spec.trim()
  if (trimmed === "on_ingest") return { kind: "on_ingest" }
  if (trimmed === "hourly") return { kind: "hourly" }
  const dailyMatch = DAILY_RE.exec(trimmed)
  if (dailyMatch) {
    const hour = Number(dailyMatch[1])
    const minute = Number(dailyMatch[2])
    if (hour > 23 || minute > 59) throw new Error(`Invalid daily schedule time: ${spec}`)
    return { kind: "daily", hour, minute }
  }
  const weeklyMatch = WEEKLY_RE.exec(trimmed)
  if (weeklyMatch) {
    const dow = weeklyMatch[1].toUpperCase() as DayOfWeek
    const hour = Number(weeklyMatch[2])
    const minute = Number(weeklyMatch[3])
    if (hour > 23 || minute > 59) throw new Error(`Invalid weekly schedule time: ${spec}`)
    return { kind: "weekly", dow, hour, minute }
  }
  throw new Error(`Unsupported schedule spec: ${spec}`)
}

function nextHourlyRun(afterMs: number, timeZone: string): Date {
  let candidate = Math.floor(afterMs / 60_000) * 60_000 + 60_000
  for (let i = 0; i < 120; i += 1) {
    if (getZonedParts(candidate, timeZone).minute === 0) return new Date(candidate)
    candidate += 60_000
  }
  return new Date(candidate)
}

function nextDailyRun(
  afterMs: number,
  timeZone: string,
  time: { readonly hour: number; readonly minute: number },
): Date {
  const base = getZonedParts(afterMs, timeZone)
  for (let offset = 0; offset <= 2; offset += 1) {
    const utcMs = resolveLocalWallTimeUtc({ ...addCalendarDays(base, offset), ...time }, timeZone)
    if (utcMs > afterMs) return new Date(utcMs)
  }
  throw new Error("Unable to resolve next daily occurrence")
}

function nextWeeklyRun(
  afterMs: number,
  timeZone: string,
  target: { readonly dow: DayOfWeek; readonly hour: number; readonly minute: number },
): Date {
  const base = getZonedParts(afterMs, timeZone)
  const targetDow = DOW_INDEX[target.dow]
  for (let offset = 0; offset <= 8; offset += 1) {
    const day = addCalendarDays(base, offset)
    const utcMs = resolveLocalWallTimeUtc({ ...day, hour: target.hour, minute: target.minute }, timeZone)
    if (utcMs > afterMs && getZonedParts(utcMs, timeZone).weekday === targetDow) {
      return new Date(utcMs)
    }
  }
  throw new Error("Unable to resolve next weekly occurrence")
}

export function nextRunAfter(spec: string, timeZone: string, after: Date): Date | null {
  const parsed = parseScheduleSpec(spec)
  if (parsed.kind === "on_ingest") return null
  const afterMs = after.getTime()
  if (parsed.kind === "hourly") return nextHourlyRun(afterMs, timeZone)
  if (parsed.kind === "daily") return nextDailyRun(afterMs, timeZone, parsed)
  return nextWeeklyRun(afterMs, timeZone, parsed)
}
