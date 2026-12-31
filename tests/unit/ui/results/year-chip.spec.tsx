import { fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"
import { expect, it, vi } from "vitest"

import { Results } from "../../../../ui/results/Results"
import type { UrlParams } from "../../../../ui/url/params"
import { createFakeFetch } from "./fake-fetch"

const box = () => screen.getByRole<HTMLInputElement>("combobox", { name: /search/i })

it("removing a typed year clears it from the input, URL state and search request", ({ onTestFinished }) => {
  const network = createFakeFetch()
  onTestFinished(() => { vi.unstubAllGlobals() })
  vi.stubGlobal("fetch", network.fetchImpl)
  const writes = vi.fn()
  function Gallery() {
    const [params, setParams] = useState<UrlParams>({ mode: "keyword" })
    return <Results params={params} write={(next) => { writes(next); setParams(next) }} />
  }
  render(<Gallery />)
  fireEvent.change(box(), { target: { value: "World Bank 2019 outlook" } })
  fireEvent.keyDown(box(), { key: "Enter" })
  const latestSearch = () => network.calls.filter((call) => call.url.pathname === "/v1/search").at(-1)
  const first = latestSearch()
  expect(first?.method).toBe("GET")
  expect(Object.fromEntries(first?.url.searchParams ?? [])).toMatchObject({
    q: "World Bank outlook",
    mode: "keyword",
    editionFrom: "2019-01",
    editionTo: "2019-12-31",
    includeUndated: "true",
  })
  fireEvent.click(screen.getByRole("button", { name: "Remove filter: 2019" }))
  expect(writes).toHaveBeenLastCalledWith(expect.objectContaining({ q: "World Bank outlook" }))
  expect(writes.mock.lastCall?.[0]).not.toHaveProperty("from")
  const search = latestSearch()
  expect(search?.method).toBe("GET")
  expect(search?.url.searchParams.get("q")).toBe("World Bank outlook")
  expect(search?.url.searchParams.get("mode")).toBe("keyword")
  expect(search?.url.searchParams.has("editionFrom")).toBe(false)
  expect(search?.url.searchParams.has("editionTo")).toBe(false)
  expect(search?.url.searchParams.has("includeUndated")).toBe(false)
  expect(box().value).toBe("World Bank outlook")
})
