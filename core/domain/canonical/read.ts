import {
  CANONICAL_MANIFEST_SCHEMA_NAME,
  CANONICAL_MANIFEST_SCHEMA_VERSION,
  type CanonicalManifest,
} from "./manifest.schema"
import {
  CANONICAL_PAGE_SCHEMA_NAME,
  CANONICAL_PAGE_SCHEMA_VERSION,
  type CanonicalPage,
} from "./page.schema"
import {
  assertValidCanonicalPage,
  CanonicalValidationError,
  validateCanonicalManifest,
} from "./validate"

export class UnsupportedCanonicalSchemaError extends Error {
  readonly code = "unsupported_canonical_schema"
  readonly schemaName: string
  readonly foundVersion: number
  readonly currentVersion: number
  readonly minSupportedVersion: number

  constructor(schemaName: string, foundVersion: number, currentVersion: number) {
    const minSupported = Math.max(1, currentVersion - 1)
    super(
      `Unsupported ${schemaName} schema version ${String(foundVersion)} (reader supports ${String(minSupported)}..${String(currentVersion)})`,
    )
    this.name = "UnsupportedCanonicalSchemaError"
    this.schemaName = schemaName
    this.foundVersion = foundVersion
    this.currentVersion = currentVersion
    this.minSupportedVersion = minSupported
  }
}

export interface VersionedReaderOptions {
  readonly currentVersion?: number
  readonly migrateFromPrevious?: (raw: unknown) => unknown
}

export interface VersionedReader<T> {
  readonly currentVersion: number
  read(raw: unknown): T
}

function extractSchemaVersion(raw: unknown, expectedPrefix: string): number {
  if (typeof raw !== "object" || raw === null) {
    throw new CanonicalValidationError([
      { path: "$", code: "invalid_root", message: "canonical payload must be an object" },
    ])
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.schemaVersion === "number" && Number.isInteger(obj.schemaVersion)) {
    return obj.schemaVersion
  }
  if (typeof obj.schema === "string" && obj.schema.startsWith(`${expectedPrefix}/`)) {
    const parsed = Number(obj.schema.slice(expectedPrefix.length + 1))
    if (Number.isInteger(parsed)) {
      return parsed
    }
  }
  throw new CanonicalValidationError([
    { path: "schemaVersion", code: "missing_schema_version", message: "missing integer schemaVersion" },
  ])
}

function checkVersionRange(
  schemaName: string,
  foundVersion: number,
  currentVersion: number,
): void {
  const minSupportedVersion = currentVersion - 1
  if (foundVersion < 1 || foundVersion < minSupportedVersion || foundVersion > currentVersion) {
    throw new UnsupportedCanonicalSchemaError(schemaName, foundVersion, currentVersion)
  }
}

export function createCanonicalPageReader(
  options: VersionedReaderOptions = {},
): VersionedReader<CanonicalPage> {
  const currentVersion = options.currentVersion ?? CANONICAL_PAGE_SCHEMA_VERSION
  return {
    currentVersion,
    read(raw: unknown): CanonicalPage {
      const version = extractSchemaVersion(raw, CANONICAL_PAGE_SCHEMA_NAME)
      checkVersionRange(CANONICAL_PAGE_SCHEMA_NAME, version, currentVersion)
      const normalized =
        version === currentVersion - 1 && options.migrateFromPrevious
          ? options.migrateFromPrevious(raw)
          : raw
      return assertValidCanonicalPage(normalized)
    },
  }
}

export function createCanonicalManifestReader(
  options: VersionedReaderOptions = {},
): VersionedReader<CanonicalManifest> {
  const currentVersion = options.currentVersion ?? CANONICAL_MANIFEST_SCHEMA_VERSION
  return {
    currentVersion,
    read(raw: unknown): CanonicalManifest {
      const version = extractSchemaVersion(raw, CANONICAL_MANIFEST_SCHEMA_NAME)
      checkVersionRange(CANONICAL_MANIFEST_SCHEMA_NAME, version, currentVersion)
      const normalized =
        version === currentVersion - 1 && options.migrateFromPrevious
          ? options.migrateFromPrevious(raw)
          : raw
      const result = validateCanonicalManifest(normalized)
      if (!result.ok) {
        throw new CanonicalValidationError(result.errors)
      }
      return result.value
    },
  }
}

const defaultPageReader = createCanonicalPageReader()
const defaultManifestReader = createCanonicalManifestReader()

export function readCanonicalPage(raw: unknown): CanonicalPage {
  return defaultPageReader.read(raw)
}

export function readCanonicalManifest(raw: unknown): CanonicalManifest {
  return defaultManifestReader.read(raw)
}
