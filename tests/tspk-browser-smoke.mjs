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

  // This smoke test targets the navigation UI, not the subscription flow.
  // Reveal the already-rendered shell only inside this isolated browser context;
  // production authentication code and the real subscription gate stay untouched.
  await page.locator(".shell").evaluate(el => el.classList.add("authed"));
  await page.locator("#nav-system").waitFor({ state: "visible" });

  // The primary row contains Schedule, Moment and Profile; the side tongue
  // must open the secondary row on a narrow mobile viewport.
  const scheduleNav = page.locator('.bottom-nav .nav-btn[data-page="schedule"]');
  assert.equal(await scheduleNav.count(), 1, "Schedule must be present in primary navigation");
  const toggle = page.locator("#nav-layer-toggle");
  const secondary = page.locator("#nav-layer-two");
  assert.equal(await secondary.getAttribute("aria-hidden"), "true", "Secondary navigation must start closed");
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true", "Side tongue must open on tap");
  assert.equal(await secondary.getAttribute("aria-hidden"), "false", "Secondary navigation must become accessible");
  assert.equal(await secondary.locator('.nav-btn[data-page="settings"]').count(), 1, "Settings must exist in secondary navigation");
  assert.equal(pageErrors.length, 0, "Browser runtime errors: " + pageErrors.join("; "));
  console.log("Cabot mobile navigation smoke test passed: primary row and side-tongue secondary row work");
} finally {
  await browser.close();
}
