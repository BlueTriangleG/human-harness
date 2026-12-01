// #0119: the lines she opens a call with, voiced beforehand and kept (src/voice/greet.ts). One file per line, under a name that
// carries the voice and the model and the words — another voice or another line is another file, never a wrong one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GreetCache } from "../src/voice/greet.ts";

const LINES = ["喂 我在呢", "诶 接通啦", "来啦来啦", "喂喂 听得到吗"];
const dir = () => join(mkdtempSync(join(tmpdir(), "hh-greet-")), "voice-greet");
const log = { info: () => {}, warn: () => {} };

test("voice greet: the four lines take turns; a line not kept has no voice yet, a kept one comes back whole", () => {
  const g = new GreetCache(dir(), "voice-a|model-a", LINES, log);
  assert.deepEqual([g.next(), g.next()].map((x) => x.text), ["喂 我在呢", "诶 接通啦"]);
  assert.equal(g.next().pcm, null);
  g.save("来啦来啦", Buffer.from([1, 2, 3, 4]));
  assert.deepEqual(g.next().text, "喂喂 听得到吗");
  const again = g.next();
  assert.equal(again.text, "喂 我在呢");
  g.save("喂 我在呢", Buffer.from([9, 9]));
  for (let i = 0; i < 3; i++) g.next();
  assert.deepEqual([...g.next().pcm!], [9, 9]);
});

test("voice greet: kept on disk for the next call (a new cache over the same folder), but another voice does not use it; a bad file is no voice", () => {
  const d = dir();
  new GreetCache(d, "voice-a|model-a", LINES, log).save("喂 我在呢", Buffer.from([5, 6]));
  assert.deepEqual([...new GreetCache(d, "voice-a|model-a", LINES, log).next().pcm!], [5, 6]);
  assert.equal(new GreetCache(d, "voice-b|model-a", LINES, log).next().pcm, null);
  assert.equal(new GreetCache(d, "voice-a|model-b", LINES, log).next().pcm, null);
  const c = new GreetCache(d, "voice-a|model-a", LINES, log);
  const [file] = readdirSync(d);
  writeFileSync(join(d, file!), Buffer.alloc(0));
  assert.equal(c.next().pcm, null, "an empty file is not a voice");
  c.save("喂 我在呢", Buffer.alloc(0));
  assert.equal(readdirSync(d).length, 1, "an empty voice is not kept");
});

test("voice greet: missing says which lines have no voice kept yet", () => {
  const g = new GreetCache(dir(), "voice-a|model-a", LINES, log);
  assert.deepEqual(g.missing(), LINES);
  g.save("诶 接通啦", Buffer.from([1]));
  g.save("来啦来啦", Buffer.alloc(0));
  assert.deepEqual(g.missing(), ["喂 我在呢", "来啦来啦", "喂喂 听得到吗"]);
});

// #0135: a call she makes opens with a line of its own set (「喂 是我」, not 「我在呢」); the two sets take turns apart, and the
// lines with no voice kept are both sets', so any quiet call tops up the outbound lines too (not only the calls she makes)
test("voice greet (#0135): the outbound lines take their own turns; missing() lists both sets, once each", () => {
  const OUT = ["喂 是我", "喂 在吗"];
  const g = new GreetCache(dir(), "voice-a|model-a", LINES, log, OUT);
  assert.deepEqual([g.next({ out: true }), g.next(), g.next({ out: true }), g.next({ out: true })].map((x) => x.text), ["喂 是我", "喂 我在呢", "喂 在吗", "喂 是我"]);
  assert.deepEqual(g.missing(), [...LINES, ...OUT]);
  g.save("喂 是我", Buffer.from([5, 6]));
  assert.deepEqual(g.missing(), [...LINES, "喂 在吗"]);
  assert.deepEqual([...g.next({ out: true }).pcm ?? []], [], "「喂 在吗」 not kept");
  assert.deepEqual([...g.next({ out: true }).pcm!], [5, 6]);
  const plain = new GreetCache(dir(), "voice-a|model-a", LINES, log);
  assert.equal(plain.next({ out: true }).text, "喂 我在呢", "no outbound set: the usual lines");
});

test("voice greet (#0137, review0137 C): a line marked as failed is marked for that day only", () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-greet-"));
  const g = new GreetCache(dir, "k", ["a"], { info: () => {}, warn: () => {} }, ["喂 是我"]);
  const day = new Date("2026-11-28T12:00:00Z"), next = new Date("2026-11-29T12:00:00Z");
  assert.equal(g.failedToday("喂 是我", day), false);
  g.markFailed("喂 是我", day);
  assert.equal(g.failedToday("喂 是我", day), true);
  assert.equal(g.failedToday("喂 是我", next), false, "tomorrow it is tried again");
  assert.equal(g.failedToday("喂 在吗", day), false, "another line is not marked");
  assert.deepEqual(g.missing(), ["a", "喂 是我"], "marking does not make it kept");
});
