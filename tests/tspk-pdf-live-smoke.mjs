import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const pdfjs = require("pdfjs-dist/legacy/build/pdf.js");
let pdfUrl;
let pdfResponse;
let sourceLabel = "official timetable page";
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
    throw new Error(`Preview TSPK groups API returned HTTP ${groupsResponse.status}: ${(await groupsResponse.text()).slice(0, 1200)}`);
  }
  const groupData = await groupsResponse.json();
  assert.ok(Array.isArray(groupData.groups) && groupData.groups.some(group => /508[-‐‑–—]?ИН/iu.test(group)),
    `Preview API did not return group 508-ИН: ${JSON.stringify(groupData)}`);
  assert.match(groupData.latestDate || "", /^\d{4}-\d{2}-\d{2}$/,
    `Preview API did not detect the official PDF date: ${JSON.stringify(groupData)}`);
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
const debugPage = await pdf.getPage(1);
const debugItems = (await debugPage.getTextContent()).items
  .map(item => ({ text: String(item.str || "").replace(/\s+/g, " ").trim(), x: Number(item.transform?.[4] || 0), y: Number(item.transform?.[5] || 0), width: Number(item.width) || 0 }))
  .filter(item => item.text);
const debugHeaders = debugItems
  .filter(item => /^(?:\d{3}-[А-ЯЁ]{1,5}|[А-ЯЁ]{1,5}-\d{2,3})$/iu.test(item.text))
  .map(item => ({ ...item, center: item.x + item.width / 2 }))
  .sort((a, b) => a.center - b.center);
const debugIndex = debugHeaders.findIndex(item => sandbox.tspkGroupMatches(item.text, "508-ИН"));
const debugPairMarkers = debugItems.filter(item => /^(?:[1-8]\\s*урок|[1-8]\\s*пара)$/iu.test(item.text) || /^(?:[1-8])$/u.test(item.text) && item.x < 170);
console.log("TSPK_DEBUG_PAIR_MARKERS", JSON.stringify(debugPairMarkers));
console.log("TSPK_LEFT_COLUMN", JSON.stringify(debugItems.filter(item => item.x < 165).sort((a,b)=>b.y-a.y)));
console.log("TSPK_DEBUG_HEADERS", JSON.stringify(debugHeaders));
console.log("TSPK_PAIR_LABELS", JSON.stringify(debugItems.filter(item => item.x < 165 && /^[1-8]\\s*урок/i.test(item.text)).map(item => ({text:item.text,x:item.x,y:item.y}))));
if (debugIndex >= 0) {
  const h = debugHeaders[debugIndex];
  const left = debugIndex === 0 ? 30 : (debugHeaders[debugIndex - 1].center + h.center) / 2;
  const right = debugIndex === debugHeaders.length - 1 ? h.center + (h.center - debugHeaders[debugIndex - 1].center) / 2 : (h.center + debugHeaders[debugIndex + 1].center) / 2;
  console.log("TSPK_508IN_COORDS", JSON.stringify({
    page: 1, header: h, left, right,
    items: debugItems.filter(item => item.x + item.width >= left && item.x <= right).sort((a, b) => b.y - a.y)
  }, null, 2));
}
const parsed = await sandbox.tspkParsePdf(pdf, "508-ИН");
assert.ok(parsed.groups.some(group => sandbox.tspkGroupMatches(group, "508-ИН")),
  "The real official PDF does not expose group 508-ИН");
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
