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
      "library",
      "audio",
    ] as const;

    for (const destination of destinations) {
      const navigation = page.getByTestId(`nav-${destination}`);
      await expect(navigation).toBeVisible();
      await navigation.click();
      await expect(navigation).toHaveAttribute("aria-current", "page");
      await expect(page.getByTestId(`page-${destination}`)).toBeVisible();
    }

    for (const destination of ["albums", "artists", "songs", "playlists"] as const) {
      await expect(page.getByTestId(`nav-${destination}-count`)).toHaveText(/^\d[\d,]*$/);
    }
  });

  test("opens lyrics and queue as mutually exclusive panels", async ({ page }) => {
    await page.getByTestId("lyrics-toggle").click();
    await expect(page.getByTestId("lyrics-drawer")).toBeVisible();

    await page.getByTestId("queue-toggle").click();
    await expect(page.getByTestId("queue-drawer")).toBeVisible();
    await expect(page.getByTestId("lyrics-drawer")).toBeHidden();
    const currentQueueRow = page.locator(".queue-row--list[aria-current='true']");
    await expect(currentQueueRow).toHaveCount(1);
    await expect(currentQueueRow).toHaveAttribute("data-queue-position", "0");
    await expect(currentQueueRow.locator(".queue-row__number svg")).toBeVisible();
  });

  test("measures queue rows, locates the current item, and supports drag reordering", async ({ page }) => {
    await page.getByTestId("queue-toggle").click();
    const drawer = page.getByTestId("queue-drawer");
    await expect(drawer).toBeVisible();

    await expect(drawer.locator(".queue-row--list").first()).toBeVisible();
    const rowBoxes = await drawer.locator(".queue-row--list").evaluateAll((rows) =>
      rows.slice(0, 4).map((row) => row.getBoundingClientRect().toJSON()),
    );
    for (let index = 1; index < rowBoxes.length; index += 1) {
      expect(rowBoxes[index].top).toBeGreaterThanOrEqual(rowBoxes[index - 1].bottom - 1);
    }

    const source = drawer.locator(".queue-row--list[data-queue-position='1']");
    const target = drawer.locator(".queue-row--list[data-queue-position='3']");
    const sourceTitle = await source.locator("strong").innerText();
    const targetBox = await target.boundingBox();
    expect(targetBox).not.toBeNull();
    await source.locator(".queue-row__drag").dragTo(target, {
      targetPosition: { x: 10, y: Math.max(1, (targetBox?.height ?? 2) - 2) },
    });
    await expect(drawer.locator(".queue-row--list[data-queue-position='3'] strong")).toHaveText(sourceTitle);

    await drawer.locator(".queue-virtual-list").evaluate((element) => { element.scrollTop = element.scrollHeight; });
    const queueLocator = drawer.getByRole("button", { name: "定位当前" });
    await expect(queueLocator).toHaveClass(/locate-current-button/);
    await expect(queueLocator).toHaveText("");
    const [queueLocatorBox, queueListBox] = await Promise.all([
      queueLocator.boundingBox(),
      drawer.locator(".queue-virtual-list-shell").boundingBox(),
    ]);
    expect(queueLocatorBox).not.toBeNull();
    expect(queueListBox).not.toBeNull();
    expect(queueLocatorBox!.x).toBeGreaterThan(queueListBox!.x + queueListBox!.width - 64);
    expect(queueLocatorBox!.y).toBeGreaterThan(queueListBox!.y + queueListBox!.height - 64);
    await queueLocator.click();
    await expect(drawer.locator(".queue-row--list[aria-current='true']")).toBeInViewport();
  });

  test("plays selected playlist and queue rows and exposes heartbeat mode in the dock", async ({ page }) => {
    await page.getByTestId("nav-playlists").click();
    await page.locator(".playlist-card .media-card__open").first().click();
    await expect(page.getByTestId("page-playlist-detail")).toBeVisible();
    const playlistTrack = page.locator(".song-row__title").first();
    const playlistTitle = await playlistTrack.locator("strong").innerText();
    await playlistTrack.click();
    await expect(page.locator(".now-playing__meta strong")).toHaveText(playlistTitle);

    await page.getByTestId("queue-toggle").click();
    const queueTrack = page.locator(".queue-row__main").first();
    await expect(queueTrack).toBeVisible();
    const queueTitle = await queueTrack.locator("strong").innerText();
    await queueTrack.click();
    await expect(page.locator(".now-playing__meta strong")).toHaveText(queueTitle);
    await expect(page.locator(".queue-autoplay")).toHaveCount(0);

    const heartbeat = page.locator(".heartbeat-button");
    await heartbeat.click();
    await expect(heartbeat).toHaveAttribute("aria-busy", "true");
    await expect(heartbeat).toHaveAttribute("aria-pressed", "true");
    await expect(heartbeat).toHaveAttribute("aria-busy", "false");
    await expect(heartbeat).toBeEnabled();
  });

  test("opens album and artist home pages before playback", async ({ page }) => {
    await page.getByTestId("nav-albums").click();
    await page.getByRole("button", { name: /^打开专辑 / }).first().click();
    await expect(page.getByTestId("page-album-detail")).toBeVisible();
    await expect(page.getByRole("button", { name: "播放专辑" })).toBeVisible();
    await page.getByRole("button", { name: "返回专辑" }).click();
    await expect(page.getByTestId("page-albums")).toBeVisible();

    await page.getByTestId("nav-artists").click();
    await page.getByRole("button", { name: /^打开艺人 / }).first().click();
    await expect(page.getByTestId("page-artist-detail")).toBeVisible();
    await expect(page.getByRole("button", { name: "播放艺人" })).toBeVisible();
    await page.getByRole("button", { name: "返回艺人" }).click();
    await expect(page.getByTestId("page-artists")).toBeVisible();
  });

  test("locates the current track in the visible sort and dismisses the notice", async ({ page }) => {
    await page.getByTestId("nav-songs").click();
    const target = page.locator(".song-row__title").nth(4);
    const title = await target.locator("strong").innerText();
    await target.click();
    await expect(page.locator(".now-playing__meta strong")).toHaveText(title);

    const songLocator = page.getByRole("button", { name: "定位当前" });
    await expect(songLocator).toHaveClass(/locate-current-button/);
    await expect(songLocator).toHaveText("");
    const [songLocatorBox, songListBox] = await Promise.all([
      songLocator.boundingBox(),
      page.locator(".song-list-shell").boundingBox(),
    ]);
    expect(songLocatorBox).not.toBeNull();
    expect(songListBox).not.toBeNull();
    expect(songLocatorBox!.x).toBeGreaterThan(songListBox!.x + songListBox!.width - 64);
    expect(songLocatorBox!.y).toBeGreaterThan(songListBox!.y + songListBox!.height - 64);
    await songLocator.click();
    const notice = page.locator(".page-notice");
    await expect(notice).toContainText("已定位到第");
    await expect(page.locator('.song-row[aria-current="true"]')).toBeInViewport();
    await expect(notice).toBeHidden({ timeout: 4_000 });
  });

  test("keeps the home columns bounded and tracks the selected continue item", async ({ page }) => {
    const homeFrame = page.locator(".home-now-playing-frame");
    const albumGrid = page.locator(".editorial-album-grid");
    const rows = page.locator(".continue-row");

    await expect(homeFrame).toBeVisible();
    await expect(albumGrid).toBeVisible();
    await expect(rows.first()).toHaveAttribute("data-selected", "true");

    const geometry = await page.evaluate(() => {
      const frame = document.querySelector<HTMLElement>(".home-now-playing-frame")!.getBoundingClientRect();
      const cover = document.querySelector<HTMLElement>(".home-now-playing__art .cover-art")!.getBoundingClientRect();
      const title = document.querySelector<HTMLElement>(".home-now-playing__info h2")!.getBoundingClientRect();
      const titleStyle = getComputedStyle(document.querySelector<HTMLElement>(".home-now-playing__info h2")!);
      const details = document.querySelector<HTMLElement>(".home-now-playing__details")!.getBoundingClientRect();
      const spectrum = document.querySelector<HTMLCanvasElement>(".home-now-playing__spectrum")!.getBoundingClientRect();
      const duration = document.querySelector<HTMLElement>(".home-now-playing__duration")!.getBoundingClientRect();
      const meterElement = document.querySelector<HTMLElement>(".home-now-playing__meter")!;
      const progressElement = document.querySelector<HTMLInputElement>(".home-now-playing__meter .range")!;
      const progressRange = progressElement.getBoundingClientRect();
      const grid = document.querySelector<HTMLElement>(".editorial-album-grid")!.getBoundingClientRect();
      const cards = [...document.querySelectorAll<HTMLElement>(".editorial-album-grid .media-card")]
        .map((card) => card.getBoundingClientRect());
      return {
        frameWidth: frame.width,
        frameHeight: frame.height,
        coverWidth: cover.width,
        titleWidth: title.width,
        titleTruncates: titleStyle.overflow === "hidden" && titleStyle.textOverflow === "ellipsis" && titleStyle.whiteSpace === "nowrap",
        spectrumWidth: spectrum.width,
        spectrumGap: spectrum.left - details.right,
        durationCenterRatio: ((duration.left + duration.width / 2) - progressRange.left) / progressRange.width,
        progressEndsAtFrameEdge: Math.abs(progressRange.right - frame.right) <= 1,
        progressInputHeight: getComputedStyle(progressElement).height,
        progressTopSpacing: getComputedStyle(meterElement).paddingTop,
        gridWidth: grid.width,
        cardsStayInside: cards.every((card) => card.left >= grid.left - 1 && card.right <= grid.right + 1),
      };
    });

    expect(geometry.frameWidth).toBeLessThanOrEqual(1041);
    expect(geometry.frameHeight).toBeLessThanOrEqual(198);
    expect(geometry.coverWidth).toBeLessThanOrEqual(167);
    expect(geometry.titleWidth).toBeLessThanOrEqual(681);
    expect(geometry.titleTruncates).toBe(true);
    expect(geometry.spectrumWidth).toBeGreaterThan(300);
    expect(geometry.spectrumGap).toBeGreaterThanOrEqual(29);
    // User-locked contract: the duration text stays at the exact midpoint while
    // the full-width Hero rail keeps its original 3px, hover-only-thumb styling.
    expect(geometry.durationCenterRatio).toBeGreaterThan(0.495);
    expect(geometry.durationCenterRatio).toBeLessThan(0.505);
    expect(geometry.progressEndsAtFrameEdge).toBe(true);
    expect(geometry.progressInputHeight).toBe("3px");
    expect(geometry.progressTopSpacing).toBe("17px");
    expect(geometry.gridWidth).toBeLessThanOrEqual(1041);
    expect(geometry.cardsStayInside).toBe(true);

    await rows.nth(1).click();
    await expect(rows.first()).toHaveAttribute("data-selected", "false");
    await expect(rows.nth(1)).toHaveAttribute("data-selected", "true");

    const clearButton = page.locator(".section-heading__action--button");
    await expect(clearButton).toBeVisible();
    await clearButton.click();
    await expect(page.locator(".continue-listening__empty")).toBeVisible();
  });

  test("routes settings shortcuts and the legacy backend event to maintained pages", async ({ page }) => {
    await expect(page.getByTestId("backend-manager-open")).toHaveCount(0);
    await page.keyboard.press("Control+,");
    await expect(page.getByTestId("page-audio")).toBeVisible();
    await expect(page.getByRole("button", { name: "概览" })).toHaveClass(/is-active/);

    await page.evaluate(() => window.dispatchEvent(new Event("foobaka:open-backend-manager")));
    await expect(page.getByTestId("page-library")).toBeVisible();
    await expect(page.getByTestId("library-backend-tab")).toHaveClass(/is-active/);
  });

  test("keeps audio actions in a floating glass rail outside the settings canvas", async ({ page }) => {
    await page.getByTestId("nav-audio").click();
    const rail = page.locator(".audio-action-rail");
    const toolbar = rail.locator(".audio-footer");

    await expect(rail).toBeVisible();
    await expect(toolbar).toBeVisible();
    await expect(page.locator(".audio-page__workspace .audio-footer")).toHaveCount(0);

    const layout = await page.evaluate(() => {
      const railElement = document.querySelector<HTMLElement>(".audio-action-rail")!;
      const toolbarElement = document.querySelector<HTMLElement>(".audio-footer")!;
      const dockElement = document.querySelector<HTMLElement>(".now-playing")!;
      const toolbarBox = toolbarElement.getBoundingClientRect();
      const dockBox = dockElement.getBoundingClientRect();
      const style = getComputedStyle(toolbarElement);
      return {
        railPosition: getComputedStyle(railElement).position,
        toolbarBottom: toolbarBox.bottom,
        dockTop: dockBox.top,
        backdropFilter: style.backdropFilter || style.getPropertyValue("-webkit-backdrop-filter"),
      };
    });

    expect(layout.railPosition).toBe("fixed");
    expect(layout.toolbarBottom).toBeLessThan(layout.dockTop);
    expect(layout.backdropFilter).toContain("blur");
  });

  test("supports portal menus, context actions, and search suggestions", async ({ page }) => {
    await page.getByTestId("nav-songs").click();
    const firstTrack = page.locator(".song-row").first();
    await expect(firstTrack).toBeVisible();
    await firstTrack.click({ button: "right" });
    const menu = page.getByTestId("menu-surface");
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "播放", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();

    await page.getByTestId("nav-search").click();
    await page.getByRole("button", { name: "City Pop" }).click();
    await expect(page.getByTestId("search-input")).toHaveValue("City Pop");
  });

  test("exposes and executes playlist actions from the sidebar context menu", async ({ page }) => {
    const playlist = page.locator(".sidebar-playlist").first();
    const playlistName = (await playlist.innerText()).trim();
    await playlist.click({ button: "right" });

    const menu = page.getByTestId("menu-surface");
    await expect(menu.getByRole("menuitem", { name: "打开歌单" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "播放歌单" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "加入队列" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "重命名" })).toBeVisible();
    await menu.getByRole("menuitem", { name: "删除歌单" }).click();

    const dialog = page.getByRole("dialog", { name: "删除歌单" });
    await expect(dialog).toContainText(playlistName);
    await dialog.getByRole("button", { name: "删除", exact: true }).click();
    await expect(page.locator(".sidebar-playlist", { hasText: playlistName })).toHaveCount(0);
  });
});
