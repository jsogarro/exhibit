// Unit-normalised components have stddev 1/sqrt(dims); 32*sqrt(dims) maps ~4 sigma to the int8 limit.
const SIGMA_SCALE = 32

export function quantizeInt8(vector: Float32Array): Int8Array {
  let sumSq = 0
  for (const x of vector) sumSq += x * x
  const norm = Math.sqrt(sumSq)
  const out = new Int8Array(vector.length)
  if (norm === 0) return out
  const scale = (SIGMA_SCALE * Math.sqrt(vector.length)) / norm
  for (let i = 0; i < vector.length; i += 1) out[i] = Math.max(-127, Math.min(127, Math.round(vector[i] * scale)))
  return out
}

// The exact top `want` sits inside the int8 top 3*want (recall 1.0 on the G3 fixture at 256 dims); 32 floors small pages.
export function rescoreCount(want: number): number {
  return Math.max(want * 3, 32)
}
