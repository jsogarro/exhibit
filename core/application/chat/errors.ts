export type ConversationErrorCode =
  | "invalid_parameter"
  | "invalid_cursor"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "budget_exhausted"
  | "capability_unavailable"

export class ConversationServiceError extends Error {
  readonly status: number
  readonly code: ConversationErrorCode
  readonly title: string
  readonly headers?: Readonly<Record<string, string>>

  constructor(params: {
    readonly status: number
    readonly code: ConversationErrorCode
    readonly title: string
    readonly detail?: string
    readonly headers?: Readonly<Record<string, string>>
  }) {
    super(params.detail ?? params.title)
    this.name = "ConversationServiceError"
    this.status = params.status
    this.code = params.code
    this.title = params.title
    this.headers = params.headers
  }
}
