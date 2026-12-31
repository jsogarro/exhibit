import { z } from "zod"
import { inspectDuration } from "../../core/application/speech/duration"
import { speechSubjectSchema } from "../../core/application/speech/subject"
import { MAX_AUDIO_BYTES, MAX_AUDIO_SECONDS } from "../../core/domain/speech/limits"
import { ProblemError } from "../problems"
import { route } from "../route"
import { parseStrictJsonBody } from "../strict-body"

function tooLarge() {
  return new ProblemError(413, "payload_too_large", "Voice request exceeds the size limit")
}

async function boundedBody(request: Request, limit: number) {
  if (Number(request.headers.get("content-length")) > limit) throw tooLarge()
  const reader = request.body?.getReader()
  if (!reader) throw new ProblemError(400, "invalid_parameter", "Missing request body")
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > limit) {
        await reader.cancel()
        throw tooLarge()
      }
      chunks.push(chunk.value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, size)
}

async function readClip(request: Request) {
  const mime = request.headers.get("content-type") ?? ""
  if (!/^multipart\/form-data\b/i.test(mime)) return { mime, bytes: await boundedBody(request, MAX_AUDIO_BYTES) }
  // Allow MIME headers and delimiters in addition to the audio payload.
  const envelope = await boundedBody(request, MAX_AUDIO_BYTES + 16_384)
  const form = await new Response(envelope, { headers: { "content-type": mime } }).formData().catch(() => null)
  const parts = Array.from(form?.entries() ?? [])
  const field = parts[0]
  if (parts.length !== 1 || !["audio", "file"].includes(field[0]) || typeof field[1] === "string") {
    throw new ProblemError(400, "invalid_parameter", "Expected one audio file")
  }
  return { mime: field[1].type, bytes: Buffer.from(await field[1].arrayBuffer()) }
}

async function audioInput(clip: Awaited<ReturnType<typeof readClip>>, signal: AbortSignal) {
  const { bytes, mime } = clip
  const webm = /^audio\/webm(?:\s*;\s*codecs="?opus"?)?$/i.test(mime)
  if (!webm && mime.toLowerCase() !== "audio/mp4")
    throw new ProblemError(415, "unsupported_media_type", "Expected WebM Opus or MP4 audio")
  const seconds = await inspectDuration(bytes, webm, signal)
  if (!Number.isFinite(seconds) || seconds <= 0)
    throw new ProblemError(400, "unreadable", "Cannot determine audio duration")
  if (seconds > MAX_AUDIO_SECONDS) throw new ProblemError(413, "payload_too_large", "Audio exceeds 60 seconds")
  return { bytes, mime, seconds, filename: webm ? "clip.webm" : "clip.mp4" }
}

const voice = {
  method: "POST",
  readOnly: true,
  scope: "read",
  permission: "voice",
  rateClass: "read",
  streamBody: true,
  idempotency: "none",
} as const
const unavailable = (task: string) =>
  new ProblemError(501, "capability_unavailable", "No eligible " + task + " row")

export const transcriptionRoute = route({
  ...voice,
  path: "/v1/voice/transcriptions",
  operationId: "transcribeAudio",
  response: z.object({ text: z.string(), language: z.string().nullable(), confidence: z.number().nullable() }),
  async handler({ principal, requestId, request, services }) {
    if (!services.speech) throw unavailable("stt")
    const clip = await readClip(request)
    if (clip.bytes.length > MAX_AUDIO_BYTES) throw tooLarge()
    const result = await services.speech.transcribe(
      { principal, requestId, signal: request.signal },
      await audioInput(clip, request.signal),
    )
    if (result.status === "unavailable") throw unavailable("stt")
    return { body: result.value }
  },
})

export const speechRoute = route({
  ...voice,
  path: "/v1/voice/speech",
  operationId: "speakReleasedSubject",
  response: z.string(),
  async handler({ principal, requestId, request, services }) {
    const bytes = await boundedBody(request, MAX_AUDIO_BYTES)
    const { subject } = await parseStrictJsonBody(request, z.strictObject({ subject: speechSubjectSchema }), bytes)
    if (!services.speech) throw unavailable("tts")
    const result = await services.speech.speak({ principal, requestId, signal: request.signal }, subject)
    if (result.status === "unavailable") throw unavailable("tts")
    if (result.status === "missing") throw new ProblemError(404, "not_found", "Released speech subject not found")
    return {
      rawResponse: new Response(Buffer.from(result.value.audioBase64, "base64"), {
        headers: { "content-type": result.value.contentType, "cache-control": "no-store" },
      }),
    }
  },
})
