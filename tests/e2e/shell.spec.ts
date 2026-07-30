import { expect, test } from "@playwright/test";

test.describe("desktop shell smoke", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("app-shell")).toBeVisible();
  });

  test("exposes every primary library destination", async ({ page }) => {
    const destinations = [
      "home",
      "albums",
      "artists",
      "songs",
      "playlists",
      "search",
    ] as const;

    for (const destination of destinations) {
      const navigation = page.getByTestId(`nav-${destination}`);
      await expect(navigation).toBeVisible();
      await navigation.click();
      await expect(navigation).toHaveAttribute("aria-current", "page");
    }
  });

  test("opens lyrics and queue as mutually exclusive panels", async ({ page }) => {
    await page.getByTestId("lyrics-toggle").click();
    await expect(page.getByTestId("lyrics-drawer")).toBeVisible();

    await page.getByTestId("queue-toggle").click();
    await expect(page.getByTestId("queue-drawer")).toBeVisible();
    await expect(page.getByTestId("lyrics-drawer")).toBeHidden();
  });
});
