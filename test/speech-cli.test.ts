// hh speech (#0099 step 1c): one line at a time (hh speech "话"), --poll, --hangup, or a call in the terminal (hh speech
// with nothing after it): each line said and answered, what main sends back said in a pause, /bye or the end of input
// hangs up. The control side asks the brain's phone line; with speech off it says so.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "../src/cli-parse.ts";
import { handle } from "../src/control.ts";
import { chat, formatReply } from "../src/speech/cli.ts";
import { flush, makeBrain } from "./helpers.ts";
import { B } from "../src/lang/index.ts";
import { speechCfg } from "../src/config.ts";
import { workerConfig } from "../src/voice/worker.ts";

const keyFile = (() => { const f = join(mkdtempSync(join(tmpdir(), "hh-speech-cli-")), "key"); writeFileSync(f, "k-test\n"); return f; })();

test("hh speech: a line, --poll, --hangup; nothing after it is the call in the terminal (handled by cli.ts, not a request)", () => {
  assert.deepEqual(parse(["speech", "喂", "你在干嘛"]), { cmd: "speech", action: "say", text: "喂 你在干嘛" });
  assert.deepEqual(parse(["speech", "--poll"]), { cmd: "speech", action: "poll" });
  assert.deepEqual(parse(["speech", "--hangup"]), { cmd: "speech", action: "hangup" });
});

test("control speech: says to the phone line and answers with its reply; speech off says so", async () => {
  const t = makeBrain({ speech: { enabled: true, keyFile } });
  const p = handle(t.brain, { cmd: "speech", action: "say", text: "喂" });
  for (let i = 0; i < 20 && !t.driver.sessions.some((s) => s.id === "speech" && s.sent.length); i++) await flush();
  await t.driver.latest("speech").play({ say: "在呢" });
  const r = await p as { text: string };
  assert.equal(r.text, "在呢");
  assert.equal(await handle(t.brain, { cmd: "speech", action: "poll" }), null, "nothing to say in a pause");
  assert.deepEqual(await handle(t.brain, { cmd: "speech", action: "hangup" }), { ok: true });
  const off = makeBrain();
  assert.deepEqual(await handle(off.brain, { cmd: "speech", action: "say", text: "喂" }), { text: "", tools: [], filtered: 0, error: "电话没开（speech.enabled）。" });
  await assert.rejects(handle(t.brain, { cmd: "speech", action: "say", text: "" }));
});

test("hh speech: a reply is printed as what was said, then how long the first word took, what it cost and what it did", () => {
  assert.equal(formatReply({ text: "好 我去弄", tools: ["hand_off"], filtered: 0, ttftMs: 1234, usd: 0.0112, filler: true }), "好 我去弄\n  （首字 1.2 秒 · $0.0112 · hand_off · 补的一句）");
  assert.equal(formatReply({ text: "在呢", tools: [], filtered: 2, ttftMs: 800, usd: 0.01 }), "在呢\n  （首字 0.8 秒 · $0.0100 · 滤掉 2 段）");
  assert.equal(formatReply({ text: "", tools: [], filtered: 0, error: "今天说话额度用完了。" }), "（没说成：今天说话额度用完了。）");
  assert.equal(formatReply({ text: "拜拜", tools: ["end_call"], filtered: 0, ended: true }), "拜拜\n  （end_call · 电话挂了）");
  assert.equal(formatReply(null), "");
});

/** Lines typed one after another (each waits for a nudge); what was printed; the requests made */
function terminal(typed: string[]) {
  const asked: Array<{ action: string; text?: string }> = [];
  const printed: string[] = [];
  let report: string | null = null;
  const ask = async (r: { cmd: "speech"; action: "say" | "poll" | "hangup"; text?: string }) => {
    asked.push({ action: r.action, ...(r.text ? { text: r.text } : {}) });
    if (r.action === "say") return { text: `回：${r.text}`, tools: [], filtered: 0, ...(r.text === "拜拜" ? { ended: true, tools: ["end_call"] } : {}) };
    if (r.action === "poll") { const x = report; report = null; return x ? { text: x, tools: [], filtered: 0 } : null; }
    return { ok: true };
  };
  async function* lines() { for (const l of typed) { await new Promise((r) => setTimeout(r, 15)); yield l; } }
  return { asked, printed, ask, lines, setReport: (s: string) => { report = s; } };
}

test("hh speech (the call): each line is said and answered in turn; a report from main is said in a pause", async () => {
  const io = terminal(["喂", "", "你在干嘛"]);
  io.setReport("诶 查到了 明天有雨");
  await chat({ lines: io.lines(), print: (s) => io.printed.push(s), ask: io.ask, pollMs: 5 });
  const says = io.asked.filter((a) => a.action === "say").map((a) => a.text);
  assert.deepEqual(says, ["喂", "你在干嘛"], "an empty line is not said");
  assert.ok(io.printed.some((p) => p.startsWith("回：喂")));
  assert.ok(io.printed.some((p) => p.includes("诶 查到了 明天有雨") && p.includes("插一句")), io.printed.join("|"));
  assert.equal(io.asked.at(-1)!.action, "hangup", "the end of input hangs up");
});

test("hh speech (the call): /bye hangs up at once; a line that ends the call ends the session too", async () => {
  const a = terminal(["喂", "/bye", "不该再说"]);
  await chat({ lines: a.lines(), print: (s) => a.printed.push(s), ask: a.ask, pollMs: 1000 });
  assert.deepEqual(a.asked.map((x) => x.action), ["poll", "say", "poll", "hangup"]);
  const b = terminal(["拜拜", "不该再说"]);
  await chat({ lines: b.lines(), print: (s) => b.printed.push(s), ask: b.ask, pollMs: 1000 });
  assert.deepEqual(b.asked.filter((x) => x.action === "say").map((x) => x.text), ["拜拜"]);
});

test("hh speech (the call): before and after each line it asks for reports, so what main sent back is said at once", async () => {
  const io = terminal(["喂", "还在吗"]);
  await chat({ lines: io.lines(), print: (s) => io.printed.push(s), ask: io.ask, pollMs: 60_000 });   // no timer polls in this test
  assert.deepEqual(io.asked.map((a) => a.action), ["poll", "say", "poll", "poll", "say", "poll", "hangup"]);
});

test("hh speech link: asks hhd for a one-time call link; with the voice interface off, it says how to turn it on (#0099 step 2)", async () => {
  assert.deepEqual(parse(["speech", "link"]), { cmd: "speech", action: "link" });
  const t = makeBrain({ speech: { enabled: true, keyFile } });
  const r = await handle(t.brain, { cmd: "speech", action: "link" });
  assert.equal(formatReply(r as string), B.speech.voiceOff);
});

test("speech.voice: off by default, on 8765; a partial setting keeps the rest; the Pipecat worker's turn settings (#0099 step 5)", () => {
  const v = speechCfg({ speech: { voice: { enabled: true, bargeWords: 3 } } } as never).voice;
  assert.equal(speechCfg({} as never).voice.enabled, false);
  assert.equal(v.enabled, true);
  assert.equal(v.port, 8765);
  assert.equal(v.fishModel, "drama-3");
  assert.equal(v.bargeWords, 3, "a partial setting");
  const d = speechCfg({} as never).voice;
  assert.equal(d.denoise, true, "RNNoise noise suppression on the call input is on by default (#0143)");
  assert.equal(d.vadStop, 0.2, "Pipecat's VAD stop; ForceEndpoint goes at it");
  assert.equal(d.turnWait, 0.3, "and the turn ends this much later (0.5 s after his last sound; lab 11-21: median end ≤ 600 ms)");
  assert.equal(d.bargeWords, 4, "while she speaks, four words of his are a barge-in (MinWordsUserTurnStartStrategy; #0142, was two)");
  assert.equal(d.holdMax, 1.6, "a line that reads unfinished waits up to 1.6 s from when he stopped (Lan 11-21)");
  assert.equal(d.turnMax, 2.0, "and any turn ends 2.0 s after his last sound");
  const w = workerConfig(d);
  for (const k of ["denoise", "vadStop", "turnWait", "holdMax", "turnMax", "bargeWords", "sttModel", "sttLanguage", "asr", "asrKeyFile", "asrModel", "fishVoice"]) assert.ok(k in w, k);
  for (const k of ["sttEarly", "sttShortWindow", "sttWindowMin", "barge", "asrEarly"]) assert.ok(!(k in w), `${k} is gone with the old worker`);
});

test("hh speech link --test: a one-time link for a test call (Lan 2026-11-21)", () => {
  assert.deepEqual(parse(["speech", "link", "--test"]), { cmd: "speech", action: "link", test: true });
});

test("hh speech link with anything but --test after it is a usage error, not a line said as the owner (review0099a)", () => {
  for (const argv of [["speech", "link", "-test"], ["speech", "link", "--test", "x"], ["speech", "link", "你好"]]) {
    assert.throws(() => parse(argv), /link/, argv.join(" "));
  }
});
