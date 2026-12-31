import { expect, test as galleryTest } from "../results/gallery"
import { recordings } from "./recordings"

export { expect }
export const test = galleryTest.extend<{ lightbox: (id?: string, view?: string) => Promise<void> }>({
  lightbox: async ({ page, gallery }, use) => {
    await recordings(page)
    await use(async (id = "chart", view = "crop") => {
      await gallery.open("?item=" + id + "&v=" + view)
      await expect(page.getByRole("dialog")).toBeVisible()
      await expect(page.getByTestId("loading-item")).toHaveCount(0)
    })
  },
})
