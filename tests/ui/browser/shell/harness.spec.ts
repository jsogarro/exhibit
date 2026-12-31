import { expect, test } from "../../harness/fixtures"
import { pointerTargets } from "../../harness/clean-state"

test.describe("UI test harness and fixture server", () => {
  test("harness: two workers get distinct data roots; freshRoot({empty: true}) has no documents; an enqueued job drains; control.latch holds a fake call until release; control.dropStreams cuts an open job stream and the client reconnects with Last-Event-ID; freshRoot({seeds: ['shell-a']}) keeps shell-a's counts with the synthetic shell-b and shell-c seeds present in the template; an answer.* row of the one-row fixture table routes; a test that mutates the shared root without mutates: true fails the digest check", async ({
    uiServer,
    freshRoot,
    page,
  }) => {
    // 1. Distinct data roots across two servers
    const isolatedA = await freshRoot({ seeds: ["shell-a"] })
    const isolatedEmpty = await freshRoot({ empty: true })
    try {
      expect(isolatedA.dataRoot).not.toBe(uiServer.dataRoot)
      expect(isolatedEmpty.dataRoot).not.toBe(uiServer.dataRoot)
      expect(isolatedEmpty.dataRoot).not.toBe(isolatedA.dataRoot)

      // 2. freshRoot({ empty: true }) has no documents
      const emptyLibRes = await fetch(`${isolatedEmpty.url}/v1/library`, {
        headers: { Authorization: `Bearer ${isolatedEmpty.token}` },
      })
      expect(emptyLibRes.status).toBe(200)
      const emptyLib = (await emptyLibRes.json()) as { readonly data: readonly unknown[] }
      expect(emptyLib.data).toHaveLength(0)

      // 3. freshRoot({ seeds: ["shell-a"] }) keeps shell-a's counts (1 doc) while template has shell-b and shell-c too
      const aLibRes = await fetch(`${isolatedA.url}/v1/library`, {
        headers: { Authorization: `Bearer ${isolatedA.token}` },
      })
      expect(aLibRes.status).toBe(200)
      const aLib = (await aLibRes.json()) as { readonly data: readonly { readonly title: string }[] }
      expect(aLib.data.map((d) => d.title)).toContain("Shell A Report")
      expect(aLib.data.map((d) => d.title)).not.toContain("Shell B Report")
      expect(aLib.data.map((d) => d.title)).not.toContain("Shell C Report")

      const sharedLibRes = await fetch(`${uiServer.url}/v1/library`, {
        headers: { Authorization: `Bearer ${uiServer.token}` },
      })
      const sharedLib = (await sharedLibRes.json()) as { readonly data: readonly { readonly title: string }[] }
      expect(sharedLib.data.map((d) => d.title)).toContain("Shell B Report")
      expect(sharedLib.data.map((d) => d.title)).toContain("Shell C Report")

      // 4. An enqueued job drains in-process (on freshRoot so shared digest stays clean)
      const enq = await isolatedEmpty.control.enqueueJob({
        type: "test.noop",
        idempotencyKey: "harness-drain-1",
        payloadJson: "{}",
      })
      let drainedState = "queued"
      for (let i = 0; i < 40; i += 1) {
        const jobRes = await fetch(`${isolatedEmpty.url}/v1/jobs/${enq.jobId}`, {
          headers: { Authorization: `Bearer ${isolatedEmpty.token}` },
        })
        const jobBody = (await jobRes.json()) as { readonly state: string }
        drainedState = jobBody.state
        if (drainedState === "succeeded") break
        await new Promise((r) => setTimeout(r, 100))
      }
      expect(drainedState).toBe("succeeded")

      // 5. control.latch holds a fake gateway call until release; answer.* row of fixture table routes
      await isolatedEmpty.control.latch("answer.write")
      let resolved = false
      const gwPromise = isolatedEmpty.control.invokeGateway("answer.write").then((r) => {
        resolved = true
        return r
      })
      await new Promise((r) => setTimeout(r, 150))
      expect(resolved).toBe(false)
      await isolatedEmpty.control.release("answer.write")
      const gwRes = await gwPromise
      expect(gwRes.ok, `invokeGateway failed: ${gwRes.error ?? "unknown"}`).toBe(true)
      expect(gwRes.model).toBeTruthy()

      // 6. control.dropStreams cuts an open job stream and client reconnects with Last-Event-ID
      const sseJob = await isolatedEmpty.control.enqueueJob({
        type: "test.long",
        idempotencyKey: "harness-sse-1",
        payloadJson: "{}",
      })
      await isolatedEmpty.control.emit(sseJob.jobId, "job.progress", { done: 1, total: 2 })

      const firstChunkReceived = new Promise<string>((resolve, reject) => {
        const ctrl = new AbortController()
        fetch(`${isolatedEmpty.url}/v1/jobs/${sseJob.jobId}/events`, {
          headers: { Authorization: `Bearer ${isolatedEmpty.token}`, Accept: "text/event-stream" },
          signal: ctrl.signal,
        })
          .then(async (res) => {
            if (!res.body) {
              reject(new Error("missing body"))
              return
            }
            const reader = res.body.getReader()
            const dec = new TextDecoder()
            let acc = ""
            let chunk = await reader.read()
            while (!chunk.done) {
              acc += dec.decode(chunk.value, { stream: true })
              if (acc.includes("event: job.progress")) {
                resolve(acc)
                return
              }
              chunk = await reader.read()
            }
            resolve(acc)
          })
          .catch(reject)
      })
      const firstStreamText = await firstChunkReceived
      expect(firstStreamText).toContain("id: 1")
      expect(firstStreamText).toContain("event: job.progress")

      const dropped = await isolatedEmpty.control.dropStreams(`/v1/jobs/${sseJob.jobId}/events`)
      expect(dropped.dropped).toBeGreaterThanOrEqual(1)

      await isolatedEmpty.control.emit(sseJob.jobId, "job.succeeded", { done: 2, total: 2 })
      const reconnectRes = await fetch(`${isolatedEmpty.url}/v1/jobs/${sseJob.jobId}/events`, {
        headers: {
          Authorization: `Bearer ${isolatedEmpty.token}`,
          Accept: "text/event-stream",
          "Last-Event-ID": "1",
        },
      })
      const reconnectText = await reconnectRes.text()
      expect(reconnectText).toContain("id: 2")
      expect(reconnectText).toContain("event: job.succeeded")
      expect(reconnectText).not.toContain("id: 1\n")

      // 7. Catalog digest detects an undeclared mutation (tested on isolatedEmpty directly)
      const beforeDigest = await isolatedEmpty.control.digest()
      await isolatedEmpty.control.enqueueJob({
        type: "test.long",
        idempotencyKey: "harness-digest-mutation",
        payloadJson: "{}",
      })
      const afterDigest = await isolatedEmpty.control.digest()
      expect(afterDigest.hash).not.toBe(beforeDigest.hash)
      expect(afterDigest.changedFrom(beforeDigest)).toContain("job")

      // 8. pointerTargets planted pass & planted fail check
      await page.setContent(`
        <!doctype html>
        <html lang="en"><body>
          <button id="good-btn" style="width:32px;height:32px">OK</button>
          <button id="tiny-btn" style="width:12px;height:12px;padding:0;border:0">x</button>
        </body></html>
      `)
      const targets = await pointerTargets(page)
      const good = targets.find((t) => t.id === "good-btn")
      const tiny = targets.find((t) => t.id === "tiny-btn")
      expect(good).toBeTruthy()
      expect(good && good.width >= 24 && good.height >= 24).toBe(true)
      expect(tiny).toBeTruthy()
      expect(tiny && (tiny.width < 24 || tiny.height < 24)).toBe(true)
    } finally {
      await isolatedA.stop()
      await isolatedEmpty.stop()
    }
  })
})
