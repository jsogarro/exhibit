export interface ScannedFolderFile {
  readonly locator: string
  readonly absPath: string
  readonly sizeBytes: number
  readonly mtimeMs: number
}

export interface SourceFolderScanner {
  scan(
    rootDir: string,
    options?: { readonly stabilityDelayMs?: number },
  ): Promise<readonly ScannedFolderFile[]>
  hashFile(absPath: string): Promise<{ readonly sha256: string; readonly sizeBytes: number }>
  copyToInbox(
    absPath: string,
    destPath: string,
    maxBytes: number,
  ): Promise<{ readonly sha256: string; readonly sizeBytes: number }>
}

export interface FakeFolderEntry {
  readonly locator: string
  readonly sha256: string
  readonly bytes: Uint8Array
  readonly mtimeMs?: number
}

export function createFakeSourceFolderScanner(
  getEntries: (rootDir: string) => readonly FakeFolderEntry[],
): SourceFolderScanner {
  function findEntry(absPath: string): FakeFolderEntry {
    const dir = absPath.slice(0, absPath.lastIndexOf("/"))
    const match = getEntries(dir).find((e) => absPath.endsWith(`/${e.locator}`))
    if (!match) throw new Error(`Fake file not found: ${absPath}`)
    return match
  }

  return {
    scan(rootDir) {
      return Promise.resolve(
        getEntries(rootDir).map((e) => ({
          locator: e.locator,
          absPath: `${rootDir}/${e.locator}`,
          sizeBytes: e.bytes.byteLength,
          mtimeMs: e.mtimeMs ?? 1_000,
        })),
      )
    },
    hashFile(absPath) {
      try {
        const e = findEntry(absPath)
        return Promise.resolve({ sha256: e.sha256, sizeBytes: e.bytes.byteLength })
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)))
      }
    },
    copyToInbox(absPath, _destPath, maxBytes) {
      try {
        const e = findEntry(absPath)
        if (e.bytes.byteLength > maxBytes) {
          return Promise.reject(new Error("File exceeds maxBytes"))
        }
        return Promise.resolve({ sha256: e.sha256, sizeBytes: e.bytes.byteLength })
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)))
      }
    },
  }
}
