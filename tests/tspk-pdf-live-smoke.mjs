import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const pdfjs = require("pdfjs-dist/legacy/build/pdf.js");
let pdfUrl;
let pdfResponse;
let sourceLabel = "official timetable page";
let sourceDate = "";
const previewBase = process.env.TSPK_PREVIEW_URL;
if (previewBase) {
  const previewUrl = new URL(previewBase);
  const isLocalPreview = previewUrl.protocol === "http:" && ["127.0.0.1", "localhost"].includes(previewUrl.hostname);
  const isCloudflarePreview = previewUrl.protocol === "https:" && previewUrl.hostname.endsWith(".workers.dev");
  assert.ok(isLocalPreview || isCloudflarePreview, "Unexpected timetable preview host");
  const siteResponse = await fetch(previewUrl, { signal: AbortSignal.timeout(20000) });
  const siteHtml = await siteResponse.text();
  assert.ok(siteResponse.ok, `Cloudflare preview site returned HTTP ${siteResponse.status}: ${siteHtml.slice(0, 1200)}`);
  assert.ok(siteHtml.includes('id="tspk-group"'), "Preview did not serve the timetable page");
  const groupsUrl = new URL("/api/tspk/schedule/groups", previewUrl);
  const groupsResponse = await fetch(groupsUrl, { signal: AbortSignal.timeout(30000) });
  if (!groupsResponse.ok) {
    const errorBody = await groupsResponse.text();
    let apiError = "";
    try { apiError = JSON.parse(errorBody).error || ""; } catch {}
    if (groupsResponse.status === 422 && apiError === "tspk_timetable_document_not_found") {
      console.log("Skipping live TSPK PDF smoke test: the official timetable currently has no published PDF.");
      process.exit(0);
    }
    throw new Error(`Preview TSPK groups API returned HTTP ${groupsResponse.status}: ${errorBody.slice(0, 1200)}`);
  }
  const groupData = await groupsResponse.json();
  assert.ok(Array.isArray(groupData.groups) && groupData.groups.some(group => /508[-‐‑–—]?ИН/iu.test(group)),
    `Preview API did not return group 508-ИН: ${JSON.stringify(groupData)}`);
  assert.match(groupData.latestDate || "", /^\d{4}-\d{2}-\d{2}$/,
    `Preview API did not detect the official PDF date: ${JSON.stringify(groupData)}`);
  sourceDate = groupData.latestDate;
  pdfUrl = new URL("/api/tspk/schedule/pdf?date=" + encodeURIComponent(groupData.latestDate), previewUrl);
  sourceLabel = isLocalPreview ? "local Wrangler Worker preview" : "Cloudflare PR preview Worker";
} else {
  const timetableUrl = "https://tspk-mo.ru/student/timetable/3/2";
  const pageResponse = await fetch(timetableUrl, { signal: AbortSignal.timeout(20000) });
  assert.ok(pageResponse.ok, `Official TSPK timetable page returned HTTP ${pageResponse.status}`);
  const pageHtml = await pageResponse.text();
  const hrefs = [...pageHtml.matchAll(/href=["']([^"']+\.pdf(?:\?[^"']*)?)["']/giu)].map(match => match[1]);
  assert.ok(hrefs.length, "Official TSPK Tuesday timetable page did not link a PDF");
  pdfUrl = new URL(hrefs[0].replace(/&amp;/g, "&"), timetableUrl);
  assert.equal(pdfUrl.protocol, "https:", "Official timetable PDF must use HTTPS");
  assert.equal(pdfUrl.hostname, "tspk-mo.ru", "Timetable PDF must come from the official TSPK host");
}
pdfResponse = await fetch(pdfUrl, { signal: AbortSignal.timeout(30000) });
assert.ok(pdfResponse.ok, `${sourceLabel} PDF returned HTTP ${pdfResponse.status}`);
const bytes = new Uint8Array(await pdfResponse.arrayBuffer());
assert.ok(bytes.length > 1000, "Official TSPK PDF is unexpectedly small");
assert.equal(new TextDecoder().decode(bytes.slice(0, 5)), "%PDF-", "Timetable response is not a PDF");

const source = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const normalizeStart = source.indexOf("function tspkNormalize");
const normalizeEnd = source.indexOf("async function fetchTspkPdf", normalizeStart);
const timeStart = source.indexOf("function parseLessonTime");
const timeEnd = source.indexOf("function parsePppkLines", timeStart);
const parserStart = source.indexOf("function tspkTeacherName");
const parserEnd = source.indexOf("async function loadTspkSchedule", parserStart);
assert.ok(normalizeStart >= 0 && normalizeEnd > normalizeStart, "TSPK group normalization helpers are missing");
assert.ok(timeStart >= 0 && timeEnd > timeStart, "Lesson-time parser is missing");
assert.ok(parserStart >= 0 && parserEnd > parserStart, "TSPK PDF parser is missing");

const sandbox = { Map, Set, Math, Number, String, RegExp };
vm.runInNewContext(
  source.slice(normalizeStart, normalizeEnd) +
  source.slice(timeStart, timeEnd) +
  source.slice(parserStart, parserEnd),
  sandbox
);

const pdf = await pdfjs.getDocument({ data: bytes, disableWorker: true }).promise;
const parsed = await sandbox.tspkParsePdf(pdf, "508-ИН");
if (!sourceDate) {
  const firstPageText = (await (await pdf.getPage(1)).getTextContent()).items.map(item => item.str || "").join(" ");
  sourceDate = firstPageText.match(/\d{2}\.\d{2}\.\d{4}/)?.[0] || "";
}
if (sourceDate === "2026-12-22" || sourceDate === "22.12.2026") {
  const expectedSubject = "МДК.01.02 Разработка мобильных приложений с поддержкой искусственного интеллекта";
  const expected = [
    { pair: 1, subject: expectedSubject, teacher: "Гаврилюк И.А.", room: "206", time: "08:30–09:15" },
    { pair: 2, subject: expectedSubject, teacher: "Гаврилюк И.А.", room: "206", time: "09:25–10:10" },
    { pair: 3, subject: "СГ.02 Иностранный язык в профессиональной деятельности", teacher: "Ястребова Т.А.", room: "120", time: "10:20–11:05" },
    { pair: 4, subject: "СГ.02 Иностранный язык в профессиональной деятельности", teacher: "Ястребова Т.А.", room: "120", time: "11:15–12:00" },
    { pair: 5, subject: expectedSubject, teacher: "Гаврилюк И.А.", room: "122", time: "12:15–13:00" },
    { pair: 6, subject: expectedSubject, teacher: "Гаврилюк И.А.", room: "122", time: "13:15–14:00" },
    { pair: 7, subject: "ООД.09 Физическая культура", teacher: "Брынин Э.И.", room: "с.з.", time: "14:10–14:55" },
    { pair: 8, subject: "ООД.09 Физическая культура", teacher: "Брынин Э.И.", room: "с.з.", time: "15:05–15:50" },
  ];
  const actual = parsed.lessons.map(({ pair, subject, teacher, room }) => ({
    pair,
    subject: String(subject || "").replace(/\s+/g, " ").trim(),
    teacher: String(teacher || "").trim(),
    room: String(room || "").toLocaleLowerCase("ru").replace(/\s+/g, "").replace(/[.]/g, "."),
    time: String(parsed.lessons.find(item => item.pair === pair)?.time || "").trim(),
  }));
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), "The 2026-12-22 508-ИН timetable must preserve each merged subject/teacher/room cell across both lesson rows");

  const parsed616 = await sandbox.tspkParsePdf(pdf, "616-Д");
  const practice = "УП. 05 Учебная практика";
  const expected616 = [
    { pair: 1, subject: practice, teacher: "Афонасьева М.К.", room: "121", time: "08:30–09:15" },
    { pair: 2, subject: practice, teacher: "Афонасьева М.К.", room: "121", time: "09:25–10:10" },
    { pair: 3, subject: practice, teacher: "Афонасьева М.К.", room: "121", time: "10:20–11:05" },
    { pair: 4, subject: practice, teacher: "Афонасьева М.К.", room: "121", time: "11:15–12:00" },
    { pair: 5, subject: practice, teacher: "Афонасьева М.К.", room: "121", time: "12:15–13:00" },
    { pair: 6, subject: practice, teacher: "Афонасьева М.К.", room: "121", time: "13:15–14:00" },
    { pair: 7, subject: "ООД.01 Русский язык", teacher: "Казарян Л.Г.", room: "303", time: "14:10–14:55" },
    { pair: 8, subject: "ООД.01 Русский язык", teacher: "Казарян Л.Г.", room: "303", time: "15:05–15:50" },
  ];
  const actual616 = parsed616.lessons.map(({ pair, subject, teacher, room, time }) => ({
    pair,
    subject: String(subject || "").replace(/\s+/g, " ").trim(),
    teacher: String(teacher || "").trim(),
    room: String(room || "").toLocaleLowerCase("ru").replace(/\s+/g, ""),
    time: String(time || "").trim(),
  }));
  assert.equal(JSON.stringify(actual616), JSON.stringify(expected616),
    "The 2026-12-22 616-Д timetable must preserve its merged practice cells and pair-specific teachers/times");
}
assert.ok(parsed.groups.some(group => sandbox.tspkGroupMatches(group, "508-ИН")),
  "The real official PDF does not expose group 508-ИН");
// The official timetable is updated independently of this repository. A newer
// PDF may list the group but contain no lessons for it on the published day.
// Keep deployment independent from that upstream data change; the dated
// 2026-12-22 fixture assertions above remain strict regression coverage.
if (parsed.lessons.length === 0 && sourceDate !== "2026-12-22" && sourceDate !== "22.12.2026") {
  console.log("Skipping live lesson assertions: the current official PDF lists 508-ИН but has no extractable lessons for this date.", JSON.stringify({ sourceDate, groups: parsed.groups.length }));
  process.exit(0);
}
assert.ok(parsed.lessons.length >= 3,
  `Too few lessons recognized for 508-ИН: ${JSON.stringify(parsed.lessons)}`);
const invalid = parsed.lessons.filter(item =>
  !Number.isInteger(item.pair) || item.pair < 1 || item.pair > 8 ||
  !item.subject || item.subject === "Предмет не распознан"
);
assert.equal(invalid.length, 0, `Parser returned incomplete or invalid lessons: ${JSON.stringify(invalid)}`);
const repeatedAdjacentSubject = parsed.lessons.some((item, index, list) =>
  list.some(next => next.pair === item.pair + 1 && next.subject === item.subject)
);
assert.ok(repeatedAdjacentSubject,
  "No adjacent repeated subject was found in the real timetable; merged-cell handling was not exercised");

console.log("Live TSPK PDF parser smoke test passed", JSON.stringify({
  pdfUrl: pdfUrl.href,
  pages: pdf.numPages,
  groups: parsed.groups.length,
  lessons: parsed.lessons,
}, null, 2));
