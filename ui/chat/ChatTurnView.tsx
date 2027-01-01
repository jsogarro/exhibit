"use client"

import type { ApiClient } from "../api/client"
import { CHAT_STRINGS } from "../strings/chat"
import { CitationChipButton, CitationLegend, collectTurnCitations, type TurnCitationIndex } from "./ChatCitations"
import { ChatExhibitCard } from "./ChatExhibitCard"
import { formatMicrosUsd, isActiveTurnState } from "./format"
import type { ChatAnswer, ChatItemRef, ClarificationNeed, ConversationTurn, ExhibitCard, ReleasedSpanRef, TurnState } from "./types"

export interface ChatTurnViewProps {
  readonly turn: ConversationTurn
  readonly client?: ApiClient
  readonly progressLabel?: string | null
  readonly scopeValid: boolean
  readonly canRetry: boolean
  readonly stopping: boolean
  readonly onStop: () => void
  readonly onRetry: (turn: ConversationTurn) => void
  readonly onPickClarification: (candidate: string) => void
  readonly onOpenSpan: (span: ReleasedSpanRef, trigger: HTMLElement | null) => void
  readonly onOpenItem: (ref: ChatItemRef, trigger: HTMLElement | null) => void
  readonly onOpenExhibit: (card: ExhibitCard, view: "crop" | "page", trigger: HTMLElement | null) => void
}

const STATE_LABELS: Readonly<Record<TurnState, string>> = {
  queued: CHAT_STRINGS.turns.queued,
  running: CHAT_STRINGS.turns.running,
  completed: CHAT_STRINGS.turns.completed,
  partial: CHAT_STRINGS.turns.partial,
  abstained: CHAT_STRINGS.turns.abstained,
  failed: CHAT_STRINGS.turns.failed,
  canceled: CHAT_STRINGS.turns.canceled,
}

function stateBadgeTone(state: TurnState): string {
  if (state === "completed") return "bg-ok-soft text-ok"
  if (state === "partial" || state === "abstained") return "bg-warn-soft text-warn"
  if (state === "failed") return "bg-bad-soft text-bad"
  return "bg-surface-2 text-ink-2"
}

function CoverageNotices({ answer, question }: { readonly answer: ChatAnswer; readonly question: string }) {
  const missing = answer.coverage.missing
  const missingTypes = answer.exhibitCoverage?.missingTypes ?? []
  const isAbstained = answer.state === "abstained" && !answer.clarification && (answer.exhibits?.length ?? 0) === 0
  if (missing.length === 0 && answer.coverage.inaccessible === 0 && missingTypes.length === 0 && !answer.capReached && !isAbstained) {
    return null
  }
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-warn bg-warn-soft px-3.5 py-2.5 text-sm text-ink">
      {isAbstained ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="m-0">{CHAT_STRINGS.turns.noSupportNote}</p>
          <a
            href={`/?q=${encodeURIComponent(question)}`}
            className="inline-flex min-h-[30px] items-center rounded border border-control-border bg-surface px-2.5 text-xs font-medium text-ink hover:bg-surface-2"
          >
            {CHAT_STRINGS.readiness.localSearchAction}
          </a>
        </div>
      ) : null}
      {missing.length > 0 ? (
        <p className="m-0 text-xs text-ink-2">{CHAT_STRINGS.turns.missingCoveragePrefix} {missing.join(", ")}</p>
      ) : null}
      {answer.coverage.inaccessible > 0 ? (
        <p className="m-0 text-xs text-ink-2">{CHAT_STRINGS.turns.inaccessiblePrefix}</p>
      ) : null}
      {missingTypes.length > 0 ? (
        <p className="m-0 text-xs text-ink-2">{CHAT_STRINGS.turns.missingExhibitTypesPrefix} {missingTypes.join(", ")}</p>
      ) : null}
      {answer.capReached ? <p className="m-0 text-xs text-ink-2">{CHAT_STRINGS.turns.capReachedNote}</p> : null}
    </div>
  )
}

function TurnAnswerBlock(props: {
  readonly answer: ChatAnswer
  readonly question: string
  readonly citations: TurnCitationIndex
  readonly onPickClarification: (candidate: string) => void
  readonly onOpenSpan: (span: ReleasedSpanRef, trigger: HTMLElement | null) => void
  readonly onOpenItem: (ref: ChatItemRef, trigger: HTMLElement | null) => void
}) {
  const { answer, question, citations } = props
  const clarification: ClarificationNeed | undefined = answer.clarification
  return (
    <div className="flex flex-col gap-3">
      {answer.sentences.length > 0 ? (
        <div className="flex flex-col gap-2 text-sm leading-relaxed text-ink">
          {answer.sentences.map((sentence) => {
            const refs = citations.bySentence.get(sentence.id) ?? []
            if (sentence.inTrash || sentence.text === null) {
              return <p key={sentence.id} className="m-0 italic text-muted">{CHAT_STRINGS.turns.redactedSentence}</p>
            }
            return (
              <p key={sentence.id} className="m-0">
                <span>{sentence.text}</span>
                {refs.map((cit) => (
                  <CitationChipButton
                    key={`${sentence.id}-${cit.key}`}
                    citation={cit}
                    onOpenSpan={props.onOpenSpan}
                    onOpenItem={props.onOpenItem}
                  />
                ))}
              </p>
            )
          })}
        </div>
      ) : null}

      {clarification ? (
        <section className="rounded-lg border border-accent bg-accent-soft px-3.5 py-3">
          <p className="m-0 text-xs font-semibold text-accent-ink">{CHAT_STRINGS.turns.clarificationHeading}</p>
          <p className="m-0 mt-1 text-sm text-ink">{clarification.prompt}</p>
          {clarification.candidates.length > 0 ? (
            <div className="mt-2 flex flex-wrap gap-2">
              {clarification.candidates.map((cand) => (
                <button
                  key={cand}
                  type="button"
                  onClick={() => { props.onPickClarification(cand) }}
                  className="chat-pressable inline-flex min-h-[34px] items-center rounded border border-accent bg-surface px-3 text-xs font-medium text-accent-ink hover:bg-surface-2"
                >
                  {cand}
                </button>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      <CoverageNotices answer={answer} question={question} />
      <CitationLegend citations={citations.all} onOpenSpan={props.onOpenSpan} onOpenItem={props.onOpenItem} />
    </div>
  )
}

function TurnExhibitsSection(props: {
  readonly exhibits: readonly ExhibitCard[]
  readonly client?: ApiClient
  readonly onOpenExhibit: (card: ExhibitCard, view: "crop" | "page", trigger: HTMLElement | null) => void
}) {
  if (props.exhibits.length === 0) return null
  return (
    <section aria-label={CHAT_STRINGS.turns.exhibitsHeading} className="flex flex-col gap-2">
      <p className="m-0 text-xs font-semibold text-muted">{CHAT_STRINGS.turns.exhibitsHeading}</p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {props.exhibits.map((card) => (
          <ChatExhibitCard
            key={`${card.itemId}-${card.itemVersionId}`}
            card={card}
            client={props.client}
            onOpenLightbox={props.onOpenExhibit}
          />
        ))}
      </div>
    </section>
  )
}

function TurnFooter(props: {
  readonly turn: ConversationTurn
  readonly retryAllowed: boolean
  readonly onRetry: () => void
}) {
  return (
    <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-2 text-xs text-muted">
      <div className="flex flex-wrap items-center gap-2 tabular-nums">
        <span>{CHAT_STRINGS.turns.settledCostPrefix} {formatMicrosUsd(props.turn.cost.settledMicros)}</span>
        {props.turn.cost.reconciliationState === "quarantined" ? (
          <span className="text-warn">{CHAT_STRINGS.turns.quarantinedCostNote}</span>
        ) : null}
      </div>
      {props.retryAllowed ? (
        <button
          type="button"
          onClick={props.onRetry}
          className="chat-pressable inline-flex min-h-[34px] items-center rounded border border-control-border bg-surface px-3 text-xs font-medium text-ink hover:bg-surface-2"
        >
          {CHAT_STRINGS.composer.retry}
        </button>
      ) : null}
    </footer>
  )
}

export function ChatTurnView(props: ChatTurnViewProps) {
  const { turn, client, progressLabel, scopeValid, canRetry, stopping } = props
  const active = isActiveTurnState(turn.state)
  const answer = turn.answer
  const citations = answer ? collectTurnCitations(answer.sentences) : null
  const exhibits = turn.exhibits.length > 0 ? turn.exhibits : (answer?.exhibits ?? [])
  const retryAllowed = canRetry && scopeValid && (turn.state === "failed" || turn.state === "canceled")

  return (
    <article
      data-testid="chat-turn"
      data-turn-id={turn.id}
      data-turn-state={turn.state}
      className="flex flex-col gap-3 rounded-lg border border-hairline bg-surface p-4 shadow-sh-1"
    >
      <header className="flex flex-wrap items-start justify-between gap-2 border-b border-hairline pb-2.5">
        <p className="m-0 text-sm font-semibold text-ink">{turn.question}</p>
        <span className={`inline-flex shrink-0 items-center rounded-pill px-2.5 py-0.5 text-xs font-medium ${stateBadgeTone(turn.state)}`}>
          {STATE_LABELS[turn.state]}
        </span>
      </header>

      {active ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-surface-2 px-3.5 py-2.5">
          <p role="status" aria-live="polite" className="m-0 text-sm text-ink-2">
            {progressLabel ?? STATE_LABELS[turn.state]}
          </p>
          <button
            type="button"
            disabled={stopping}
            onClick={props.onStop}
            className="chat-pressable inline-flex min-h-[34px] items-center rounded border border-bad bg-surface px-3 text-sm font-medium text-bad hover:bg-bad-soft disabled:opacity-50"
          >
            {stopping ? CHAT_STRINGS.composer.stopping : CHAT_STRINGS.composer.stop}
          </button>
        </div>
      ) : null}

      {answer && citations ? (
        <TurnAnswerBlock
          answer={answer}
          question={turn.question}
          citations={citations}
          onPickClarification={props.onPickClarification}
          onOpenSpan={props.onOpenSpan}
          onOpenItem={props.onOpenItem}
        />
      ) : null}

      <TurnExhibitsSection exhibits={exhibits} client={client} onOpenExhibit={props.onOpenExhibit} />

      {turn.error ? (
        <p role="alert" className="m-0 rounded border border-bad bg-bad-soft px-3 py-2 text-sm text-bad">
          {turn.error.message}
        </p>
      ) : null}

      <TurnFooter turn={turn} retryAllowed={retryAllowed} onRetry={() => { props.onRetry(turn) }} />
    </article>
  )
}
