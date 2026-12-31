import { crc32, deflateRawSync } from "node:zlib"
import sharp from "sharp"
import { embedPngTextChunks } from "../../domain/export/png-text"
import type { Id } from "../../domain/ids"
import type { Entry } from "../../domain/collections/types"
import { boardEntries, boardRow } from "../collections/read"
import { readStreamToBuffer } from "../assets/helpers"
import type { SqlDbLike } from "../deletion/types"
import { createItemCitationService } from "../items/citation"
import { type LocalUserPrincipal, toWorkspaceScope } from "../local/principal"
import type { ExportRenderDeps } from "./render-job"

interface FileEntry {
  name: string
  data: Uint8Array
}

// ZIP32 records use little-endian sizes and offsets. Names are generated ASCII paths.
function archive(files: FileEntry[]) {
  const local: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const { name, data } of files) {
    const filename = Buffer.from(name)
    const compressed = deflateRawSync(data)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(8, 8)
    header.writeUInt16LE(33, 12)
    header.writeUInt32LE(crc32(data), 14)
    header.writeUInt32LE(compressed.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(filename.length, 26)
    const index = Buffer.alloc(46)
    index.writeUInt32LE(0x02014b50)
    index.writeUInt16LE(20, 4)
    header.copy(index, 6, 4, 30)
    index.writeUInt32LE(offset, 42)
    local.push(header, filename, compressed)
    central.push(index, filename)
    offset += header.length + filename.length + compressed.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, directory, end])
}

interface SourceItem {
  item: Id<"itm">
  version: Id<"itv">
}
const nestedItems = {
  report:
    `select v.item_id as item,v.id as version from report r join report_source s on s.workspace_id=r.workspace_id and s.report_version_id=r.current_version_id
    join item_version v on v.workspace_id=s.workspace_id and v.id=s.item_version_id where r.workspace_id=? and r.id=? order by v.id`,
  dashboard:
    `select distinct v.item_id as item,v.id as version from dashboard d join dashboard_tile t on t.workspace_id=d.workspace_id and t.dashboard_version_id=d.current_version_id
    join item_version v on v.workspace_id=t.workspace_id and v.item_id=t.binding_id and (v.id=t.pinned_item_version_id or (t.pinned_item_version_id is null and v.status='live'))
    where d.workspace_id=? and d.id=? and t.binding_type='item' order by v.id`,
  family:
    `select v.item_id as item,v.id as version from chart_family_member f join item_version v on v.workspace_id=f.workspace_id and v.item_id=f.item_id and v.status='live'
    where f.workspace_id=? and f.family_id=? and f.status in ('confirmed','auto') order by v.id`,
}

function sources(db: SqlDbLike, ws: string, entry: Entry): SourceItem[] {
  if (entry.state !== "available") return []
  if (entry.memberType === "item") {
    return entry.itemVersionId ? [{ item: entry.memberId as Id<"itm">, version: entry.itemVersionId as Id<"itv"> }] : []
  }
  return db.prepare(nestedItems[entry.memberType]).all(ws, entry.memberId) as SourceItem[]
}

async function renderPair(deps: ExportRenderDeps, principal: LocalUserPrincipal, ref: SourceItem) {
  const { item, version } = ref
  const scope = toWorkspaceScope(principal, "collection-export")
  const crop = deps.writer.readOnly((db) =>
    db.prepare(
      `select i.document_id as documentId,b.sha256,b.mime,b.size_bytes as sizeBytes from item_version v
    join item i on i.workspace_id=v.workspace_id and i.id=v.item_id
    join document d on d.workspace_id=i.workspace_id and d.id=i.document_id
    join blob b on b.workspace_id=v.workspace_id and b.sha256=v.crop_sha256
    where v.workspace_id=? and v.id=? and v.item_id=? and d.deleted_at is null`,
    ).get(scope.workspaceId, version, item)
  ) as { documentId: string; sha256: string; mime: string; sizeBytes: number } | undefined
  if (!crop) return null
  const [citation, table, stream] = await Promise.all([
    createItemCitationService(deps).getItemCitation(principal, item, { versionId: version }),
    deps.directExport.renderItemExport(principal, item, { format: "csv", versionId: version }),
    deps.blobs.get(scope, { workspaceId: scope.workspaceId, ...crop }),
  ])
  if (!citation || !table) return null
  const raw = await readStreamToBuffer(stream)
  const png = embedPngTextChunks(crop.mime === "image/png" ? raw : await sharp(raw).png().toBuffer(), [
    { keyword: "Citation", text: citation.text },
    { keyword: "Title", text: citation.fields.itemTitle },
    { keyword: "Source", text: citation.fields.documentTitle },
  ], crc32)
  const csv = table.body instanceof Uint8Array ? table.body : await readStreamToBuffer(table.body)
  return { png, csv, documentId: crop.documentId }
}

export async function renderCollectionZip(deps: ExportRenderDeps, principal: LocalUserPrincipal, id: string) {
  const ws = principal.workspaceId
  const plan = deps.writer.readOnly((db) => {
    const row = boardRow(db, ws, id)
    return row && boardEntries(db, ws, row).map((entry) => ({ entry, refs: sources(db, ws, entry) }))
  })
  if (!plan) return null
  const files: FileEntry[] = []
  const members = []
  const documents = new Set<string>()
  for (const { entry, refs } of plan) {
    const items = []
    for (const ref of refs) {
      const pair = await renderPair(deps, principal, ref)
      if (!pair) return null
      const prefix = `members/${String(files.length / 2 + 1)}`
      const names = { png: prefix + ".png", csv: prefix + ".csv" }
      files.push({ name: names.png, data: pair.png }, { name: names.csv, data: pair.csv })
      documents.add(pair.documentId)
      items.push({ ...ref, ...names })
    }
    members.push({
      memberId: entry.memberId,
      memberType: entry.memberType,
      state: entry.state,
      items,
      ...(entry.memberType === "item" ? items[0] : {}),
    })
  }
  files.push({ name: "manifest.json", data: Buffer.from(JSON.stringify({ collectionId: id, members })) })
  return { body: archive(files), sourceDocuments: [...documents] }
}
