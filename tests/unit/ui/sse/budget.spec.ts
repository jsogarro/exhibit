import { describe, expect, it } from "vitest"

import { createConnectionBudget, openResilientJobStream } from "../../../../ui/sse"

function makeSseResponse(chunks: readonly string[], status = 200, headers: Record<string, string> = {}): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(stream, {
    status,
    headers: { "Content-Type": "text/event-stream", ...headers },
  })
}

describe("SSE connection budget and Last-Event-ID resume", () => {
  it("sse: a sixth stream is refused locally and the caller polls; an in-flight content PUT takes a budget slot, so streams plus uploads never exceed 5; with five streams open a PUT preempts the least recently visible stream, which falls back to polling; at most 2 PUTs run at once and a third waits; resume sends Last-Event-ID", async () => {
    const budget = createConnectionBudget({ maxConnections: 5, maxConcurrentPuts: 2 })
    const preempted: string[] = []

    // Open 5 streams with distinct visibility timestamps (s2 is least recently visible)
    const timestamps: Record<string, number> = { s1: 100, s2: 50, s3: 200, s4: 300, s5: 400 }
    const leases = Object.entries(timestamps).map(([id, ts]) =>
      budget.acquireStream(id, {
        lastVisibleAt: ts,
        onPreempt: () => {
          preempted.push(id)
        },
      }),
    )
    expect(leases.every((l) => l.acquired)).toBe(true)
    expect(budget.snapshot()).toEqual({ streams: 5, puts: 0, total: 5 })

    // 6th stream is refused locally so the caller polls instead of opening a 6th connection
    const sixth = budget.acquireStream("s6", {
      lastVisibleAt: 500,
      onPreempt: () => {
        preempted.push("s6")
      },
    })
    expect(sixth.acquired).toBe(false)
    expect(budget.snapshot().total).toBe(5)

    // With 5 streams open, an in-flight content PUT preempts the least recently visible stream (s2)
    const put1 = await budget.acquirePut()
    expect(preempted).toEqual(["s2"])
    expect(budget.snapshot()).toEqual({ streams: 4, puts: 1, total: 5 })

    // A 2nd PUT preempts the next least recently visible stream (s1)
    const put2 = await budget.acquirePut()
    expect(preempted).toEqual(["s2", "s1"])
    expect(budget.snapshot()).toEqual({ streams: 3, puts: 2, total: 5 })

    // A 3rd PUT waits because at most 2 PUTs run at once
    let put3Acquired = false
    const put3Promise = budget.acquirePut().then((lease) => {
      put3Acquired = true
      return lease
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(put3Acquired).toBe(false)
    expect(budget.snapshot()).toEqual({ streams: 3, puts: 2, total: 5 })

    // Releasing put1 wakes put3 immediately, still keeping total <= 5 and puts <= 2
    put1.release()
    const put3 = await put3Promise
    expect(put3Acquired).toBe(true)
    expect(budget.snapshot().puts).toBe(2)
    expect(budget.snapshot().total).toBeLessThanOrEqual(5)

    put2.release()
    put3.release()
    for (const lease of leases) lease.release()
    expect(budget.snapshot()).toEqual({ streams: 0, puts: 0, total: 0 })

    // Resume sends Last-Event-ID after a mid-stream disconnect
    const seenLastEventIds: (string | null)[] = []
    const receivedEvents: { readonly id?: string; readonly event: string; readonly data: string }[] = []
    let attempt = 0

    const fakeFetch: typeof fetch = (_input, init) => {
      attempt += 1
      const headers = new Headers(init?.headers)
      seenLastEventIds.push(headers.get("Last-Event-ID"))

      if (attempt === 1) {
        const encoder = new TextEncoder()
        let pulls = 0
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1
            if (pulls === 1) {
              controller.enqueue(encoder.encode('id: 1\nevent: job.progress\ndata: {"done":5,"total":20}\n\n'))
            } else {
              controller.error(new Error("socket destroyed"))
            }
          },
        })
        return Promise.resolve(new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } }))
      }
      return Promise.resolve(
        makeSseResponse([
          'id: 2\nevent: job.progress\ndata: {"done":10,"total":20}\n\n',
          'id: 3\nevent: job.succeeded\ndata: {}\n\n',
        ]),
      )
    }

    const result = await openResilientJobStream({
      jobId: "job_01TESTRESUME00000000000001",
      fetchImpl: fakeFetch,
      retryDelayMs: 5,
      onEvent: (ev) => {
        receivedEvents.push(ev)
      },
    })

    expect(result.reason).toBe("terminal")
    expect(seenLastEventIds).toEqual([null, "1"])
    expect(receivedEvents.map((e) => `${e.id ?? ""}:${e.event}`)).toEqual([
      "1:job.progress",
      "2:job.progress",
      "3:job.succeeded",
    ])
  })
})
