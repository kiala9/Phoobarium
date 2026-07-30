import { expect, test } from "@playwright/test";

const visualStates = [
  { name: "lyrics", visibleTestId: "lyrics-drawer" },
  { name: "queue", visibleTestId: "queue-drawer" },
  { name: "no-cover", visibleTestId: "no-cover-state" },
] as const;

test.describe("deterministic desktop states @visual", () => {
  test.describe.configure({ mode: "serial" });

  for (const state of visualStates) {
    test(`${state.name} state`, async ({ page }) => {
      // Remote font availability must not decide whether a local visual build
      // passes. Screenshots use the deterministic Windows fallback stack.
      await page.route(/https:\/\/fonts\.(?:googleapis|gstatic)\.com\/.*/, (route) =>
        route.abort(),
      );
      await page.goto(`/?e2e=${state.name}`);

      await expect(page.getByTestId("app-shell")).toBeVisible();
      await expect(page.getByTestId(state.visibleTestId)).toBeVisible();
      await expect(page).toHaveScreenshot(`${state.name}.png`, {
        fullPage: true,
        timeout: 30_000,
      });
    });
  }
});
