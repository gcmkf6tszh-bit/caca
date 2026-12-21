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
