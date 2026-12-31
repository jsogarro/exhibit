import { readFileSync } from "node:fs"

export type JpegDimensions = {
  readonly width: number
  readonly height: number
}

const SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
])

export function jpegSize(input: string | Buffer): JpegDimensions {
  const buf = typeof input === "string" ? readFileSync(input) : input
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new Error("Not a JPEG file")
  }

  let offset = 2
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) {
      throw new Error(`Invalid JPEG marker at offset ${offset}`)
    }
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1
    }
    const marker = buf[offset]
    offset += 1

    if (marker === 0xd9 || marker === 0xda) {
      break
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue
    }

    if (offset + 2 > buf.length) {
      break
    }
    const segmentLength = buf.readUInt16BE(offset)
    if (SOF_MARKERS.has(marker)) {
      if (offset + 7 > buf.length) {
        throw new Error("Truncated JPEG SOF header")
      }
      const height = buf.readUInt16BE(offset + 3)
      const width = buf.readUInt16BE(offset + 5)
      return { width, height }
    }
    offset += segmentLength
  }

  throw new Error("JPEG SOF header not found")
}
