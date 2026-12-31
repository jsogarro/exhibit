import type { Id } from "../../domain/ids"

export interface EmbedCacheKey {
  readonly workspaceId: Id<"ws">
  readonly model: string
  readonly dims: number
  readonly inputSha256: string
}

export interface EmbedCachePutInput extends EmbedCacheKey {
  readonly vector: Float32Array
}

export interface EmbedCacheOwnerInput extends EmbedCacheKey {
  readonly documentVersionId: Id<"dv">
}

export interface EmbedCache {
  get(key: EmbedCacheKey): Promise<Float32Array | null>
  put(input: EmbedCachePutInput): Promise<boolean>
  recordOwner(input: EmbedCacheOwnerInput): Promise<void>
  putWithOwner(input: EmbedCachePutInput & { readonly documentVersionId: Id<"dv"> }): Promise<void>
  listOwners(workspaceId: Id<"ws">, documentVersionId: Id<"dv">): Promise<readonly EmbedCacheKey[]>
  deleteByDocumentVersions?(
    workspaceId: Id<"ws">,
    documentVersionIds: readonly Id<"dv">[],
  ): Promise<{ readonly deletedOwners: number; readonly deletedEntries: number }>
  close?(): void
}
