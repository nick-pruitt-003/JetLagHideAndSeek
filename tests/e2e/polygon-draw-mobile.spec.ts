import { expect, test } from "@playwright/test";

// On touch devices a plain map tap opens the "Add Radius / ..." menu. Every
// tap that places a polygon corner is also a map tap, so the menu used to pop
// up over every other corner and swallow the next tap.
test("drawing a polygon by tapping does not open the tap menu", async ({
    page,
    isMobile,
}) => {
    test.skip(!isMobile, "tap menu only exists on touch devices");

    await page.goto("./");
    const skip = page.getByRole("button", { name: "Skip Tutorial" });
    await skip.click();
    await expect(page.getByRole("alertdialog")).toBeHidden();

    await page.locator(".leaflet-draw-draw-polygon").tap();
    // The tool is armed once its Cancel action shows.
    await expect(page.getByRole("link", { name: "Cancel" })).toBeVisible();

    const map = page.locator(".leaflet-container");
    const box = await map.boundingBox();
    expect(box).not.toBeNull();
    if (!box) return;

    const tapAt = async (fx: number, fy: number) => {
        // Leaflet.draw ignores a tap within 50ms of the last corner (its
        // double-tap guard), so pace taps like a person would.
        await page.waitForTimeout(200);
        await page.touchscreen.tap(
            box.x + box.width * fx,
            box.y + box.height * fy,
        );
    };
    const menu = page.locator(".leaflet-contextmenu");
    const corners = page.locator(".leaflet-marker-icon.leaflet-editing-icon");

    const points = [
        [0.35, 0.35],
        [0.65, 0.35],
        [0.65, 0.6],
        [0.35, 0.6],
    ];
    for (const [i, [fx, fy]] of points.entries()) {
        await tapAt(fx, fy);
        await expect(corners).toHaveCount(i + 1);
        await expect(menu).toBeHidden();
    }

    // Tapping the first corner closes the shape; that tap must not open
    // the menu either.
    await tapAt(0.35, 0.35);
    await expect(corners).toHaveCount(0);
    await expect(menu).toBeHidden();

    // Once drawing is done, a plain tap opens the menu again.
    await page.waitForTimeout(600);
    await tapAt(0.5, 0.25);
    await expect(menu).toBeVisible();
});
