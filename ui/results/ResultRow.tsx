"use client"

import { ResultCard, type ResultCardProps } from "./ResultCard"

export function ResultRow(props: Omit<ResultCardProps, "variant">) {
  return <ResultCard {...props} variant="row" />
}
