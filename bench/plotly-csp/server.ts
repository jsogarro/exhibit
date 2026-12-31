import { readFileSync } from "node:fs"
import http from "node:http"
import { createRequire } from "node:module"
import type { AddressInfo } from "node:net"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

export interface PlotlyCspServerHandle {
  readonly port: number
  readonly url: string
  close(): Promise<void>
}

const CSP_HEADER = "default-src 'self'"

function loadAssets(): ReadonlyMap<string, { readonly contentType: string; readonly body: Buffer }> {
  const dir = import.meta.dirname
  const require = createRequire(import.meta.url)
  const plotlyPath = require.resolve("plotly.js-strict-dist-min/plotly-strict.min.js")

  return new Map([
    [
      "/",
      {
        contentType: "text/html; charset=utf-8",
        body: readFileSync(path.join(dir, "index.html")),
      },
    ],
    [
      "/matrix.css",
      {
        contentType: "text/css; charset=utf-8",
        body: readFileSync(path.join(dir, "matrix.css")),
      },
    ],
    [
      "/matrix.js",
      {
        contentType: "application/javascript; charset=utf-8",
        body: readFileSync(path.join(dir, "matrix.js")),
      },
    ],
    [
      "/plotly-strict.min.js",
      {
        contentType: "application/javascript; charset=utf-8",
        body: readFileSync(plotlyPath),
      },
    ],
  ])
}

export async function startPlotlyCspServer(port = 0): Promise<PlotlyCspServerHandle> {
  const assets = loadAssets()
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname
    const asset = assets.get(pathname)
    if (!asset) {
      res.writeHead(404, {
        "content-type": "text/plain; charset=utf-8",
        "content-security-policy": CSP_HEADER,
        "x-content-type-options": "nosniff",
      })
      res.end("Not Found")
      return
    }
    res.writeHead(200, {
      "content-type": asset.contentType,
      "content-security-policy": CSP_HEADER,
      "x-content-type-options": "nosniff",
    })
    res.end(asset.body)
  })

  await new Promise<void>((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      resolve()
    })
  })

  const bound = server.address() as AddressInfo
  return {
    port: bound.port,
    url: `http://127.0.0.1:${String(bound.port)}/`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err instanceof Error ? err : new Error(String(err)))
          } else {
            resolve()
          }
        })
      }),
  }
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  const portArg = Number(process.argv[2] ?? "0")
  void startPlotlyCspServer(Number.isFinite(portArg) ? portArg : 0).then((handle) => {
    console.log(`P5 Plotly CSP server listening at ${handle.url}`)
  })
}
