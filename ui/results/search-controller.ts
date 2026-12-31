import { apiClient, ApiClientError, type ApiClient } from "../api/client"
import { browseUrl, keywordUrl, postBody, requestKey, type PostOverrides, type SearchPayload, type SearchRequest } from "./api"
import { appendGroups, INITIAL_STATE, toData, type ResultData, type ResultSource, type SearchController, type SearchState } from "./search-state"

export type { SearchController, SearchState } from "./search-state"

interface SearchControllerDeps {
  readonly client?: ApiClient
  readonly onSettle?: (req: SearchRequest) => void
  readonly allowHybrid?: boolean
}

class GallerySearch implements SearchController {
  private readonly listeners = new Set<() => void>()
  private readonly client: ApiClient
  private readonly allowHybrid: boolean
  private state = INITIAL_STATE
  private request: SearchRequest = {}
  private overrides: PostOverrides = {}
  private key = ""
  private rankedKey: string | null = null
  private held = false
  private pending: ResultData | null = null
  private keyword?: AbortController
  private primary?: AbortController
  private paging?: AbortController
  private debounce?: ReturnType<typeof setTimeout>
  private pause?: ReturnType<typeof setTimeout>

  private settle?: (req: SearchRequest) => void

  constructor(deps: SearchControllerDeps) {
    this.settle = deps.onSettle
    this.client = deps.client ?? apiClient
    this.allowHybrid = deps.allowHybrid ?? false
  }

  onSettled = (listener: (req: SearchRequest) => void) => {
    this.settle = listener
    return () => { this.settle = undefined }
  }

  getState = () => this.state

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private set(patch: Partial<SearchState>) {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }

  private begin(req: SearchRequest, overrides: PostOverrides = {}) {
    clearTimeout(this.debounce)
    clearTimeout(this.pause)
    this.keyword?.abort()
    this.primary?.abort()
    this.paging?.abort()
    this.request = req
    this.overrides = overrides
    this.key = requestKey(req)
    this.rankedKey = null
    this.pending = null
    this.set({ moreLoading: false, swapReady: false, added: 0 })
  }

  private replace(source: ResultSource, data: ResultData) {
    this.set({
      key: this.key, source, data, phase: "ready", problem: null, swapReady: false,
      added: 0, moreLoading: false, hybridPending: source === "keyword" && this.state.hybridPending,
      resultVersion: this.state.resultVersion + 1,
    })
  }

  private fail(error: unknown, signal: AbortSignal) {
    if (signal.aborted || (error instanceof Error && error.name === "AbortError")) return
    const problem = error instanceof ApiClientError ? error : { code: "offline", status: 0, requestId: "", title: "Offline", detail: "" }
    this.set({ problem, phase: "ready", hybridPending: false, moreLoading: false })
  }

  private fetchPage(source: ResultSource, signal: AbortSignal, cursor?: string) {
    if (source === "hybrid") {
      return this.client.requestJson<SearchPayload>("/v1/search", { method: "POST", body: postBody(this.request, this.overrides, cursor), signal })
    }
    const url = source === "browse" ? browseUrl(this.request, cursor) : keywordUrl(this.request, cursor)
    return this.client.requestJson<SearchPayload>(url, { signal })
  }

  private async keywordSearch() {
    const ctrl = new AbortController()
    this.keyword = ctrl
    if (!this.allowHybrid) {
      this.set({ phase: this.state.data ? this.state.phase : "loading", problem: null })
    }
    try {
      const response = await this.fetchPage("keyword", ctrl.signal)
      if (!ctrl.signal.aborted && this.key !== this.rankedKey) this.replace("keyword", toData(response.data))
    } catch (error) {
      this.fail(error, ctrl.signal)
    }
  }

  private async search(source: "hybrid" | "browse") {
    const ctrl = new AbortController()
    this.primary = ctrl
    this.set({ phase: this.state.data ? this.state.phase : "loading", problem: null, hybridPending: source === "hybrid" })
    try {
      const response = await this.fetchPage(source, ctrl.signal)
      if (ctrl.signal.aborted) return
      const data = toData(response.data)
      if (source === "hybrid") {
        this.rankedKey = this.key
        this.keyword?.abort()
        if (this.held && this.state.source === "keyword" && this.state.key === this.key) {
          this.pending = data
          this.set({ swapReady: true, hybridPending: false })
          return
        }
      }
      this.replace(source, data)
    } catch (error) {
      this.fail(error, ctrl.signal)
    }
  }

  typing = (req: SearchRequest, overrides: PostOverrides = {}) => {
    this.begin(req, overrides)
    const trimmed = req.q?.trim() ?? ""
    if (!trimmed) return
    if (trimmed.length >= 2) {
      this.set({ hybridPending: this.allowHybrid, phase: this.state.data ? this.state.phase : "loading" })
      this.debounce = setTimeout(() => { void this.keywordSearch() }, 30)
    }
    this.pause = setTimeout(() => {
      this.settle?.(req)
      if (this.allowHybrid) {
        void this.search("hybrid")
      } else if (trimmed.length < 2) {
        void this.keywordSearch()
      }
    }, 300)
  }

  enter = (req: SearchRequest, overrides: PostOverrides = {}) => {
    this.begin(req, overrides)
    if (this.allowHybrid || overrides.similarTo || overrides.mode === "semantic") {
      void this.search("hybrid")
    } else {
      void this.keywordSearch()
    }
  }

  browse = (req: SearchRequest) => {
    this.begin(req)
    void this.search("browse")
  }

  retry = () => {
    if (this.request.q || this.overrides.similarTo) this.enter(this.request, this.overrides)
    else this.browse(this.request)
  }

  more = () => {
    const { data, source, moreLoading } = this.state
    if (data?.nextCursor && source && !moreLoading) void this.append(source, data.nextCursor)
  }

  private async append(source: ResultSource, cursor: string) {
    const ctrl = new AbortController()
    this.paging = ctrl
    this.set({ moreLoading: true })
    try {
      const response = await this.fetchPage(source, ctrl.signal, cursor)
      const previous = this.state.data
      if (ctrl.signal.aborted || previous?.nextCursor !== cursor || this.state.source !== source) return
      const next = toData(response.data)
      this.set({ moreLoading: false, added: next.hits.length, data: {
        ...next, hits: [...previous.hits, ...next.hits], groups: appendGroups(previous.groups, next.groups),
      } })
    } catch (error) {
      if (ctrl.signal.aborted) return
      if (error instanceof ApiClientError && error.code === "invalid_cursor") this.retry()
      else this.fail(error, ctrl.signal)
    }
  }

  setSwapHeld = (held: boolean) => {
    this.held = held
    if (!held) this.applyPendingSwap()
  }

  applyPendingSwap = () => {
    if (!this.pending) return
    this.replace("hybrid", this.pending)
    this.pending = null
  }

  dispose = () => {
    clearTimeout(this.debounce)
    clearTimeout(this.pause)
    this.keyword?.abort()
    this.primary?.abort()
    this.paging?.abort()
    this.listeners.clear()
  }
}

export function createSearchController(deps: SearchControllerDeps = {}): SearchController {
  return new GallerySearch(deps)
}
