import { wilsonInterval } from "../../eval/stats/estimators"

interface AbstentionCounts {
  readonly falseAnswers: number
  readonly abstainExpected: number
  readonly recalled: number
  readonly answerable: number
}

export function abstentionGate(counts: AbstentionCounts, recallFloor = 0.6) {
  const falseAnswerRate = wilsonInterval(counts.falseAnswers, counts.abstainExpected)
  const answerableRecall = wilsonInterval(counts.recalled, counts.answerable)
  const floor = Math.max(0.6, recallFloor)
  return { falseAnswerRate, answerableRecall, floor, pass: counts.abstainExpected >= 150
    && counts.answerable >= 150 && falseAnswerRate.high <= 0.05 && answerableRecall.low >= floor }
}
