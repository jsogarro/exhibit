import { expect, it } from "vitest"
import { askHarness } from "./helpers"

it("api: GET /v1/asks lists the caller's asks with keyset paging and each item shows only released sentences", async (ctx) => {
  const h = await askHarness(ctx)
  const ids = [await h.seed(), await h.seed(), await h.seed()].toSorted().toReversed()
  const page = async (suffix: string) => {
    const res = await h.request("GET", suffix)
    expect(res.status).toBe(200)
    return await res.json() as { data: { id: string }[]; page: { nextCursor: string | null } }
  }
  const first = await page("?limit=2")
  expect(first.data.map((row) => row.id)).toEqual(ids.slice(0, 2))
  expect(JSON.stringify(first)).not.toContain("private question")
  const next = await page(`?limit=2&cursor=${encodeURIComponent(first.page.nextCursor ?? "")}`)
  expect(next.data.map((row) => row.id)).toEqual(ids.slice(2))
  expect(next.page.nextCursor).toBeNull()
})
