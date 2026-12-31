export type VectorLayout = "partition-key" | "table-per-workspace"

export interface VectorRecord {
  readonly id: string
  readonly workspaceId: string
  readonly vector: Float32Array
  readonly kind?: "chart" | "table"
  readonly text?: string
}

export interface VectorFilter {
  readonly workspaceId?: string
  readonly kind?: "chart" | "table"
}

export interface VectorHit {
  readonly id: string
  readonly distance: number
  readonly score: number
}

export interface VectorCandidate {
  readonly name: string
  readonly layout: VectorLayout
  readonly dims: number
  upsert(records: readonly VectorRecord[]): Promise<void>
  query(vector: Float32Array, k: number, filter?: VectorFilter): Promise<readonly VectorHit[]>
  deleteIds(ids: readonly string[]): Promise<number>
  rebuild(records: readonly VectorRecord[]): Promise<void>
  close(): Promise<void>
}
