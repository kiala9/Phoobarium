import { expect, test } from "@playwright/test";

const visualStates = [
  { name: "lyrics", visibleTestId: "lyrics-drawer" },
  { name: "queue", visibleTestId: "queue-drawer" },
  { name: "no-cover", visibleTestId: "no-cover-state" },
  { name: "audio-settings", visibleTestId: "page-audio", navTestId: "nav-audio" },
  { name: "audio-dsp-settings", fixture: "audio-settings", visibleTestId: "page-audio", navTestId: "nav-audio", tabLabel: "DSP" },
  { name: "audio-network-settings", fixture: "audio-settings", visibleTestId: "page-audio", navTestId: "nav-audio", tabLabel: "网络" },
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
      await page.goto(`/?e2e=${"fixture" in state ? state.fixture : state.name}`);

      await expect(page.getByTestId("app-shell")).toBeVisible();
      if ("navTestId" in state) await page.getByTestId(state.navTestId).click();
      await expect(page.getByTestId(state.visibleTestId)).toBeVisible();
      if ("tabLabel" in state) {
        await page.locator(".audio-tabs").getByRole("button", { name: state.tabLabel, exact: true }).click();
      }
      // Full-page capture plus a focused sticky tab can leave the nested app
      // scroller a few pixels away from its canonical top between serial
      // states. Normalize after two layout frames so the baseline describes
      // layout, not focus-induced scroll restoration timing.
      await page.locator(".content-scroll").evaluate(async (scroller) => {
        scroller.scrollTop = 0;
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        scroller.scrollTop = 0;
      });
      await expect(page).toHaveScreenshot(`${state.name}.png`, {
        fullPage: true,
        timeout: 30_000,
      });
    });
  }
});
