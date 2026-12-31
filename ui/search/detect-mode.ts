export type QueryMode = "search" | "ask"

export const detectMode: (rawText: string) => QueryMode = () => "search"

export const resolveQueryMode: (rawText: string, override?: QueryMode | null) => QueryMode = () => "search"
