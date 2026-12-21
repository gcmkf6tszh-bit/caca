import test from "node:test";
import assert from "node:assert/strict";
import { expandScheduleRows } from "../schedule-parser.mjs";

test("expands weekday cells merged vertically so pair and subject columns stay aligned", () => {
  const rows = expandScheduleRows([
    { tableId: 1, cells: [
      { text: "День недели" }, { text: "№ пары" },
      { text: "МСР-26" }, { text: "ауд." }
    ] },
    { tableId: 1, cells: [
      { text: "четверг 17.12.2026", rowspan: 3 }, { text: "" }, { text: "09-00" }, { text: "" }
    ] },
    { tableId: 1, cells: [
      { text: "1" }, { text: "Русский язык Шерстобитова А.М." }, { text: "247" }
    ] },
    { tableId: 1, cells: [
      { text: "2" }, { text: "Литература Шерстобитова А.М." }, { text: "247" }
    ] }
  ]);

  assert.deepEqual(rows[2], ["четверг 17.12.2026", "1", "Русский язык Шерстобитова А.М.", "247"]);
  assert.deepEqual(rows[3], ["четверг 17.12.2026", "2", "Литература Шерстобитова А.М.", "247"]);
});

test("expands colspan without shifting following columns", () => {
  const rows = expandScheduleRows([
    { tableId: 1, cells: [
      { text: "САНИТАРНАЯ ОБРАБОТКА", colspan: 2 },
      { text: "ауд." }
    ] }
  ]);
  assert.deepEqual(rows[0], ["САНИТАРНАЯ ОБРАБОТКА", "", "ауд."]);
});

test("does not carry merged cells from one timetable table into another", () => {
  const rows = expandScheduleRows([
    { tableId: 1, cells: [{ text: "День", rowspan: 2 }, { text: "Пара" }] },
    { tableId: 2, cells: [{ text: "Группа" }, { text: "Ауд." }] }
  ]);
  assert.deepEqual(rows[1], ["Группа", "Ауд."]);
});
