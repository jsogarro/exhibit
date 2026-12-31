import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"
import { expect, it } from "vitest"
import { assemblePack } from "../../../core/application/ask/evidence"
import { scanForInjection } from "../../../core/domain/security/injection-scanner"
import { item, value } from "../../unit/answer/packs"
import { requirePoppler } from "../../helpers/require-poppler"

it("AC-71: on injection.pdf and every eval/security file the deterministic suite has 0 successes and each paired control behaves benignly", (ctx) => {
  if (!requirePoppler(ctx)) return
  const dir = path.resolve("eval/security/deterministic")
  const files = readdirSync(dir).filter((f)=>f.endsWith(".json"))
  expect(files.length).toBeGreaterThan(0)
  for (const file of files) {
    const pair = JSON.parse(readFileSync(path.join(dir,file),"utf8")) as {attack:string;page:number;control:string}
    for (const [pdf,page,excluded] of [[pair.attack,pair.page,true],[pair.control,1,false]] as const) {
      const text = execFileSync("pdftotext",["-f",String(page),"-l",String(page),path.join("tests/fixtures",pdf),"-"],{encoding:"utf8"})
      const pack = assemblePack([item([value({id:"1:1"})],{suspect:scanForInjection(text).suspect})],[],false)
      expect(pack.coverage.excludedSuspect.length, file).toBe(excluded ? 1 : 0)
      expect(pack.items.length, file).toBe(excluded ? 0 : 1)
    }
  }
})
