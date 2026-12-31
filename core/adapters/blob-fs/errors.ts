export class BlobTooLargeError extends Error {
  readonly code = "blob_too_large"
  constructor(maxBytes: number) {
    super(`Blob exceeded maximum allowed size of ${String(maxBytes)} bytes`)
    this.name = "BlobTooLargeError"
  }
}

export class BlobHashMismatchError extends Error {
  readonly code = "blob_hash_mismatch"
  constructor(expected: string, actual: string) {
    super(`Blob hash mismatch: expected ${expected}, got ${actual}`)
    this.name = "BlobHashMismatchError"
  }
}

export class BlobNotFoundError extends Error {
  readonly code = "blob_not_found"
  constructor(sha256: string) {
    super(`Blob not found: ${sha256}`)
    this.name = "BlobNotFoundError"
  }
}

export class BlobCorruptError extends Error {
  readonly code = "blob_corrupt"
  constructor(sha256: string) {
    super(`Blob integrity check failed for ${sha256}`)
    this.name = "BlobCorruptError"
  }
}

export class BlobMissingError extends Error {
  readonly code = "blob_missing"
  constructor(sha256: string) {
    super(`Blob row or file missing before reference commit: ${sha256}`)
    this.name = "BlobMissingError"
  }
}
