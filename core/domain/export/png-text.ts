const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])

export interface PngTextEntry {
  readonly keyword: string
  readonly text: string
}

export interface ParsedPngTextChunk extends PngTextEntry {
  readonly crcValid: boolean
}

export type Crc32Fn = (bytes: Uint8Array) => number

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) === 0 ? c >>> 1 : 0xedb88320 ^ (c >>> 1)
    }
    table[n] = c >>> 0
  }
  return table
})()

export function computeCrc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (const b of bytes) {
    c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function readUint32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0
  )
}

function encodeUint32BE(value: number): Uint8Array {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ])
}

function encodeLatin1(raw: string): Uint8Array {
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    out[i] = code <= 0xff ? code : 0x3f
  }
  return out
}

function decodeLatin1(bytes: Uint8Array): string {
  let out = ""
  for (const b of bytes) {
    out += String.fromCharCode(b)
  }
  return out
}

function assertPngSignature(png: Uint8Array): void {
  if (png.byteLength < 8) {
    throw new Error("Invalid PNG: buffer shorter than 8-byte signature")
  }
  for (let i = 0; i < 8; i += 1) {
    if (png[i] !== PNG_SIGNATURE[i]) {
      throw new Error("Invalid PNG signature")
    }
  }
}

function buildTextChunk(entry: PngTextEntry, crc32Fn: Crc32Fn): Uint8Array {
  const keywordBytes = encodeLatin1(entry.keyword.slice(0, 79))
  const textBytes = encodeLatin1(entry.text)
  const data = new Uint8Array(keywordBytes.byteLength + 1 + textBytes.byteLength)
  data.set(keywordBytes, 0)
  data[keywordBytes.byteLength] = 0
  data.set(textBytes, keywordBytes.byteLength + 1)

  const typeBytes = encodeLatin1("tEXt")
  const typeAndData = new Uint8Array(4 + data.byteLength)
  typeAndData.set(typeBytes, 0)
  typeAndData.set(data, 4)

  const crc = crc32Fn(typeAndData) >>> 0
  const chunk = new Uint8Array(12 + data.byteLength)
  chunk.set(encodeUint32BE(data.byteLength), 0)
  chunk.set(typeAndData, 4)
  chunk.set(encodeUint32BE(crc), 4 + typeAndData.byteLength)
  return chunk
}

export function embedPngTextChunks(
  png: Uint8Array,
  entries: readonly PngTextEntry[],
  crc32Fn: Crc32Fn = computeCrc32,
): Uint8Array {
  assertPngSignature(png)
  if (entries.length === 0) return png

  let iendOffset = -1
  let offset = 8
  while (offset + 12 <= png.byteLength) {
    const length = readUint32BE(png, offset)
    const type = decodeLatin1(png.subarray(offset + 4, offset + 8))
    if (type === "IEND") {
      iendOffset = offset
      break
    }
    offset += 12 + length
  }
  if (iendOffset === -1) {
    throw new Error("Invalid PNG: missing IEND chunk")
  }

  const inserted = entries.map((e) => buildTextChunk(e, crc32Fn))
  const insertedLen = inserted.reduce((acc, c) => acc + c.byteLength, 0)
  const out = new Uint8Array(png.byteLength + insertedLen)
  out.set(png.subarray(0, iendOffset), 0)
  let cursor = iendOffset
  for (const chunk of inserted) {
    out.set(chunk, cursor)
    cursor += chunk.byteLength
  }
  out.set(png.subarray(iendOffset), cursor)
  return out
}

export function parsePngTextChunks(
  png: Uint8Array,
  crc32Fn: Crc32Fn = computeCrc32,
): readonly ParsedPngTextChunk[] {
  assertPngSignature(png)
  const results: ParsedPngTextChunk[] = []
  let offset = 8
  while (offset + 12 <= png.byteLength) {
    const length = readUint32BE(png, offset)
    if (offset + 12 + length > png.byteLength) {
      throw new Error("Invalid PNG: truncated chunk")
    }
    const typeAndData = png.subarray(offset + 4, offset + 8 + length)
    const type = decodeLatin1(typeAndData.subarray(0, 4))
    const storedCrc = readUint32BE(png, offset + 8 + length)
    if (type === "tEXt") {
      const data = typeAndData.subarray(4)
      const nulIdx = data.indexOf(0)
      if (nulIdx !== -1) {
        const keyword = decodeLatin1(data.subarray(0, nulIdx))
        const text = decodeLatin1(data.subarray(nulIdx + 1))
        const computedCrc = crc32Fn(typeAndData) >>> 0
        results.push({ keyword, text, crcValid: computedCrc === storedCrc })
      }
    }
    offset += 12 + length
    if (type === "IEND") break
  }
  return results
}
