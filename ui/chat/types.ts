import type { operations } from "../api/schema"

type JsonReply<K extends keyof operations, S extends number> =
  S extends keyof operations[K]["responses"]
    ? operations[K]["responses"][S] extends { readonly content: { readonly "application/json": infer T } }
      ? T
      : never
    : never

export type ChatCapabilities = JsonReply<"getChatCapabilities", 200>
export type ChatReadinessState = ChatCapabilities["state"]
export type ConversationSummary = JsonReply<"createConversation", 201>
export type ConversationListResponse = JsonReply<"listConversations", 200>
export type ConversationDetail = JsonReply<"getConversation", 200>
export type ConversationTurn = JsonReply<"appendConversationTurn", 202>
export type StopConversationResponse = JsonReply<"stopConversation", 200>
export type DeleteConversationResponse = JsonReply<"deleteConversation", 200>
export type DocumentVersionPage = JsonReply<"getDocumentVersionPage", 200>
export type BrowseItemsResponse = JsonReply<"listItems", 200>

export type PinnedSource = ConversationSummary["sources"][number]
export type TurnState = ConversationTurn["state"]
export type ChatAnswer = NonNullable<ConversationTurn["answer"]>
export type ChatSentence = ChatAnswer["sentences"][number]
export type ChatItemRef = ChatSentence["refs"][number]
export type ReleasedSpanRef = NonNullable<ChatSentence["spanRefs"]>[number]
export type SpanHighlight = NonNullable<ReleasedSpanRef["highlight"]>
export type ExhibitCard = ConversationTurn["exhibits"][number]
export type ExhibitCoverage = NonNullable<ChatAnswer["exhibitCoverage"]>
export type ClarificationNeed = NonNullable<ChatAnswer["clarification"]>
