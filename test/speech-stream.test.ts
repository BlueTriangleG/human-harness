// The words as they come (#0099 step 2a): what the speech region says streams in pieces; ClauseStream gathers them into
// clauses (punctuation, or a space between two Chinese characters — Haiku pauses with spaces), passes each through the
// filter and hands it on, so the voice can start on the first clause. A clause shorter than 4 characters waits for the
// next unless the sentence ends. The rule anchored at the start applies only before the first clause handed on; line-head
// rules only at a line's head. What it hands on, put together, is what the whole-text filter keeps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ClauseStream } from "../src/speech/stream.ts";
import { speechFilter } from "../src/speech/filter.ts";
import "./names.ts";   // the reference pack (zh), as every test runs under

function run(deltas: string[], maxChars = 120) {
  const out: string[] = [];
  const s = new ClauseStream({ maxChars, emit: (t) => out.push(t) });
  for (const d of deltas) s.push(d);
  s.end();
  return { out, dropped: s.dropped };
}
const chars = (text: string) => Array.from(text);

test("speech stream: clauses are handed on as soon as they end; a very short one waits for the next", () => {
  assert.deepEqual(run(chars("好 我去查 查完告诉你")).out, ["好 我去查", "查完告诉你"]);
  assert.deepEqual(run(chars("嗯。在呢，你说吧")).out, ["嗯。", "在呢，你说吧"], "「在呢，」is three characters: it waits");
  assert.deepEqual(run(chars("我看一下，等会儿告诉你")).out, ["我看一下，", "等会儿告诉你"], "the comma stays with its clause");
});

test("speech stream: the first clause is handed on before the rest has come (that is the point)", () => {
  const out: string[] = [];
  const s = new ClauseStream({ maxChars: 120, emit: (t) => out.push(t) });
  for (const d of chars("好 我去查 查")) s.push(d);   // a space is a break once the next Chinese character is there
  assert.deepEqual(out, ["好 我去查"], "out before the reply is over");
  s.push("完告诉你");
  s.end();
  assert.deepEqual(out, ["好 我去查", "查完告诉你"]);
});

test("speech stream: the opening analysis goes only at the very start; links and tool names go wherever the pieces split", () => {
  assert.deepEqual(run(chars("这是一个语音电话场景，哎 怎么累成这样")).out, ["哎 怎么累成这样"]);
  assert.deepEqual(run(["好 我去弄 链接我发你 https://b2", "3.tv/x"]).out, ["好 我去弄", "链接我发你"]);
  assert.deepEqual(run(chars("我直接用 hand_off 交给后面去查。好 我去看看")).out, ["好 我去看看"]);
  assert.deepEqual(run(chars("好的，这是一个语音电话场景")).out, ["好的，这是一个语音电话场景"], "not at the start: read");
});

test("speech stream: what it hands on, put together, is what the whole-text filter keeps (every sentence that must read as it is)", () => {
  const keep = [
    "这是一个电话诈骗 你别信", "他说要来 所以我在等他", "七、八个人吧", "明天（周三）见", "你回复要快点", "我在看 The Last of Us",
    "用 ASP.NET 写的", "我的QQ是12345678", "这是一个好问题", "我工资15000", "明早7点", "第6集", "比分 3-1 那次赢得真爽",
    "用户在问能不能退款，你看呢", "（1）号线坐到底", "I think so too", "好 我先去查一下", "1.5倍速看的", "这局打了21:19 险胜",
  ];
  for (const s of keep) {
    const whole = speechFilter(s, { maxChars: 120 }).text.replace(/\s/g, "");
    const pieces = run(chars(s)).out.join("").replace(/\s/g, "");
    assert.equal(pieces, whole, s);
  }
});

test("speech stream: at most maxChars in all, cut at a clause; nothing after that is handed on", () => {
  const r = run(chars("今天挺好的。我刚把那个视频的封面换了。然后还看了半集番。"), 20);
  assert.deepEqual(r.out, ["今天挺好的。", "我刚把那个视频的封面换了。"]);
});

test("speech stream: what the filter dropped is kept for the log", () => {
  const r = run(chars("这是一个语音电话场景，嗯 https://x.com/a 好"));
  assert.ok(r.dropped.some((d) => d.includes("这是一个语音电话场景")), JSON.stringify(r.dropped));
  assert.ok(r.dropped.some((d) => d.includes("https://x.com/a")), JSON.stringify(r.dropped));
});

// ---- review0099a on 2a: what the whole-text filter cuts must not slip through because a clause split it ----

/** n pieces of random length 1–6 (seeded, so a failure repeats) */
function randomPieces(text: string, seed: number): string[] {
  const cs = Array.from(text);
  const out: string[] = [];
  let x = seed;
  for (let i = 0; i < cs.length;) { x = (x * 1103515245 + 12345) % 2147483648; const n = 1 + (x % 6); out.push(cs.slice(i, i + n).join("")); i += n; }
  return out;
}

test("speech stream: a tag, an inner aside, JSON and a tool name are held until they close, so they go as they do in the whole text", () => {
  for (const s of [
    "<thinking>他累了，我安慰他</thinking>好 我在",
    "嗯（内心：他累了，我得安慰他）没事",
    '好 {"what":"查天气，明天"} 我去弄',
    "我直接用 hand_off 交给 后面去查。好",
  ]) {
    const whole = speechFilter(s, { maxChars: 120 }).text.replace(/\s/g, "");
    for (const pieces of [chars(s), randomPieces(s, 7), randomPieces(s, 42), [s]]) {
      assert.equal(run(pieces).out.join("").replace(/\s/g, ""), whole, `${s} / ${JSON.stringify(pieces)}`);
    }
  }
});

test("speech stream: held text still comes out at the end of the turn when it never closes", () => {
  // what came before the tag is out at once; the rest waits, and at the end goes through the filter as one piece
  assert.deepEqual(run(chars("好 我去查，<thinking>没写完")).out, ["好 我去查，", "没写完"]);
});

// #0099 step 9: flush() hands on what is held now (a tool call is starting), short or without punctuation, and the
// stream goes on taking words
test("speech stream (step 9): flush hands on the held half-line at once, and the stream goes on", () => {
  const out: string[] = [];
  const s = new ClauseStream({ maxChars: 120, emit: (t) => out.push(t) });
  for (const d of chars("等我一下")) s.push(d);
  assert.deepEqual(out, [], "held: no break yet");
  s.flush();
  assert.deepEqual(out, ["等我一下"]);
  for (const d of chars("好了，查到了")) s.push(d);
  s.end();
  assert.deepEqual(out, ["等我一下", "好了，查到了"], "after it, the usual rules: 「好了，」 is short and waits for the next");
});

test("speech stream (step 9): flush does not let out an unclosed tag or aside — that still waits to close", () => {
  const out: string[] = [];
  const s = new ClauseStream({ maxChars: 120, emit: (t) => out.push(t) });
  for (const d of chars("等我<thinking>他要查天")) s.push(d);
  s.flush();
  assert.deepEqual(out, ["等我"], "the words before the tag go; the tag waits");
  for (const d of chars("气</thinking>好，查到了")) s.push(d);
  s.end();
  assert.ok(!out.join("").includes("thinking") && !out.join("").includes("他要查天气"), JSON.stringify(out));
  assert.ok(out.join("").includes("查到了"));
});

// #0140: a bracket block at the head may have a comma inside (「（电话里，一两句口语）」) — it is held to its close, so the
// pieces go as the whole text does, however the words stream in
test("speech stream (#0140): a bracket at the head with a comma in it goes whole, however it streams; only-brackets says nothing", () => {
  for (const s of ["（电话里，一两句口语） 嗯 我这边线接好了 你刚说 same 是说什么 我这头有点回声", "嗯（停顿，想了一下）我知道了", "那期（三只松鼠）我写完了"]) {
    const whole = speechFilter(s, { maxChars: 120 }).text.replace(/\s/g, "");
    for (const pieces of [chars(s), randomPieces(s, 7), randomPieces(s, 42), [s]]) {
      assert.equal(run(pieces).out.join("").replace(/\s/g, ""), whole, `${s} / ${JSON.stringify(pieces)}`);
    }
  }
  assert.equal(run(chars("（电话里，一两句口语） 嗯 我这边线接好了")).out.join(""), "嗯我这边线接好了");
  assert.deepEqual(run(chars("（电话里，一两句口语）")).out, []);
});

test("speech stream (#0140): an open bracket never closed is held only up to 40 characters, then the words go on", () => {
  const s = "好（" + "我想想".repeat(15) + "，再说";
  assert.ok(run(chars(s)).out.length > 1, "not held to the end of the turn");
});
