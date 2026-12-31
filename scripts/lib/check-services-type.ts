import * as path from "node:path"

import ts from "typescript"

export interface ServiceBoundaryViolation {
  readonly file: string
  readonly rule: string
  readonly detail: string
}

const ADAPTERS_PREFIX = "core/adapters/"
const STORAGE_PORTS = new Set([
  "CatalogStore",
  "CatalogWriter",
  "BlobStore",
  "SearchIndex",
  "JobQueue",
  "LeaseStore",
  "Database",
])

function toPosix(p: string): string {
  return p.split(path.sep).join("/")
}

function inspectServiceProp(opts: {
  readonly checker: ts.TypeChecker
  readonly prop: ts.Symbol
  readonly node: ts.Node
  readonly relFile: string
  readonly normalizedRoot: string
}): ServiceBoundaryViolation[] {
  const { checker, prop, node, relFile, normalizedRoot } = opts
  const propType = checker.getTypeOfSymbolAtLocation(prop, node)
  const sym = propType.getSymbol() ?? propType.aliasSymbol
  const symName = sym?.getName() ?? ""
  if (STORAGE_PORTS.has(symName)) {
    return [{ file: relFile, rule: "services-no-storage-ports", detail: `Services.${prop.getName()} exposes ${symName}` }]
  }
  const out: ServiceBoundaryViolation[] = []
  for (const decl of sym?.getDeclarations() ?? []) {
    const declFile = toPosix(path.resolve(decl.getSourceFile().fileName))
    const declRel = declFile.startsWith(`${normalizedRoot}/`) ? declFile.slice(normalizedRoot.length + 1) : declFile
    if (declRel.startsWith(ADAPTERS_PREFIX) || declRel.startsWith("core/application/ports/")) {
      out.push({ file: relFile, rule: "services-no-adapter-or-port-types", detail: `Services.${prop.getName()} typed from "${declRel}"` })
    }
  }
  return out
}

function createServicesCompilerHost(rootDir: string, options: ts.CompilerOptions): ts.CompilerHost {
  const host = ts.createCompilerHost(options)
  const moduleCache = ts.createModuleResolutionCache(rootDir, (f) => f, options)
  host.resolveModuleNameLiterals = (
    ...args: Parameters<NonNullable<ts.CompilerHost["resolveModuleNameLiterals"]>>
  ) => {
    const [literals, containingFile, , opts] = args
    return literals.map((lit) => {
      if (!lit.text.startsWith(".") && lit.text !== "better-sqlite3") {
        return { resolvedModule: undefined }
      }
      return {
        resolvedModule: ts.resolveModuleName(lit.text, containingFile, opts, host, moduleCache).resolvedModule,
      }
    })
  }
  host.resolveTypeReferenceDirectiveReferences = (refs) =>
    refs.map(() => ({ resolvedTypeReferenceDirective: undefined }))
  return host
}

export function checkServicesType(rootDir: string, withServices: readonly string[]): ServiceBoundaryViolation[] {
  if (withServices.length === 0) {
    return []
  }
  const fullPaths = withServices.map((rel) => path.join(rootDir, rel))
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    noLib: true,
    skipLibCheck: true,
    types: [],
  }
  const host = createServicesCompilerHost(rootDir, compilerOptions)
  const program = ts.createProgram(fullPaths, compilerOptions, host)
  const checker = program.getTypeChecker()
  const normalizedRoot = toPosix(path.resolve(rootDir))
  const violations: ServiceBoundaryViolation[] = []

  for (const fullPath of fullPaths) {
    const sf = program.getSourceFile(fullPath)
    if (!sf) {
      continue
    }
    const relFile = toPosix(path.relative(rootDir, fullPath))
    ts.forEachChild(sf, (node) => {
      if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && node.name.text === "Services") {
        for (const prop of checker.getTypeAtLocation(node).getProperties()) {
          violations.push(...inspectServiceProp({ checker, prop, node, relFile, normalizedRoot }))
        }
      }
    })
  }
  return violations
}
