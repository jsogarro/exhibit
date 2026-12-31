export const MAX_AUDIO_BYTES = 10_000_000
export const MAX_AUDIO_SECONDS = 60

export interface AudioPacket {
  readonly pts_time?: string
  readonly duration_time?: string
}

function packetMicros(value: string | undefined): number {
  return Math.round(Number(value) * 1e6)
}

// Live MediaRecorder containers can omit the final duration. Packet timestamps
// cover gaps; summing packet lengths also covers overlapping timestamps.
// Some ffprobe versions omit duration_time on a leading priming packet even
// when pts_time is valid; infer it strictly from the next packet's pts_time.
export function packetDuration(packets: readonly AudioPacket[]): number {
  let first = 0
  let end = 0
  let total = 0
  for (let i = 0; i < packets.length; i += 1) {
    const packet = packets[i]
    const start = packetMicros(packet.pts_time)
    const duration =
      packet.duration_time === undefined
        ? packetMicros(packets[i + 1]?.pts_time) - start
        : packetMicros(packet.duration_time)
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(duration) || duration <= 0) return NaN
    first = Math.min(first, start)
    end = Math.max(end, start + duration)
    total += duration
  }
  return Math.max(end - first, total) / 1e6
}
