import { SandboxError, type SandboxRunner } from "../../application/ports/sandbox"
import type { VectorPage, VectorPath } from "../../domain/extraction/charts/path-v"

type Matrix = readonly [number, number, number, number, number, number]
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0]

const attr = (attrs: string, name: string): string | null => new RegExp(`\\s${name}="([^"]*)"`).exec(attrs)?.[1] ?? null
const paint = (v: string | null): string | null => (v === null || v === "none" ? null : v)

function matrixOf(transform: string | null): Matrix {
  const m = transform === null ? null : /matrix\(([^)]*)\)/.exec(transform)
  if (!m) return IDENTITY
  const n = m[1].split(/[\s,]+/).filter(Boolean).map(Number)
  return n.length === 6 && n.every(Number.isFinite) ? [n[0], n[1], n[2], n[3], n[4], n[5]] : IDENTITY
}

interface Subpath { points: [number, number][]; closed: boolean }
interface Projection { readonly matrix: Matrix; readonly w: number; readonly h: number }

// ponytail: absolute M/L/H/V/C/Z only (what cairo emits); curves keep their end points.
class PathReader {
  private readonly tokens: readonly string[]
  private readonly proj: Projection
  private readonly out: Subpath[] = []
  private i = 0
  private x = 0
  private y = 0

  constructor(d: string, proj: Projection) {
    this.tokens = d.match(/[A-Za-z]|-?\d*\.?\d+(?:e-?\d+)?/g) ?? []
    this.proj = proj
  }

  read(): Subpath[] {
    let cmd = ""
    while (this.i < this.tokens.length) {
      if (/[A-Za-z]/.test(this.tokens[this.i])) cmd = this.tokens[this.i++]
      cmd = this.step(cmd)
    }
    return this.out.filter((s) => s.points.length > 0)
  }

  private num(): number {
    return Number(this.tokens[this.i++])
  }

  private lineTo(x: number, y: number): void {
    const { matrix: m, w, h } = this.proj
    ;[this.x, this.y] = [x, y]
    this.out.at(-1)?.points.push([(m[0] * x + m[2] * y + m[4]) / w, (m[1] * x + m[3] * y + m[5]) / h])
  }

  // Returns the command to continue with.
  private step(cmd: string): string {
    switch (cmd) {
      case "M":
        this.out.push({ points: [], closed: false })
        this.lineTo(this.num(), this.num())
        return "L"
      case "L":
        this.lineTo(this.num(), this.num())
        return cmd
      case "H":
        this.lineTo(this.num(), this.y)
        return cmd
      case "V":
        this.lineTo(this.x, this.num())
        return cmd
      case "C":
        this.i += 4
        this.lineTo(this.num(), this.num())
        return cmd
      case "Z":
      case "z": {
        const last = this.out.at(-1)
        if (last) last.closed = true
        return ""
      }
      default:
        this.i += 1
        return cmd
    }
  }
}

const subpaths = (d: string, proj: Projection): Subpath[] => new PathReader(d, proj).read()

export function parseSvgVectorPage(svg: string): VectorPage | null {
  const vb = /viewBox="([\d.\s-]+)"/.exec(svg)?.[1].trim().split(/\s+/).map(Number)
  if (vb?.length !== 4 || !(vb[2] > 0 && vb[3] > 0)) return null
  const [w, h] = [vb[2], vb[3]]
  const body = svg.replace(/<defs>[\s\S]*?<\/defs>/g, "")
  const paths: VectorPath[] = []
  for (const match of body.matchAll(/<path\b([^>]*?)\/?>/g)) {
    const attrs = match[1]
    const d = attr(attrs, "d")
    if (d === null) continue
    const stroke = paint(attr(attrs, "stroke"))
    const fill = paint(attr(attrs, "fill") ?? "rgb(0%, 0%, 0%)")
    for (const sp of subpaths(d, { matrix: matrixOf(attr(attrs, "transform")), w, h })) paths.push({ ...sp, stroke, fill })
  }
  return { widthPt: w, heightPt: h, paths }
}

export async function extractPageVectorsSandboxed(params: {
  readonly sandbox: SandboxRunner
  readonly pdfPath: string
  readonly page: number
}): Promise<VectorPage | null> {
  try {
    const res = await params.sandbox.exec("pdftocairo", ["-svg", "-f", String(params.page), "-l", String(params.page), params.pdfPath, "-"])
    return parseSvgVectorPage(res.stdout)
  } catch (err) {
    if (err instanceof SandboxError) return null
    throw err
  }
}
