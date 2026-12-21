import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const extract = (name) => {
  const match = html.match(new RegExp("function " + name + "\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n\\}"));
  if (!match) throw new Error("Cannot find production function " + name);
  return match[0];
};
const normalizeSource = extract("normalizeScheduleGroup");
const matcherSource = extract("scheduleHeaderMatches");
const scheduleHeaderMatches = new Function(normalizeSource + "\n" + matcherSource + "\nreturn scheduleHeaderMatches;")();

test("matches the base subgroup in a slash-combined BPT header", () => {
  assert.equal(scheduleHeaderMatches("ЭО-26.1/3", "ЭО-26.1"), true);
});

test("matches the shorthand suffix subgroup in a slash-combined BPT header", () => {
  assert.equal(scheduleHeaderMatches("ЭО-26.1/3", "ЭО-26.3"), true);
});

test("does not match an unrelated subgroup in a slash-combined BPT header", () => {
  assert.equal(scheduleHeaderMatches("ЭО-26.1/3", "ЭО-26.2"), false);
});

test("matches ordinary single-group headers", () => {
  assert.equal(scheduleHeaderMatches("МСР-26", "МСР-26"), true);
});


test("keeps lessons when the date cell is repeated by rowspan", async () => {
  const renderSource = extract("renderScheduleResult");
  const dateSource = extract("scheduleDateKey");
  const harness = new Function("data", `
    let scheduleDays = [];
    let scheduleParseDiagnostic = "";
    let selectedScheduleDay = "";
    const nodes = {
      "schedule-results": { style: {} },
      "schedule-result-content": { innerHTML: "" },
      "schedule-date-picker": { value: "2026-12-23" },
      "schedule-source-date": { textContent: "" },
      "schedule-section": { value: "pkris" },
      "schedule-result-title": { textContent: "" }
    };
    const $ = (id) => nodes[id];
    const BPT_SCHEDULE_SOURCES = { pkris: { label: "ПКРиС" } };
    const escapeHtml = (value) => String(value ?? "");
    const todayScheduleISO = () => "2026-12-22";
    const formatScheduleDate = (key) => key;
    function renderScheduleDayContent() {}
    ${normalizeSource}
    ${matcherSource}
    ${dateSource}
    ${renderSource}
    renderScheduleResult(data);
    return { scheduleDays, scheduleParseDiagnostic, sourceDate: nodes["schedule-source-date"].textContent };
  `);
  const result = harness({
    group: "МСР-26",
    tableRows: [
      ["День нед", "№ Пары", "МСР-26", "ауд"],
      ["Среда 23.12.2026", "", "09-00", ""],
      ["Среда 23.12.2026", "1", "МДК 0101 Гайбуллин М.Н", "310"],
      ["Среда 23.12.2026", "2", "Литература Шерстобитова А.М", "147"],
      ["Среда 23.12.2026", "3", "МДК 0101 Гайбуллин М.Н", "310"]
    ]
  });
  assert.equal(result.scheduleDays.length, 1);
  assert.equal(result.scheduleDays[0].key, "2026-12-23");
  assert.deepEqual(result.scheduleDays[0].items.map(item => item.pair), ["1", "2", "3"]);
  assert.equal(result.scheduleParseDiagnostic, "");
});
