import { execFile } from "node:child_process"
import { packetDuration, type AudioPacket } from "../../domain/speech/limits"

interface AudioHeaders {
  packets: AudioPacket[]
  streams: { codec_type: string; codec_name: string; duration?: string }[]
  format: { duration?: string }
}

export async function inspectDuration(bytes: Buffer, webm: boolean, signal: AbortSignal) {
  // Pin the demuxer and input protocol. Read packet headers from stdin even
  // for fragmented MP4 and live WebM, whose top-level duration can be absent.
  const args = [
    "-v",
    "error",
    "-protocol_whitelist",
    "pipe",
    "-f",
    webm ? "matroska" : "mov",
    "-show_entries",
    "format=duration:stream=codec_type,codec_name,duration:packet=pts_time,duration_time",
    "-of",
    "json",
    "pipe:0",
  ]
  const headers = await new Promise<AudioHeaders | null>((resolve, reject) => {
    const child = execFile(
      "ffprobe",
      args,
      { signal, timeout: 5000, maxBuffer: 4_000_000 },
      (err, stdout, stderr) => {
        if (err?.code === "ENOENT") {
          reject(new Error("Audio inspection requires ffprobe", { cause: err }))
        } else if (err || stderr) {
          resolve(null)
        } else {
          resolve(JSON.parse(stdout) as AudioHeaders)
        }
      },
    )
    child.stdin?.on("error", () => {
      resolve(null)
    })
    child.stdin?.end(bytes)
  })
  if (headers?.streams.length !== 1 || headers.streams[0].codec_type !== "audio") return NaN
  if (webm && headers.streams[0].codec_name !== "opus") return NaN
  return Math.max(
    packetDuration(headers.packets),
    Number(headers.format.duration ?? 0),
    Number(headers.streams[0].duration ?? 0),
  )
}
