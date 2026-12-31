import { describe, expect, it } from "vitest"

import { openSseStream, SseHttpError, type SseEvent } from "../../../../ui/api/sse"

function streamFromChunks(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk)
      }
      controller.close()
    },
  })
}

const rateLimitedFetch: typeof fetch = () =>
  Promise.resolve(
    new Response(
      JSON.stringify({
        type: "urn:exhibit:problem:rate_limited",
        title: "Too Many Requests",
        status: 429,
        detail: "Stream limit exceeded",
        code: "rate_limited",
        requestId: "req_sse_429",
      }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/problem+json",
          "Retry-After": "3",
        },
      },
    ),
  )

describe("fetch SSE reader", () => {
  it("sse: chunks split mid-line and mid-UTF-8, CRLF, multi-line data, comments, id and retry fields, a last event with no blank line, and a non-200 with Retry-After parse as the spec says", async () => {
    const encoder = new TextEncoder()
    const emojiBytes = encoder.encode("héllo 🌍")
    // Split UTF-8 multi-byte character AND a CRLF (\r | \n) across chunks
    const partA = encoder.encode(": keepalive comment\r\nid: 7\r\nretry: 1500\r\nevent: job.prog")
    const partB = encoder.encode("ress\r")
    const partB2 = new Uint8Array([
      ...encoder.encode("\ndata: "),
      ...emojiBytes.slice(0, 8),
    ])
    const partC = new Uint8Array([
      ...emojiBytes.slice(8),
      ...encoder.encode("\r\ndata: second line\r\n\r\n"),
    ])
    // Last event with NO trailing blank line at EOF
    const partD = encoder.encode("id: 8\nevent: job.succeeded\ndata: {\"done\":true}")

    const received: SseEvent[] = []
    let retryMsSeen: number | undefined

    const fetchImpl: typeof fetch = () =>
      Promise.resolve(
        new Response(streamFromChunks([partA, partB, partB2, partC, partD]), {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        }),
      )

    const result = await openSseStream("/v1/jobs/job_1/events", {
      fetchImpl,
      onEvent: (ev) => {
        received.push(ev)
      },
      onRetry: (ms) => {
        retryMsSeen = ms
      },
    })

    expect(retryMsSeen).toBe(1500)
    expect(result.lastEventId).toBe("8")
    expect(received).toEqual([
      {
        id: "7",
        event: "job.progress",
        data: "héllo 🌍\nsecond line",
      },
      {
        id: "8",
        event: "job.succeeded",
        data: "{\"done\":true}",
      },
    ])

    // Non-200 with Retry-After throws SseHttpError exposing status and retryAfterMs
    try {
      await openSseStream("/v1/jobs/job_2/events", {
        fetchImpl: rateLimitedFetch,
        onEvent: (ev) => {
          received.push(ev)
        },
      })
      expect.unreachable("should have thrown SseHttpError")
    } catch (err) {
      expect(err).toBeInstanceOf(SseHttpError)
      const sseErr = err as SseHttpError
      expect(sseErr.status).toBe(429)
      expect(sseErr.retryAfterMs).toBe(3000)
      expect(sseErr.code).toBe("rate_limited")
    }
  })
})
