import assert from "node:assert/strict";
import { chromium } from "playwright";

const baseUrl = process.env.PPPK_PREVIEW_URL;
assert.ok(baseUrl, "PPPK_PREVIEW_URL is required");
const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 1 });
const pageErrors = [];
page.on("pageerror", error => pageErrors.push(error.message));

try {
  const response = await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
  assert.ok(response?.ok(), "Timetable page failed to load: HTTP " + response?.status());
  // Authentication is intentionally outside this schedule-rendering smoke test.
  await page.locator(".shell").evaluate(element => element.classList.add("authed"));
  await page.locator('.nav-btn[data-page="schedule"]').click();
  await page.locator('.schedule-launch-option[data-schedule-choice="pppk"]').click();
  await page.locator("#page-pppk").waitFor({ state: "visible", timeout: 10000 });

  const campus = page.locator("#pppk-campus");
  await campus.waitFor({ state: "visible" });
  assert.equal(await campus.inputValue(), "khab", "PPPK should default to the currently published Khabarovskaya campus");

  await page.locator("#pppk-date-picker").evaluate(element => {
    element.value = "2026-12-22";
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const group = page.locator("#pppk-group");
  await page.waitForFunction(() => {
    const select = document.querySelector("#pppk-group");
    return select && [...select.options].some(option => option.value.toLocaleLowerCase("ru").replace(/ё/g,"е") === "119 по-26");
  }, null, { timeout: 45000 });
  await group.selectOption({ label: "119 по-26" });
  await page.locator("#pppk-load").click();

  await page.waitForFunction(() => {
    const results = document.querySelector("#pppk-results");
    return results && results.style.display !== "none";
  }, null, { timeout: 45000 });
  const result = await page.locator("#pppk-schedule-content").innerText();
  const cards = await page.locator("#pppk-schedule-content article").count();
  assert.equal(cards, 3, "Expected three lessons for 119 по-26, got " + cards + ": " + result);
  for (const expected of ["инф и икт", "Бушуев ВО", "5", "д/о"]) {
    assert.ok(result.toLocaleLowerCase("ru").includes(expected.toLocaleLowerCase("ru")),
      'Rendered PPPK timetable is missing "' + expected + '": ' + result);
  }
  assert.equal(pageErrors.length, 0, "Browser runtime errors: " + pageErrors.join("; "));
  console.log("PPPK browser smoke test passed", JSON.stringify({ campus: await campus.inputValue(), group: await group.inputValue(), cards, result }, null, 2));
} finally {
  await browser.close();
}
