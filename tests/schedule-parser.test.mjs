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


import { readFileSync } from "node:fs";
import vm from "node:vm";

function loadTspkPdfParser() {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const normalizeStart = html.indexOf("function tspkNormalize");
  const normalizeEnd = html.indexOf("async function fetchTspkPdf", normalizeStart);
  const parserStart = html.indexOf("function tspkTeacherName");
  const parserEnd = html.indexOf("async function loadTspkSchedule", parserStart);
  const timeStart = html.indexOf("function parseLessonTime");
  const timeEnd = html.indexOf("function parsePppkLines", timeStart);
  assert.ok(normalizeStart >= 0 && normalizeEnd > normalizeStart, "TSPK group helpers must exist");
  assert.ok(parserStart >= 0 && parserEnd > parserStart, "TSPK PDF parser must exist");
  assert.ok(timeStart >= 0 && timeEnd > timeStart, "lesson time parser must exist");
  const sandbox = { Map, Set, Math, Number, String, RegExp };
  vm.runInNewContext(
    html.slice(normalizeStart, normalizeEnd) +
    html.slice(timeStart, timeEnd) +
    html.slice(parserStart, parserEnd),
    sandbox
  );
  return sandbox.tspkParsePdf;
}

function pdfItem(text, x, y, width = 90) {
  return { str: text, width, transform: [1, 0, 0, 1, x, y] };
}

test("TSPK PDF parser keeps teacher and room attached to both lessons in a merged subject cell", async () => {
  const parse = loadTspkPdfParser();
  const items = [
    pdfItem("508-ИН", 200, 780, 30),
    pdfItem("1 урок", 20, 700), pdfItem("2 урок", 20, 650),
    pdfItem("3 урок", 20, 600), pdfItem("4 урок", 20, 550),
    pdfItem("5 урок", 20, 500), pdfItem("6 урок", 20, 450),
    pdfItem("7 урок", 20, 400), pdfItem("8 урок", 20, 350),
    pdfItem("08:00-08:45", 50, 700), pdfItem("08:55-09:40", 50, 650),
    pdfItem("09:50-10:35", 50, 600), pdfItem("10:45-11:30", 50, 550),
    pdfItem("11:40-12:25", 50, 500), pdfItem("12:35-13:20", 50, 450),
    pdfItem("13:30-14:15", 50, 400), pdfItem("14:25-15:10", 50, 350),
    pdfItem("МДК.01.02 Разработка мобильных приложений", 150, 675),
    pdfItem("Гаврилюк И.А.", 150, 654),
    pdfItem("206", 150, 652)
  ];
  const pdf = {
    numPages: 1,
    getPage: async () => ({ getTextContent: async () => ({ items }) })
  };
  const result = await parse(pdf, "508-ИН");
  const first = result.lessons.find(item => item.pair === 1);
  const second = result.lessons.find(item => item.pair === 2);
  assert.ok(first && second, "both lesson rows should be present");
  assert.equal(first.subject, second.subject);
  assert.equal(first.teacher, "Гаврилюк И.А.");
  assert.equal(second.teacher, "Гаврилюк И.А.");
  assert.equal(first.room, "206");
  assert.equal(second.room, "206");
});

test("TSPK PDF parser does not borrow teacher details across different subjects", async () => {
  const parse = loadTspkPdfParser();
  const items = [
    pdfItem("508-ИН", 200, 780, 30),
    pdfItem("1 урок", 20, 700), pdfItem("2 урок", 20, 650),
    pdfItem("Математика", 150, 700), pdfItem("Гаврилюк И.А.", 150, 700),
    pdfItem("Физика", 150, 650)
  ];
  const pdf = {
    numPages: 1,
    getPage: async () => ({ getTextContent: async () => ({ items }) })
  };
  const result = await parse(pdf, "508-ИН");
  assert.equal(result.lessons.find(item => item.pair === 1)?.subject, "Математика");
  assert.equal(result.lessons.find(item => item.pair === 2)?.subject, "Физика");
  assert.equal(result.lessons.find(item => item.pair === 2)?.teacher, "");
});


test("timetable APIs use the Worker origin in production and Cloudflare previews", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /const CABOT_API_ORIGIN=\/\\.workers\\.dev\$\/i\.test\(window\.location\.hostname\)\?window\.location\.origin:"https:\/\/cabot-ip\.gcmkf6tszh\.workers\.dev"/);
  assert.match(html, /const TSPK_API_BASE=CABOT_API_ORIGIN\+"\/api\/tspk\/schedule"/);
  assert.match(html, /const PPPK_API_BASE=CABOT_API_ORIGIN\+"\/api\/pppk\/schedule"/);
});


test("PPPK PDF text parser recognizes the real 22.12.2026 timetable row layout", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const normalizeStart = html.indexOf("function pppkNormalize");
  const parserStart = html.indexOf("function parsePppkLines", normalizeStart);
  const parserEnd = html.indexOf("async function loadPppkGroups", parserStart);
  assert.ok(normalizeStart >= 0 && parserStart > normalizeStart && parserEnd > parserStart,
    "PPPK group normalization and parser functions must exist");
  const sandbox = { Set, Map, String, Number, Array, RegExp };
  vm.runInNewContext(html.slice(normalizeStart, parserEnd), sandbox);
  const parsed = sandbox.parsePppkLines([
    "119 по-26 1,2 пара - инф и икт Бушуев ВО 5",
    "119 по-26 3 пара - инф и икт Бушуев ВО д/о",
    "129 по-26 1,2 пара - осн.психол Орос ЮВ 21"
  ], "119 ПО-26");
  assert.ok(parsed.groups.some(group => sandbox.pppkGroupMatches(group, "119 ПО-26")));
  const actual = parsed.lessons.map(({ pair, subject, teacher, room }) => ({ pair, subject, teacher, room }));
  const expected = [
    { pair: 1, subject: "инф и икт", teacher: "Бушуев ВО", room: "5" },
    { pair: 2, subject: "инф и икт", teacher: "Бушуев ВО", room: "5" },
    { pair: 3, subject: "инф и икт", teacher: "Бушуев ВО", room: "д/о" }
  ];
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
});

test("BPT Telegram timetable POST avoids cross-origin preflight", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const worker = readFileSync(new URL("../worker.js", import.meta.url), "utf8");
  assert.match(html, /content-type":"text\/plain;charset=UTF-8"/);
  assert.match(html, /body:JSON\.stringify\(\{url:source\.url,group,date,initData:telegramInitData\}\)/);
  assert.match(worker, /scheduleAuthBody\?\.initData/);
  assert.match(html, /<option value="khab" selected>Хабаровская, 36<\/option>/);
});


test("PPPK document discovery uses the official direct Khab PDF URL and year-folder Bel DOCX URL", async () => {
  const worker = readFileSync(new URL("../worker.js", import.meta.url), "utf8");
  const start = worker.indexOf("const PPPK_SCHEDULE_PAGE =");
  const end = worker.indexOf("\nasync function inspectPppkForDate", start);
  assert.ok(start >= 0 && end > start, "PPPK document discovery function must exist");
  const sandbox = { URL, String, Number, Error, encodeURIComponent };
  vm.runInNewContext(worker.slice(start, end), sandbox);
  const khab = await sandbox.discoverPppkDocument("2026-12-22", "khab");
  const bel = await sandbox.discoverPppkDocument("2026-12-22", "bel");
  assert.equal(khab.url,
    "https://www.perm-ppk.ru/student/schedule_and_timetables_of_the_educational_process/schedule_of_extramural/22%20%D0%B4%D0%B5%D0%BA%2026%20%D0%A5%D0%B0%D0%B1.pdf");
  assert.equal(bel.url,
    "https://www.perm-ppk.ru/student/schedule_and_timetables_of_the_educational_process/schedule_of_extramural/2026/22%20%D0%B4%D0%B5%D0%BA%D0%B0%D0%B1%D1%80%D1%8F.docx");
});
