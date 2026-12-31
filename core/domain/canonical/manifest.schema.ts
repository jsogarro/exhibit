import { z } from "zod"

import { PageStatusSchema, prefixedIdSchema, Sha256HexSchema } from "./page.schema"

export const CANONICAL_MANIFEST_SCHEMA_NAME = "cs.extraction.doc"
export const CANONICAL_MANIFEST_SCHEMA_VERSION = 1
export const CANONICAL_MANIFEST_SCHEMA_ID = `${CANONICAL_MANIFEST_SCHEMA_NAME}/${String(CANONICAL_MANIFEST_SCHEMA_VERSION)}`

export const ManifestPageEntrySchema = z
  .object({
    pageNo: z.number().int().positive(),
    status: PageStatusSchema,
    pageBlobSha256: Sha256HexSchema.nullable(),
    artifactId: prefixedIdSchema("art").nullable().optional(),
    renderSha256: Sha256HexSchema.nullable().optional(),
    imageSha256: Sha256HexSchema.nullable().optional(),
    textSha256: Sha256HexSchema.nullable().optional(),
    itemCount: z.number().int().nonnegative(),
  })
  .strict()

export type ManifestPageEntry = z.infer<typeof ManifestPageEntrySchema>

export const CanonicalManifestSchema = z
  .object({
    schema: z.string().regex(/^cs\.extraction\.doc\/\d+$/, "must be cs.extraction.doc/<n>"),
    schemaVersion: z.number().int().positive(),
    workspaceId: prefixedIdSchema("ws"),
    documentId: prefixedIdSchema("doc"),
    documentVersionId: prefixedIdSchema("dv"),
    versionNo: z.number().int().positive(),
    pdfSha256: Sha256HexSchema,
    pageCount: z.number().int().positive(),
    extractorFingerprint: z.string().min(1),
    routePolicyVersion: z.string().min(1),
    renderer: z
      .object({
        name: z.string().min(1),
        version: z.string().min(1),
        dpi: z.number().int().positive(),
      })
      .strict(),
    createdAt: z.string().min(1),
    pages: z.array(ManifestPageEntrySchema),
  })
  .strict()

export type CanonicalManifest = z.infer<typeof CanonicalManifestSchema>
