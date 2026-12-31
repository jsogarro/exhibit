import { expect, test } from "../../harness/fixtures"
import { scanStyleProps } from "../../harness/style-scan"

test.describe("D150 CSP style-src-attr and lint enforcement", () => {
  test('shell: a planted server-rendered element with style="--x: 1" causes 0 CSP violations, and a planted style="color: red" is reported by the lint', async ({
    uiServer,
    page,
    telemetry,
    authenticatedPage,
  }) => {
    expect(authenticatedPage).toBe(true)
    await page.goto(`${uiServer.url}/settings/appearance`, { waitUntil: "networkidle" })

    const applied = await page.evaluate(() => {
      const el = document.createElement("div")
      el.setAttribute("style", "--x: 1")
      document.body.appendChild(el)
      const val = window.getComputedStyle(el).getPropertyValue("--x").trim()
      el.remove()
      const domViolations =
        (window as unknown as { exhibitCspViolations?: string[] }).exhibitCspViolations ?? []
      return { val, domViolations }
    })

    expect(applied.val).toBe("1")
    expect(applied.domViolations).toEqual([])
    expect(telemetry.cspViolations).toEqual([])

    const badLint = scanStyleProps("ui/probe/BadStyle.tsx", 'export const P = () => <div style={{ color: "red" }} />\n')
    expect(badLint.length).toBeGreaterThan(0)
    expect(badLint[0].detail).toContain("color")

    const goodLint = scanStyleProps(
      "ui/probe/GoodStyle.tsx",
      'export const P = () => <div style={{ "--x": "1" } as React.CSSProperties} />\n',
    )
    expect(goodLint).toEqual([])
  })
})
