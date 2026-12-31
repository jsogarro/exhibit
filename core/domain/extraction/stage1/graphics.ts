import { toBox } from "./parse"
import { CROP_PAD, type BoundingBox, type DetectedItem } from "./prompt"

type Matrix2D = readonly [number, number, number, number, number, number]
interface RawBounds { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number }
interface DefImageRect { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
interface PathState {
  readonly cx: number; readonly cy: number; readonly sx: number; readonly sy: number
  readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number
}

const IDENTITY_MATRIX: Matrix2D = [1, 0, 0, 1, 0, 0]
const PAIRS_BY_CMD = new Map<string, number>([["M", 1], ["L", 1], ["T", 1], ["S", 2], ["Q", 2], ["C", 3]])

function mulMatrix(m1: Matrix2D, m2: Matrix2D): Matrix2D {
  return [
    m1[0] * m2[0] + m1[2] * m2[1], m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3], m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4], m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ]
}

function parseTransform(attr: string | undefined): Matrix2D {
  if (!attr) return IDENTITY_MATRIX
  let mat = IDENTITY_MATRIX
  for (const match of attr.matchAll(/(matrix|translate|scale)\s*\(([^)]+)\)/g)) {
    const nums = match[2].trim().split(/[\s,]+/).map(Number)
    if (!nums.every(Number.isFinite)) continue
    if (match[1] === "matrix" && nums.length >= 6) {
      mat = mulMatrix(mat, [nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]])
    } else if (match[1] === "translate") {
      mat = mulMatrix(mat, [1, 0, 0, 1, nums[0] ?? 0, nums[1] ?? 0])
    } else if (match[1] === "scale") {
      const sx = nums[0] ?? 1
      mat = mulMatrix(mat, [sx, 0, 0, nums[1] ?? sx, 0, 0])
    }
  }
  return mat
}

function applyMatrix(m: Matrix2D, x: number, y: number): readonly [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
}

function rectBounds(rect: DefImageRect, mat: Matrix2D): RawBounds {
  const corners = [
    applyMatrix(mat, rect.x, rect.y),
    applyMatrix(mat, rect.x + rect.w, rect.y),
    applyMatrix(mat, rect.x, rect.y + rect.h),
    applyMatrix(mat, rect.x + rect.w, rect.y + rect.h),
  ]
  return {
    minX: Math.min(...corners.map((c) => c[0])),
    minY: Math.min(...corners.map((c) => c[1])),
    maxX: Math.max(...corners.map((c) => c[0])),
    maxY: Math.max(...corners.map((c) => c[1])),
  }
}

function includePoint(state: PathState, mat: Matrix2D, pt: readonly [number, number]): PathState {
  const [tx, ty] = applyMatrix(mat, pt[0], pt[1])
  if (!Number.isFinite(tx) || !Number.isFinite(ty)) return state
  return {
    ...state,
    minX: Math.min(state.minX, tx),
    minY: Math.min(state.minY, ty),
    maxX: Math.max(state.maxX, tx),
    maxY: Math.max(state.maxY, ty),
  }
}

function consumePairs(params: {
  readonly tokens: readonly string[]; readonly startIdx: number; readonly pairCount: number
  readonly rel: boolean; readonly state: PathState; readonly mat: Matrix2D
}): { readonly nextIdx: number; readonly state: PathState } {
  let idx = params.startIdx
  let state = params.state
  let lastX = state.cx
  let lastY = state.cy
  for (let p = 0; p < params.pairCount; p += 1) {
    lastX = Number(params.tokens[idx]) + (params.rel ? state.cx : 0)
    lastY = Number(params.tokens[idx + 1]) + (params.rel ? state.cy : 0)
    idx += 2
    state = includePoint(state, params.mat, [lastX, lastY])
  }
  return { nextIdx: idx, state: { ...state, cx: lastX, cy: lastY } }
}

function stepAxisOrArc(params: {
  readonly upper: string; readonly tokens: readonly string[]; readonly idx: number
  readonly rel: boolean; readonly state: PathState; readonly mat: Matrix2D
}): { readonly nextIdx: number; readonly state: PathState } | null {
  const { upper, tokens, idx, rel, state, mat } = params
  if (upper === "H") {
    const cx = Number(tokens[idx]) + (rel ? state.cx : 0)
    return { nextIdx: idx + 1, state: includePoint({ ...state, cx }, mat, [cx, state.cy]) }
  }
  if (upper === "V") {
    const cy = Number(tokens[idx]) + (rel ? state.cy : 0)
    return { nextIdx: idx + 1, state: includePoint({ ...state, cy }, mat, [state.cx, cy]) }
  }
  if (upper === "A") {
    return consumePairs({ tokens, startIdx: idx + 5, pairCount: 1, rel, state, mat })
  }
  return null
}

function stepPathCommand(params: {
  readonly cmd: string; readonly tokens: readonly string[]; readonly idx: number
  readonly state: PathState; readonly mat: Matrix2D
}): { readonly nextIdx: number; readonly nextCmd: string; readonly state: PathState } {
  const { cmd, tokens, idx, state, mat } = params
  const rel = cmd === cmd.toLowerCase()
  const upper = cmd.toUpperCase()
  if (upper === "Z") return { nextIdx: idx, nextCmd: cmd, state: { ...state, cx: state.sx, cy: state.sy } }
  const special = stepAxisOrArc({ upper, tokens, idx, rel, state, mat })
  if (special) return { nextIdx: special.nextIdx, nextCmd: cmd, state: special.state }
  const pairCount = PAIRS_BY_CMD.get(upper)
  if (pairCount === undefined) return { nextIdx: idx + 1, nextCmd: cmd, state }
  const res = consumePairs({ tokens, startIdx: idx, pairCount, rel, state, mat })
  if (upper === "M") {
    return { nextIdx: res.nextIdx, nextCmd: rel ? "l" : "L", state: { ...res.state, sx: res.state.cx, sy: res.state.cy } }
  }
  return { nextIdx: res.nextIdx, nextCmd: cmd, state: res.state }
}

function pathBounds(d: string, mat: Matrix2D, strokeWidth: number): RawBounds | null {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g)
  if (!tokens) return null
  let state: PathState = {
    cx: 0, cy: 0, sx: 0, sy: 0,
    minX: Number.POSITIVE_INFINITY, minY: Number.POSITIVE_INFINITY,
    maxX: Number.NEGATIVE_INFINITY, maxY: Number.NEGATIVE_INFINITY,
  }
  let idx = 0
  let cmd = ""
  while (idx < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[idx])) { cmd = tokens[idx]; idx += 1 }
    const step = stepPathCommand({ cmd, tokens, idx, state, mat })
    idx = step.nextIdx
    cmd = step.nextCmd
    state = step.state
  }
  if (!Number.isFinite(state.minX)) return null
  const padX = (strokeWidth * Math.hypot(mat[0], mat[1])) / 2
  const padY = (strokeWidth * Math.hypot(mat[2], mat[3])) / 2
  return { minX: state.minX - padX, minY: state.minY - padY, maxX: state.maxX + padX, maxY: state.maxY + padY }
}

function readAttr(attrs: string, name: string): string | undefined {
  return new RegExp(`\\b${name}="([^"]+)"`).exec(attrs)?.[1]
}

function readNumAttr(attrs: string, name: string): number {
  const raw = readAttr(attrs, name)
  if (raw === undefined) return 0
  const n = Number(raw)
  return Number.isFinite(n) ? n : 0
}

function collectDefImages(svg: string): Map<string, DefImageRect> {
  const defImages = new Map<string, DefImageRect>()
  const defsMatch = /<defs>([\s\S]*?)<\/defs>/.exec(svg)
  if (!defsMatch) return defImages
  for (const match of defsMatch[1].matchAll(/<image\b([^>]*)>/g)) {
    const id = readAttr(match[1], "id")
    const w = readNumAttr(match[1], "width")
    const h = readNumAttr(match[1], "height")
    if (id && w > 0 && h > 0) {
      defImages.set(id, { x: readNumAttr(match[1], "x"), y: readNumAttr(match[1], "y"), w, h })
    }
  }
  return defImages
}

function resolveUseBounds(attrs: string, mat: Matrix2D, defImages: ReadonlyMap<string, DefImageRect>): RawBounds | null {
  const href = /\b(?:xlink:)?href="#([^"]+)"/.exec(attrs)?.[1]
  if (!href || href.startsWith("glyph-")) return null
  const ux = readNumAttr(attrs, "x")
  const uy = readNumAttr(attrs, "y")
  const img = defImages.get(href)
  if (img) {
    return rectBounds({ x: ux + img.x, y: uy + img.y, w: img.w, h: img.h }, mat)
  }
  const [tx, ty] = applyMatrix(mat, ux, uy)
  return { minX: tx, minY: ty, maxX: tx, maxY: ty }
}

function resolveElementBounds(params: {
  readonly tag: string; readonly attrs: string; readonly mat: Matrix2D
  readonly defImages: ReadonlyMap<string, DefImageRect>
}): RawBounds | null {
  const { tag, attrs, mat, defImages } = params
  if (tag === "path") {
    const stroke = readAttr(attrs, "stroke")
    if (readAttr(attrs, "fill") === "none" && (!stroke || stroke === "none")) return null
    const d = readAttr(attrs, "d")
    return d ? pathBounds(d, mat, readNumAttr(attrs, "stroke-width")) : null
  }
  if (tag === "image") {
    const w = readNumAttr(attrs, "width")
    const h = readNumAttr(attrs, "height")
    return w > 0 && h > 0 ? rectBounds({ x: readNumAttr(attrs, "x"), y: readNumAttr(attrs, "y"), w, h }, mat) : null
  }
  return resolveUseBounds(attrs, mat, defImages)
}

function parseViewBox(svg: string): DefImageRect | null {
  const m = /viewBox="([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)"/.exec(svg)
  if (!m) return null
  const [x, y, w, h] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
  return [x, y, w, h].every(Number.isFinite) && w > 0 && h > 0 ? { x, y, w, h } : null
}

function updateGroupStack(params: {
  readonly stack: Matrix2D[]; readonly close: string; readonly attrs: string; readonly selfClose: string
}): void {
  if (params.close) {
    if (params.stack.length > 1) params.stack.pop()
  } else if (!params.selfClose) {
    params.stack.push(mulMatrix(params.stack[params.stack.length - 1], parseTransform(readAttr(params.attrs, "transform"))))
  }
}

export function extractSvgGraphicBoxes(svg: string): readonly BoundingBox[] | null {
  const vb = parseViewBox(svg)
  if (!vb) return null
  const defImages = collectDefImages(svg)
  const body = svg.replace(/<defs>[\s\S]*?<\/defs>/g, "").replace(/<clipPath\b[\s\S]*?<\/clipPath>/g, "")
  const boxes: BoundingBox[] = []
  const stack: Matrix2D[] = [IDENTITY_MATRIX]
  for (const [, close, tag, attrs, selfClose] of body.matchAll(/<(\/?)(g|path|image|use)\b([^>]*)(\/?)>/g)) {
    if (tag === "g") { updateGroupStack({ stack, close, attrs, selfClose }); continue }
    if (close) continue
    const mat = mulMatrix(stack[stack.length - 1], parseTransform(readAttr(attrs, "transform")))
    const raw = resolveElementBounds({ tag, attrs, mat, defImages })
    if (raw) {
      boxes.push({ x: (raw.minX - vb.x) / vb.w, y: (raw.minY - vb.y) / vb.h, w: (raw.maxX - raw.minX) / vb.w, h: (raw.maxY - raw.minY) / vb.h })
    }
  }
  return boxes
}

export function boxesIntersect(a: BoundingBox, b: BoundingBox, pad: number = CROP_PAD): boolean {
  return !(b.x + b.w < a.x - pad || b.x > a.x + a.w + pad || b.y + b.h < a.y - pad || b.y > a.y + a.h + pad)
}

export function filterChartsWithoutGraphics(
  items: readonly DetectedItem[],
  graphicBoxes: readonly BoundingBox[] | null,
): { readonly items: readonly DetectedItem[]; readonly dropped: number } {
  if (graphicBoxes === null) return { items, dropped: 0 }
  const kept: DetectedItem[] = []
  let dropped = 0
  for (const item of items) {
    if (item.kind !== "chart") {
      kept.push(item)
      continue
    }
    const box = toBox(item.box_2d)
    const hasGraphic = box === null ? graphicBoxes.length > 0 : graphicBoxes.some((g) => boxesIntersect(box, g, CROP_PAD))
    if (hasGraphic) kept.push(item)
    else dropped += 1
  }
  return { items: kept, dropped }
}
