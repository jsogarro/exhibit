import { describe, expectTypeOf, it } from "vitest"

import { answerText, type ReleasedAnswer } from "../../../core/domain/answer/release"
import type { Id } from "../../../core/domain/ids"

// Type-level only: never called.
// @ts-expect-error a raw string is not a released answer
const fromString = () => answerText("Revenue doubled.")

// Consumers of an answer's text. W18 (report renderer) and W19 (speech service) append their rows here.
describe("ReleasedAnswer consumers", () => {
  it("AC-69: text accepts only ReleasedAnswer ids (no overload takes a string)", () => {
    expectTypeOf(answerText).parameters.toEqualTypeOf<[ReleasedAnswer]>()
    expectTypeOf(answerText).parameter(0).not.toEqualTypeOf<string>()
    expectTypeOf<string>().not.toExtend<Parameters<typeof answerText>[0]>()
    expectTypeOf<ReleasedAnswer["askId"]>().toEqualTypeOf<Id<"ask">>()
    expectTypeOf(fromString).toBeFunction()
  })
})

import type { SpeechSubject } from "../../../core/application/speech/subject"
import type { createSpeechService } from "../../../core/application/speech/service"

it("AC-69: speech accepts only released answer, sentence, item-summary or report references", () => {
  expectTypeOf<SpeechSubject["type"]>().toEqualTypeOf<"answer" | "sentences" | "itemSummary" | "report">()
  expectTypeOf<string>().not.toExtend<SpeechSubject>()
  expectTypeOf<Extract<SpeechSubject,{type:"answer"}>["id"]>().toEqualTypeOf<Id<"ask">>()
  expectTypeOf<Parameters<ReturnType<typeof createSpeechService>["speak"]>[1]>().toEqualTypeOf<SpeechSubject>()
})
