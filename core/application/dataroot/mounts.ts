export interface MountEntry {
  readonly mountPoint: string
  readonly fsType: string
}

const DENIED_FS_EXACT = new Set(["nfs", "nfs4", "smbfs", "cifs"])

const SYNC_FOLDER_PATTERNS: readonly { readonly label: string; readonly match: RegExp }[] = [
  { label: "iCloud Drive", match: /(?:^|\/)(?:Mobile Documents|iCloud Drive|com~apple~CloudDocs)(?:\/|$)/i },
  { label: "Dropbox", match: /(?:^|\/)Dropbox(?:\/|$)/i },
  { label: "OneDrive", match: /(?:^|\/)OneDrive(?:\s*-\s*[^/]+)?(?:\/|$)/i },
  { label: "Google Drive", match: /(?:^|\/)(?:Google Drive|GoogleDrive[^/]*)(?:\/|$)/i },
]

function unescapeMountinfoPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)))
}

function parseMountinfoLine(line: string): MountEntry | null {
  const sepIdx = line.indexOf(" - ")
  if (sepIdx === -1) {
    return null
  }
  const left = line.slice(0, sepIdx).split(" ")
  const right = line.slice(sepIdx + 3).split(" ")
  if (left.length < 5 || right.length < 1) {
    return null
  }
  return {
    mountPoint: unescapeMountinfoPath(left[4]),
    fsType: right[0],
  }
}

function parseMacosMountLine(line: string): MountEntry | null {
  const match = /^.+? on (.+) \(([^,)]+)(?:,.*)?\)$/.exec(line)
  if (!match) {
    return null
  }
  return {
    mountPoint: match[1],
    fsType: match[2].trim(),
  }
}

export function parseMountTable(text: string): readonly MountEntry[] {
  const entries: MountEntry[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) {
      continue
    }
    const parsed = parseMountinfoLine(line) ?? parseMacosMountLine(line)
    if (parsed) {
      entries.push(parsed)
    }
  }
  return entries
}

function normalizePosix(p: string): string {
  const cleaned = p.replaceAll("\\", "/")
  return cleaned.length > 1 && cleaned.endsWith("/") ? cleaned.slice(0, -1) : cleaned
}

export function findLongestPrefixMount(
  targetPath: string,
  mounts: readonly MountEntry[],
): MountEntry | null {
  const normTarget = normalizePosix(targetPath)
  let best: MountEntry | null = null
  let bestLen = -1
  for (const entry of mounts) {
    const normMount = normalizePosix(entry.mountPoint)
    const matches =
      normMount === "/" ||
      normTarget === normMount ||
      normTarget.startsWith(`${normMount}/`)
    if (matches && normMount.length > bestLen) {
      best = entry
      bestLen = normMount.length
    }
  }
  return best
}

export function isDeniedFsType(fsType: string): boolean {
  const lower = fsType.toLowerCase()
  return DENIED_FS_EXACT.has(lower) || lower === "fuse" || lower.startsWith("fuse.")
}

export function detectSyncFolder(targetPath: string): string | null {
  const normalized = targetPath.replaceAll("\\", "/")
  for (const entry of SYNC_FOLDER_PATTERNS) {
    if (entry.match.test(normalized)) {
      return entry.label
    }
  }
  return null
}
