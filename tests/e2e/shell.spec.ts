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

  test("paints the queue on open and follows the current track", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-1440x900", "The compact desktop viewport is needed to observe the automatic scroll.");
    const queueToggle = page.getByTestId("queue-toggle");
    await queueToggle.click();
    const drawer = page.getByTestId("queue-drawer");
    await expect(drawer.locator(".queue-row--list").first()).toBeVisible();

    const selected = drawer.locator(".queue-row--list[data-queue-position='7']");
    await expect(selected).toBeVisible();
    await selected.locator(".queue-row__main").click();
    await expect(drawer.locator(".queue-row--list[aria-current='true']")).toHaveAttribute("data-queue-position", "7");
    const currentRow = drawer.locator(".queue-row--list[aria-current='true']");
    await expect(currentRow).toHaveAttribute("data-queue-position", "7");
    await expect(currentRow).toBeInViewport();
    await expect.poll(() => drawer.locator(".queue-virtual-list").evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  });

  test("adjusts volume with the mouse wheel while the volume control is hovered", async ({ page }) => {
    const control = page.locator(".volume-control");
    const slider = page.getByRole("slider", { name: "音量" });
    const before = Number(await slider.inputValue());

    await control.hover();
    await page.mouse.wheel(0, -100);

    await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(before);
  });

  test("dismisses drawers from outside pointer and Escape without swallowing the target action", async ({ page }) => {
    const queueToggle = page.getByTestId("queue-toggle");
    await queueToggle.click();
    await expect(queueToggle).toHaveAttribute("aria-expanded", "true");
    await expect(queueToggle).toHaveAttribute("aria-controls", "queue-drawer");

    const albumButton = page.locator(".editorial-album-grid .media-card__open").first();
    const albumTitle = await albumButton.innerText();
    await albumButton.click();
    await expect(page.getByTestId("queue-drawer")).toBeHidden();
    await expect(page.getByTestId("page-album-detail")).toBeVisible();
    await expect(page.locator(".collection-detail__header h1")).toHaveText(albumTitle);

    await page.getByTestId("lyrics-toggle").click();
    await expect(page.getByTestId("lyrics-drawer")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("lyrics-drawer")).toBeHidden();
    await expect(page.getByTestId("lyrics-toggle")).toBeFocused();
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

  test("saves the current queue from the drawer", async ({ page }) => {
    await page.getByTestId("queue-toggle").click();
    const drawer = page.getByTestId("queue-drawer");
    const save = drawer.getByRole("button", { name: "保存播放队列为歌单" });
    await expect(save).toBeEnabled();
    await save.click();

    const dialog = page.getByRole("dialog", { name: "保存播放队列为歌单" });
    await dialog.getByRole("textbox").fill("E2E 保存队列");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(drawer.getByRole("status")).toContainText("已保存为");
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

  test("opens a playlist from its cover without starting playback", async ({ page }) => {
    const before = await page.locator(".now-playing__meta strong").innerText();
    await page.getByTestId("nav-playlists").click();
    const card = page.locator(".playlist-card").first();
    const playlistName = await card.locator(".media-card__open").innerText();

    await card.getByRole("button", { name: `打开歌单 ${playlistName}` }).click();

    await expect(page.getByTestId("page-playlist-detail")).toBeVisible();
    await expect(page.getByRole("heading", { name: playlistName })).toBeVisible();
    await expect(page.locator(".now-playing__meta strong")).toHaveText(before);
  });

  test("reorders a private playlist by drag and keeps the order after reopening", async ({ page }) => {
    await page.getByTestId("nav-playlists").click();
    const card = page.locator(".playlist-card:not(.is-system-playlist)").first();
    const playlistId = await card.getAttribute("data-context-id");
    expect(playlistId).toBeTruthy();
    await card.locator(".media-card__open").click();

    const rows = page.locator(".playlist-song-row");
    await expect(rows.nth(2)).toBeVisible();
    const firstTitle = await rows.nth(0).locator(".song-row__title strong").innerText();
    const secondTitle = await rows.nth(1).locator(".song-row__title strong").innerText();
    const thirdTitle = await rows.nth(2).locator(".song-row__title strong").innerText();
    const thirdRowBox = await rows.nth(2).boundingBox();
    expect(thirdRowBox).not.toBeNull();
    await rows.nth(0).locator(".playlist-song-row__drag").dragTo(rows.nth(2), {
      targetPosition: { x: 48, y: Math.max(1, thirdRowBox!.height - 3) },
    });

    await expect(rows.nth(0).locator(".song-row__title strong")).toHaveText(secondTitle);
    await expect(rows.nth(1).locator(".song-row__title strong")).toHaveText(thirdTitle);
    await expect(rows.nth(2).locator(".song-row__title strong")).toHaveText(firstTitle);
    await expect(rows.nth(2)).toHaveClass(/is-reorder-confirmed/);
    await expect(rows.nth(2)).not.toHaveClass(/is-reorder-confirmed/);

    await page.getByRole("button", { name: "返回歌单" }).click();
    await page.locator(`[data-context-id="${playlistId}"] .media-card__open`).click();
    const reopenedRows = page.locator(".playlist-song-row");
    await expect(reopenedRows.nth(2).locator(".song-row__title strong")).toHaveText(firstTitle);

    await reopenedRows.nth(2).locator(".playlist-song-row__drag").press("ArrowUp");
    await expect(reopenedRows.nth(1).locator(".song-row__title strong")).toHaveText(firstTitle);
    await expect(reopenedRows.nth(1)).toHaveClass(/is-reorder-confirmed/);
    await expect(reopenedRows.nth(1).locator(".playlist-song-row__drag")).toBeFocused();
  });

  test("centers artist names independently from the adjacent action menu", async ({ page }) => {
    await page.getByTestId("nav-artists").click();
    const artistPage = page.getByTestId("page-artists");
    await expect(artistPage).toBeVisible();
    const card = artistPage.locator(".artist-card").first();
    await expect(card).toBeVisible();
    await expect(card.locator(".media-card__title-row .icon-button")).toHaveCSS("position", "absolute");

    const geometry = await card.evaluate((element) => {
      const cover = element.querySelector<HTMLElement>(".artist-card__cover")!.getBoundingClientRect();
      const title = element.querySelector<HTMLElement>(".media-card__open")!.getBoundingClientRect();
      return {
        centerDelta: Math.abs((cover.left + cover.width / 2) - (title.left + title.width / 2)),
      };
    });

    expect(geometry.centerDelta).toBeLessThanOrEqual(1);
  });

  test("keeps the library canvas flush to the player and sizes artist rows from the rendered cards", async ({ page }) => {
    await page.getByTestId("nav-artists").click();
    const artistPage = page.getByTestId("page-artists");
    await expect(artistPage).toBeVisible();
    await expect(artistPage.locator(".virtual-media-grid__row").nth(1)).toBeVisible();

    const geometry = await artistPage.evaluate((element) => {
      const stage = document.querySelector<HTMLElement>(".content-stage")!.getBoundingClientRect();
      const pageRect = element.getBoundingClientRect();
      const header = element.querySelector<HTMLElement>(".library-header")!;
      const headerRect = header.getBoundingClientRect();
      const gridElement = element.querySelector<HTMLElement>(".virtual-media-grid")!;
      const grid = gridElement.getBoundingClientRect();
      const rows = [...element.querySelectorAll<HTMLElement>(".virtual-media-grid__row")]
        .map((row) => row.getBoundingClientRect())
        .sort((left, right) => left.top - right.top);
      const firstCard = element.querySelector<HTMLElement>(".artist-card")!.getBoundingClientRect();
      const headerStyle = getComputedStyle(header);
      const blurLayerStyle = getComputedStyle(header, "::before");
      const scrollbarTrackStyle = getComputedStyle(gridElement, "::-webkit-scrollbar-track");
      return {
        canvasWidthRatio: pageRect.width / stage.width,
        gridTopY: grid.top - pageRect.top,
        scrollbarRightInset: stage.right - grid.right,
        gridBottomGap: pageRect.bottom - grid.bottom,
        headerBackdrop: blurLayerStyle.backdropFilter || blurLayerStyle.getPropertyValue("-webkit-backdrop-filter"),
        headerBackground: headerStyle.backgroundColor,
        headerBorder: headerStyle.borderTopWidth,
        headerShadow: headerStyle.boxShadow,
        blurCoversLeftEdge: Math.abs(headerRect.left - pageRect.left),
        blurCoversTopEdge: Math.abs(headerRect.top - pageRect.top),
        scrollbarTrackInset: Number.parseFloat(scrollbarTrackStyle.marginTop),
        firstRowY: rows[0].top - pageRect.top,
        contentOverlap: headerRect.bottom - rows[0].top,
        rowContentGap: rows[1].top - firstCard.bottom,
      };
    });

    expect.soft(geometry.canvasWidthRatio).toBeGreaterThan(0.95);
    expect.soft(geometry.gridTopY).toBeLessThanOrEqual(24);
    expect.soft(geometry.scrollbarRightInset).toBeGreaterThanOrEqual(20);
    expect.soft(geometry.scrollbarRightInset).toBeLessThanOrEqual(28);
    expect.soft(geometry.gridBottomGap).toBeLessThanOrEqual(1);
    expect.soft(geometry.headerBackdrop).not.toBe("none");
    expect.soft(geometry.headerBackground).toBe("rgba(0, 0, 0, 0)");
    expect.soft(geometry.headerBorder).toBe("0px");
    expect.soft(geometry.headerShadow).toBe("none");
    expect.soft(geometry.blurCoversLeftEdge).toBeLessThanOrEqual(1);
    expect.soft(geometry.blurCoversTopEdge).toBeLessThanOrEqual(1);
    expect.soft(geometry.scrollbarTrackInset).toBeGreaterThanOrEqual(120);
    expect.soft(geometry.firstRowY).toBeGreaterThanOrEqual(146);
    expect.soft(geometry.contentOverlap).toBeLessThanOrEqual(-4);
    expect.soft(geometry.contentOverlap).toBeGreaterThanOrEqual(-12);
    expect.soft(geometry.rowContentGap).toBeLessThanOrEqual(40);
  });

  test("returns to the exact artist card independently from the short-lived page memory", async ({ page }) => {
    await page.getByTestId("nav-artists").click();
    const artistPage = page.getByTestId("page-artists");
    const grid = artistPage.locator(".virtual-media-grid");
    await expect(artistPage.locator(".virtual-media-grid__row").nth(2)).toBeVisible();
    await grid.evaluate((element) => { element.scrollTop = Math.min(300, element.scrollHeight - element.clientHeight); });
    await page.waitForTimeout(50);

    const before = await grid.evaluate((element) => {
      const container = element.getBoundingClientRect();
      const headerBottom = document.querySelector<HTMLElement>("[data-testid='page-artists'] .library-header")!.getBoundingClientRect().bottom;
      const cells = [...element.querySelectorAll<HTMLElement>("[data-view-item-id]")];
      const target = cells.find((cell) => {
        const rect = cell.getBoundingClientRect();
        return rect.top >= Math.max(container.top, headerBottom) && rect.bottom <= container.bottom;
      })!;
      return {
        id: target.dataset.viewItemId!,
        offset: target.getBoundingClientRect().top - container.top,
        scrollTop: element.scrollTop,
      };
    });

    await grid.locator(`[data-view-item-id="${before.id}"] .media-card__open`).click();
    await expect(page.getByTestId("page-artist-detail")).toBeVisible();
    await page.evaluate(() => {
      const expiredAt = Date.now() + 16_000;
      Date.now = () => expiredAt;
    });
    await page.getByRole("button", { name: "返回艺人" }).click();
    await expect(artistPage).toBeVisible();
    await expect(grid.locator(`[data-view-item-id="${before.id}"]`)).toBeVisible();
    await expect.poll(() => grid.evaluate((element) => element.scrollTop)).toBeCloseTo(before.scrollTop, 0);

    const after = await grid.evaluate((element, targetId) => {
      const container = element.getBoundingClientRect();
      const target = element.querySelector<HTMLElement>(`[data-view-item-id="${CSS.escape(targetId)}"]`)!;
      return {
        offset: target.getBoundingClientRect().top - container.top,
        scrollTop: element.scrollTop,
      };
    }, before.id);
    expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(after.offset - before.offset)).toBeLessThanOrEqual(1);
  });

  test("keeps collection browsing positions for the renderer session", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-1440x900", "The compact fixture is the only viewport where a collection page overflows.");
    await page.getByTestId("nav-artists").click();
    const artistPage = page.getByTestId("page-artists");
    const artistGrid = artistPage.locator(".virtual-media-grid");
    await expect(artistPage.locator(".virtual-media-grid__row").nth(2)).toBeVisible();
    await artistGrid.evaluate((element) => { element.scrollTop = Math.min(420, element.scrollHeight - element.clientHeight); });
    const before = await artistGrid.evaluate((element) => element.scrollTop);
    expect(before).toBeGreaterThan(0);

    await page.getByTestId("nav-albums").click();
    await expect(page.getByTestId("page-albums")).toBeVisible();
    await page.evaluate(() => {
      const later = Date.now() + 10 * 60_000;
      Date.now = () => later;
    });

    await page.getByTestId("nav-artists").click();
    await expect(artistPage).toBeVisible();
    await expect.poll(() => artistGrid.evaluate((element) => element.scrollTop)).toBeCloseTo(before, 0);
  });

  test("returns to the exact playlist card after leaving the overview canvas", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-1440x900", "The demo playlist overview only overflows at the compact desktop viewport.");
    await page.setViewportSize({ width: 1440, height: 480 });
    await page.getByTestId("nav-playlists").click();
    const playlistPage = page.getByTestId("page-playlists");
    const scroller = page.locator(".content-scroll");
    const targetCard = playlistPage.locator(".playlist-card").last();
    await expect(targetCard).toBeVisible();
    await scroller.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    const before = await scroller.evaluate((element) => element.scrollTop);
    const beforeAnchorOffset = await targetCard.evaluate((element) => {
      const container = element.closest<HTMLElement>(".content-scroll");
      if (!container) throw new Error("playlist scroller missing");
      return element.getBoundingClientRect().top - container.getBoundingClientRect().top;
    });
    expect(before).toBeGreaterThan(0);

    await targetCard.locator(".media-card__open").click();
    await expect(page.getByTestId("page-playlist-detail")).toBeVisible();
    await page.getByRole("button", { name: "返回歌单" }).click();
    await expect(playlistPage).toBeVisible();
    await expect.poll(async () => {
      const afterAnchorOffset = await targetCard.evaluate((element) => {
        const container = element.closest<HTMLElement>(".content-scroll");
        if (!container) throw new Error("playlist scroller missing");
        return element.getBoundingClientRect().top - container.getBoundingClientRect().top;
      });
      return Math.abs(afterAnchorOffset - beforeAnchorOffset);
    }).toBeLessThanOrEqual(1);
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

  test("keeps song rows painted to the bottom edge without a permanent viewport gutter", async ({ page }) => {
    await page.getByTestId("nav-songs").click();
    const list = page.getByTestId("song-list");
    await expect(page.locator(".song-row").nth(8)).toBeVisible();
    await list.evaluate((element) => { element.scrollTop = 14 * 58 + 17; });
    await page.waitForTimeout(50);

    const geometry = await list.evaluate((element) => {
      const listRect = element.getBoundingClientRect();
      const pageElement = element.closest<HTMLElement>(".page-songs")!;
      const pageRect = pageElement.getBoundingClientRect();
      const visibleRows = [...element.querySelectorAll<HTMLElement>(".song-row")]
        .map((row) => row.getBoundingClientRect())
        .filter((row) => row.bottom > listRect.top && row.top < listRect.bottom);
      const lowestPaintedEdge = Math.max(...visibleRows.map((row) => Math.min(row.bottom, listRect.bottom)));
      const style = getComputedStyle(element);
      return {
        bottomPaintGap: listRect.bottom - lowestPaintedEdge,
        pagePaddingBottom: getComputedStyle(pageElement).paddingBottom,
        paddingBottom: style.paddingBottom,
        scrollPaddingBottom: style.scrollPaddingBottom,
        viewportBottomGap: pageRect.bottom - listRect.bottom,
      };
    });

    expect(geometry.pagePaddingBottom).toBe("0px");
    expect(geometry.paddingBottom).toBe("0px");
    expect(geometry.scrollPaddingBottom).toBe("64px");
    expect(geometry.bottomPaintGap).toBeLessThanOrEqual(1);
    expect(geometry.viewportBottomGap).toBeLessThanOrEqual(1);
  });

  test("exposes hearted tracks through the system favorites playlist", async ({ page }) => {
    await page.getByTestId("nav-songs").click();
    const candidate = page.locator('.song-row:has(button[aria-label="收藏"])').first();
    await expect(candidate).toBeVisible();
    const trackId = await candidate.getAttribute("data-track-id");
    expect(trackId).toBeTruthy();
    await candidate.getByRole("button", { name: "收藏", exact: true }).click();
    await expect(page.locator(`.song-row[data-track-id="${trackId}"]`).getByRole("button", { name: "取消收藏", exact: true })).toBeVisible();

    await page.getByTestId("nav-playlists").click();
    const favoritesCard = page.locator('[data-context-id="system:favorites"]');
    await expect(favoritesCard).toContainText("我最喜欢的歌曲");
    await expect(favoritesCard.getByLabel("歌单操作：我最喜欢的歌曲")).toHaveCount(0);
    await favoritesCard.locator(".media-card__open").click();

    const favoritesPage = page.getByTestId("page-playlist-detail");
    await expect(favoritesPage.getByRole("heading", { name: "我最喜欢的歌曲" })).toBeVisible();
    await expect(favoritesPage.locator(".playlist-song-row__drag")).toHaveCount(0);
    const favoriteRow = favoritesPage.locator(`.song-row[data-track-id="${trackId}"]`);
    await expect(favoriteRow).toBeVisible();
    await favoriteRow.getByRole("button", { name: "取消收藏", exact: true }).click();
    await expect(favoriteRow).toHaveCount(0);
  });

  test("keeps the home columns bounded and uses honest home section data", async ({ page }) => {
    // A resume row represents an established playback context, not an
    // incidental progress heartbeat. Build a real playlist context before
    // asserting the Home resume section.
    await page.getByTestId("nav-playlists").click();
    await page.locator(".playlist-card:not(.is-system-playlist) .media-card__open").first().click();
    await expect(page.getByTestId("page-playlist-detail")).toBeVisible();
    await page.locator(".song-row__title").first().click();
    await page.getByTestId("nav-home").click();

    const homeFrame = page.locator(".home-now-playing-frame");
    const albumGrid = page.locator(".editorial-album-grid");
    const rows = page.locator(".continue-row");

    await expect(homeFrame).toBeVisible();
    await expect(albumGrid).toBeVisible();
    await expect(rows.first()).toHaveAttribute("data-selected", "true");
    await expect(page.getByRole("heading", { name: "歌单速览" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "常听艺人" })).toBeVisible();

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

    const activeResumeRow = rows.first();
    await page.locator(".home-now-playing__controls .transport__play").click();
    // The busy window after a same-context resume is intentionally short
    // (~150 ms); polling for the transient state is racy, so record the
    // transition timeline with a MutationObserver instead.
    await activeResumeRow.evaluate((row) => {
      const probe = window as unknown as {
        __resumeBusyLog?: Array<{ busy: string | null; loader: boolean; text: string }>;
      };
      probe.__resumeBusyLog = [];
      new MutationObserver(() => {
        probe.__resumeBusyLog?.push({
          busy: row.getAttribute("aria-busy"),
          loader: row.querySelector(".continue-row__loader") !== null,
          text: row.textContent ?? "",
        });
      }).observe(row, { attributes: true, attributeFilter: ["aria-busy"], childList: true, characterData: true, subtree: true });
    });
    await activeResumeRow.click();
    await expect(activeResumeRow).toHaveAttribute("aria-busy", "false");
    await expect(activeResumeRow.locator(".continue-row__loader")).toHaveCount(0);
    const busyLog = await activeResumeRow.evaluate(() => (window as unknown as {
      __resumeBusyLog: Array<{ busy: string | null; loader: boolean; text: string }>;
    }).__resumeBusyLog);
    expect(busyLog.some((entry) => entry.busy === "true" && entry.loader && entry.text.includes("正在切换播放队列"))).toBe(true);

    const clearButton = page.locator(".section-heading__action--button");
    await expect(clearButton).toBeVisible();
    await clearButton.click();
    await expect(page.locator(".continue-listening__empty")).toBeVisible();
    await expect(rows).toHaveCount(0);
  });

  test("exposes save and per-context removal on a continue-playing queue", async ({ page }) => {
    await page.getByTestId("nav-playlists").click();
    await page.locator(".playlist-card:not(.is-system-playlist) .media-card__open").first().click();
    await page.locator(".song-row__title").first().click();
    await page.getByTestId("nav-home").click();

    const row = page.locator(".continue-row").first();
    await expect(row).toBeVisible();
    await row.click({ button: "right" });
    const menu = page.getByTestId("menu-surface");
    await expect(menu.getByRole("menuitem", { name: "保存为歌单" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "从继续播放移除" })).toBeVisible();
    await menu.getByRole("menuitem", { name: "从继续播放移除" }).click();
    await expect(page.locator(".continue-listening__empty")).toBeVisible();
  });

  test("keeps a resume switch busy until the active context is committed to the home list", async ({ page }) => {
    await page.getByTestId("nav-playlists").click();
    await page.locator(".playlist-card:not(.is-system-playlist) .media-card__open").first().click();
    await page.locator(".song-row__title").first().click();

    await page.getByTestId("nav-albums").click();
    await page.locator(".media-card__open").first().click();
    await page.locator(".song-row__title").first().click();
    await page.getByTestId("nav-home").click();

    const rows = page.locator(".continue-row");
    await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(2);
    const beforeIds = await rows.evaluateAll((items) =>
      items.map((item) => item.getAttribute("data-context-id")).filter(Boolean));
    const selectedBefore = page.locator('.continue-row[data-selected="true"]').first();
    const outgoingContextId = await selectedBefore.getAttribute("data-context-id");
    const inactiveRow = page.locator('.continue-row[data-selected="false"]').first();
    const targetContextId = await inactiveRow.getAttribute("data-context-id");
    expect(targetContextId).toBeTruthy();
    expect(outgoingContextId).toBeTruthy();
    expect(outgoingContextId).not.toBe(targetContextId);

    await inactiveRow.click();
    await expect.poll(() => rows.first().getAttribute("data-context-id")).toBe(targetContextId);
    await expect(rows.first()).toHaveAttribute("data-selected", "true");
    await expect(rows.first()).toHaveAttribute("aria-busy", "false");
    await expect(rows.first().locator(".continue-row__loader")).toHaveCount(0);
    await expect.poll(() => rows.evaluateAll((items) => items
      .filter((item) => item.getAttribute("data-selected") === "true")
      .map((item) => item.getAttribute("data-context-id")))).toEqual([targetContextId]);
    // Membership must not collapse to the target alone after a short animation.
    await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(2);
    // Context ids are JSON strings containing quotes; escape them before
    // embedding one in an attribute selector.
    const outgoingSelector = `.continue-row[data-context-id="${outgoingContextId!.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;
    await expect(page.locator(outgoingSelector)).toHaveCount(1);
    const afterIds = await rows.evaluateAll((items) =>
      items.map((item) => item.getAttribute("data-context-id")).filter(Boolean));
    for (const id of beforeIds) {
      expect(afterIds).toContain(id);
    }
  });

  test("routes settings shortcuts and the legacy backend event to maintained pages", async ({ page }) => {
    await expect(page.getByTestId("backend-manager-open")).toHaveCount(0);
    await page.keyboard.press("Control+,");
    await expect(page.getByTestId("page-audio")).toBeVisible();
    await expect(page.getByRole("button", { name: "概览" })).toHaveClass(/is-active/);

    await page.evaluate(() => window.dispatchEvent(new Event("phoobarium:open-backend-manager")));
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
    // System playlists intentionally have no rename/delete actions. Exercise
    // the ordinary-playlist menu explicitly now that Favorites is first.
    const playlist = page.locator('.sidebar-playlist[data-context-type="playlist"]').first();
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
