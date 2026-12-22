import assert from "node:assert/strict";
import { chromium } from "playwright";

const baseUrl = process.env.TSPK_PREVIEW_URL;
assert.ok(baseUrl, "TSPK_PREVIEW_URL is required");
const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 1 });
const pageErrors = [];
page.on("pageerror", error => pageErrors.push(error.message));

try {
  const response = await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
  assert.ok(response?.ok(), "Cabot page failed to load: HTTP " + response?.status());

  // Schedule was intentionally removed from the user-facing navigation.
  // Keep this smoke test focused on confirming the mobile app shell loads
  // without accidentally depending on the retired schedule entry point.
  const scheduleNav = page.locator('.nav-btn[data-page="schedule"]');
  assert.equal(await scheduleNav.count(), 0, "Schedule must stay absent from bottom navigation");
  assert.equal(pageErrors.length, 0, "Browser runtime errors: " + pageErrors.join("; "));
  console.log("Cabot mobile shell smoke test passed: schedule navigation is absent");
} finally {
  await browser.close();
}
