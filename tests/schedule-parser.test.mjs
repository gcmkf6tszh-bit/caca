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


test("keeps multi-line subject names together in one cell", () => {
  const rows = expandScheduleRows([
    { tableId: 7, cells: [
      { text: "№ занятия" },
      { text: "Основы\nбезопасности\nжизнедеятельности" },
      { text: "каб. 12" }
    ] }
  ]);
  assert.deepEqual(rows[0], [
    "№ занятия",
    "Основы безопасности жизнедеятельности",
    "каб. 12"
  ]);
});

test("does not shift cells after an empty merged colspan cell", () => {
  const rows = expandScheduleRows([
    { tableId: 8, cells: [
      { text: "Группа", colspan: 2 },
      { text: "Аудитория" }
    ] },
    { tableId: 8, cells: [
      { text: "МСР-26" },
      { text: "Предмет" },
      { text: "214" }
    ] }
  ]);
  assert.deepEqual(rows[0], ["Группа", "", "Аудитория"]);
  assert.deepEqual(rows[1], ["МСР-26", "Предмет", "214"]);
});

test("normalizes whitespace without joining neighboring subject columns", () => {
  const rows = expandScheduleRows([
    { tableId: 9, cells: [
      { text: "  Русский\n   язык  " },
      { text: "Литература" },
      { text: "  305  " }
    ] }
  ]);
  assert.deepEqual(rows[0], ["Русский язык", "Литература", "305"]);
});

test("resets rowspans when a table changes even after empty rows", () => {
  const rows = expandScheduleRows([
    { tableId: 10, cells: [{ text: "Понедельник", rowspan: 3 }, { text: "1" }] },
    { tableId: 10, cells: [] },
    { tableId: 11, cells: [{ text: "Вторник" }, { text: "2" }] }
  ]);
  assert.deepEqual(rows[2], ["Вторник", "2"]);
});
