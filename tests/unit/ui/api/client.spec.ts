import { describe, expect, it } from "vitest"

import { ApiClientError, createApiClient, createIdempotencyKey } from "../../../../ui/api/client"

const problemFetch: typeof fetch = () =>
  Promise.resolve(
    new Response(
      JSON.stringify({
        type: "urn:exhibit:problem:budget_exhausted",
        title: "Budget Exhausted",
        status: 429,
        detail: "Monthly limit reached",
        code: "budget_exhausted",
        requestId: "req_abc123",
      }),
      {
        status: 429,
        headers: { "Content-Type": "application/problem+json", "X-Request-Id": "req_abc123" },
      },
    ),
  )

describe("API client", () => {
  it("api client: problem+json parses to {code,status,requestId}; 409 idempotency_in_progress retries after Retry-After with the same key", async () => {
    // 1. problem+json parsing
    const client1 = createApiClient({ fetchImpl: problemFetch, sleep: () => Promise.resolve() })
    await expect(client1.requestJson("/v1/search")).rejects.toMatchObject({
      code: "budget_exhausted",
      status: 429,
      requestId: "req_abc123",
    })

    // 2. 409 idempotency_in_progress retries after Retry-After with the same key
    const seenKeys: (string | null)[] = []
    const sleepDurations: number[] = []
    let callCount = 0
    const retryFetch: typeof fetch = (_input, init) => {
      callCount += 1
      const headers = new Headers(init?.headers)
      seenKeys.push(headers.get("Idempotency-Key"))
      if (callCount === 1) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              type: "urn:exhibit:problem:idempotency_in_progress",
              title: "Conflict",
              status: 409,
              detail: "Request in progress",
              code: "idempotency_in_progress",
              requestId: "req_retry1",
            }),
            {
              status: 409,
              headers: {
                "Content-Type": "application/problem+json",
                "Retry-After": "2",
              },
            },
          ),
        )
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json", ETag: '"v2"' },
        }),
      )
    }

    const client2 = createApiClient({
      fetchImpl: retryFetch,
      sleep: (ms) => {
        sleepDurations.push(ms)
        return Promise.resolve()
      },
    })
    const key = createIdempotencyKey()
    const res = await client2.requestJson<{ readonly ok: boolean }>("/v1/uploads", {
      method: "POST",
      body: { name: "a.pdf" },
      idempotencyKey: key,
    })

    expect(res.data).toEqual({ ok: true })
    expect(res.etag).toBe('"v2"')
    expect(seenKeys).toEqual([key, key])
    expect(sleepDurations).toEqual([2000])

    // 3. Network failure and non-JSON 5xx map to offline
    const offlineClient = createApiClient({
      fetchImpl: () => Promise.reject(new TypeError("Failed to fetch")),
      sleep: () => Promise.resolve(),
    })
    try {
      await offlineClient.requestJson("/v1/me")
      expect.unreachable("should have thrown")
    } catch (err) {
      expect(err).toBeInstanceOf(ApiClientError)
      expect((err as ApiClientError).code).toBe("offline")
    }

    const html502Client = createApiClient({
      fetchImpl: () =>
        Promise.resolve(new Response("<html>Bad Gateway</html>", { status: 502, headers: { "Content-Type": "text/html" } })),
      sleep: () => Promise.resolve(),
    })
    await expect(html502Client.requestJson("/v1/me")).rejects.toMatchObject({
      code: "offline",
      status: 502,
    })
  })
})
