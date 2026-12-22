import assert from "node:assert/strict";
import { chromium } from "playwright";

const baseUrl = process.env.TSPK_PREVIEW_URL;
assert.ok(baseUrl, "TSPK_PREVIEW_URL is required");
const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 1 });
await page.setViewportSize({ width: 390, height: 844 });
const pageErrors = [];
page.on("pageerror", error => pageErrors.push(error.message));

try {
  const response = await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
  assert.ok(response?.ok(), "Timetable page failed to load: HTTP " + response?.status());
  // Authentication is intentionally outside this schedule-rendering smoke test.
  // Expose the app shell only in this isolated browser context.
  await page.locator(".shell").evaluate(element => element.classList.add("authed"));
  await page.locator('.nav-btn[data-page="schedule"]').click();
  await page.locator('.schedule-launch-option[data-schedule-choice="tspk"]').click();
  const pageState = await page.locator("#page-tspk").evaluate(element => {
    const chain = [];
    for (let node = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      chain.push({ tag: node.tagName, id: node.id, className: node.className,
        display: style.display, visibility: style.visibility, hidden: node.hidden,
        width: rect.width, height: rect.height });
    }
    return chain;
  });
  console.log("TSPK browser page visibility:", JSON.stringify(pageState));
  assert.ok(pageState[0].className.split(" ").includes("active"),
    "TSPK page navigation handler did not activate the TSPK section");
  await page.locator("#tspk-date-picker").evaluate(element => {
    element.value = "2026-12-22";
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.waitForFunction(() => {
    const select = document.querySelector("#tspk-group");
    return select && [...select.options].some(option => option.value === "508-ИН");
  }, null, { timeout: 45000 });
  await page.locator("#tspk-group").evaluate(element => {
    element.value = "508-ИН";
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.locator("#tspk-load").evaluate(element => element.click());
  await page.waitForFunction(() => {
    const results = document.querySelector("#tspk-results");
    return results && results.style.display !== "none";
  }, null, { timeout: 45000 });
  const result = await page.locator("#tspk-schedule-content").innerText();
  const cards = await page.locator("#tspk-schedule-content article").count();
  assert.equal(cards, 8, "Expected eight rendered lessons, got " + cards + ": " + result);
  for (const expected of [
    "МДК.01.02 Разработка мобильных приложений с поддержкой искусственного интеллекта",
    "СГ.02 Иностранный язык в профессиональной деятельности",
    "ООД.09 Физическая культура",
    "Гаврилюк И.А.",
    "Ястребова Т.А.",
    "Брынин Э.И.",
    "206", "120", "122", "с.з.",
    "08:30–09:15", "15:05–15:50",
  ]) {
    assert.ok(result.includes(expected), 'Rendered timetable is missing "' + expected + '": ' + result);
  }
  assert.equal(pageErrors.length, 0, "Browser runtime errors: " + pageErrors.join("; "));
  console.log("TSPK browser smoke test passed", JSON.stringify({ cards, result }, null, 2));
} finally {
  await browser.close();
}
