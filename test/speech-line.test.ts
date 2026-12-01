// The phone line inside HH (#0099 step 1b): what he says and what the speech region says go into central (main sees them,
// his line marked as already being answered), the filter runs before anything is recorded, end_call is let through only
// when he says he is going, a turn that only handed work over still says something, a hand-off wakes main (queued behind
// a busy turn, urgent ones interrupt after HOLD_MAX_MS, asleep ones are kept as a reminder), main's answer to voice is
// said in the call or, once the call is over, sent by WhatsApp, and a day's spend stops at the cap. The lines of the
// 30-line check (speech-30.md) are used where they are the case.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flush, makeBrain } from "./helpers.ts";
import type { TestBrain } from "./helpers.ts";
import type { Script } from "../src/kernel/fake.ts";
import type { SpeechReply } from "../src/speech/line.ts";
import { joinChunks, rolledBackNote, speechDriver, turnCost } from "../src/speech/line.ts";
import { speechCfg } from "../src/config.ts";
import { recallCentral } from "../src/memory/recall.ts";
import { kvGet } from "../src/store/db.ts";
import { B } from "../src/lang/index.ts";
import { SPEECH_DEFAULTS } from "../src/config.ts";
import type { FastClient } from "../src/kernel/fast.ts";
import type { KernelEvent, ToolDef } from "../src/kernel/types.ts";
import { z } from "zod";

const keyFile = (() => { const f = join(mkdtempSync(join(tmpdir(), "hh-speech-")), "key"); writeFileSync(f, "k-test\n"); return f; })();
const OWNER_WA = "+6155500010";

function phone(speech: Record<string, unknown> = {}): TestBrain {
  return makeBrain({ speech: { enabled: true, keyFile, model: "haiku", ...speech } });   // these were written for Haiku (prices, tier); step 3 made Sonnet the default
}

/** He says a line; the speech region's turn plays the script; the reply comes back */
async function line(t: TestBrain, heard: string, script: Script): Promise<SpeechReply> {
  const p = t.brain.speechLine()!.say(heard);
  const s = await sessionWith(t, "speech");
  await s.play(script);
  return p;
}

/** Waits for a session of that region to have a message it has not answered */
async function sessionWith(t: TestBrain, id: string) {
  for (let i = 0; i < 50; i++) {
    const s = t.driver.sessions.filter((x) => x.id === id && !x.closed).at(-1);
    if (s && s.sent.length && !s.busy && (s as unknown as { answered: number }).answered < s.sent.length) return s;
    await flush();
  }
  throw new Error(`no pending message for ${id}`);
}

const rows = (t: TestBrain) => t.brain.central.since(0);

/** main's session once a wake has reached it (a wake gets its context ready first, a few ticks) */
async function mainWith(t: TestBrain, n: number) {
  for (let i = 0; i < 50; i++) {
    const s = t.driver.sessions.filter((x) => x.id === "main").at(-1);
    if (s && s.sent.length >= n) return s;
    await flush();
  }
  throw new Error(`main never got message ${n}`);
}

test("speech line: his line and what it says go into central; main's next look shows his line as already being answered", async () => {
  const t = phone();
  const r = await line(t, "喂 你在干嘛呢", { say: "在剪片子呢" });
  assert.equal(r.text, "在剪片子呢");
  const input = rows(t).find((e) => e.kind === "input" && e.text === "喂 你在干嘛呢")!;
  assert.ok(input, "his line is recorded");
  const say = rows(t).find((e) => e.src === "speech" && e.kind === "say")!;
  assert.equal(say.text, "在剪片子呢");
  assert.ok(say.seq > input.seq);
  t.brain.wakeRegion("main", "看看");
  const seen = t.driver.latest("main").sent.at(-1)!.text;
  assert.match(seen, /ada（电话，已经在接）：「喂 你在干嘛呢」/);
  assert.match(seen, /记下：（电话里跟 ada 说）在剪片子呢/);
});

test("speech line: its own analysis at the start is never recorded or returned; the log says what was dropped", async () => {
  const t = phone();
  const r = await line(t, "今天累死了", { say: "这是一个语音电话场景，哎 怎么累成这样 https://x.com/a" });
  assert.equal(r.text, "哎 怎么累成这样");
  assert.equal(r.filtered, 2);
  assert.ok(!rows(t).some((e) => /场景|https/.test(e.text)), "nothing of it in central");
  const log = t.logs.find((l) => l.msg === "speech turn")!;
  assert.equal(log.filtered, r.filtered);
});

for (const heard of ["今天累死了", "我有点困但是不想睡", "等一下 我去拿个外卖", "算了不说这个了", "你先忙吧"]) {
  test(`speech line: end_call is not let through on 「${heard}」 (speech-30 trap)`, async () => {
    const t = phone();
    const r = await line(t, heard, { tool: { name: "end_call", args: {} }, say: "嗯" });
    assert.equal(r.ended, undefined);
    const again = await line(t, "还在吗", { say: "在" });
    assert.equal(again.text, "在");
    assert.ok(!rows(t).some((e) => e.kind === "note" && /打了 \d+ 分钟电话/.test(e.text)), "no call note: the call is still on");
  });
}

test("speech line: 「嗯那先这样 拜拜」 lets end_call through; the call is over and a note says how long", async () => {
  const t = phone();
  await line(t, "喂", { say: "喂" });
  const r = await line(t, "嗯那先这样 拜拜", { say: "拜拜", tool: { name: "end_call", args: {} } });
  assert.equal(r.ended, true);
  assert.ok(rows(t).some((e) => e.kind === "note" && /打了 1 分钟电话，说了 2 句/.test(e.text)));
});

test("speech line: a turn that only handed work over says a short word, recorded as said (speech-30 #17)", async () => {
  const t = phone();
  const r = await line(t, "帮我查一下明天墨尔本会不会下雨", { tool: { name: "hand_off", args: { what: "查明天墨尔本会不会下雨", urgent: true } } });
  assert.equal(r.filler, true);
  assert.equal(r.text, "好 我去弄");
  assert.ok(rows(t).some((e) => e.src === "speech" && e.kind === "say" && e.text === "好 我去弄" && e.meta?.filler === true));
});

test("speech line: a hand-off wakes main at once when it is free, saying where to send the result", async () => {
  const t = phone();
  await line(t, "帮我查一下明天墨尔本会不会下雨", { tool: { name: "hand_off", args: { what: "查明天墨尔本会不会下雨" } }, say: "好 我去看看" });
  const woke = (await mainWith(t, 1)).sent.at(-1)!.text;
  assert.match(woke, /\[电话\] ada在电话里让我做：查明天墨尔本会不会下雨/);
  assert.match(woke, /channel 写 voice/);
  assert.ok(rows(t).some((e) => e.kind === "note" && e.meta?.handoff === true), "every region sees the hand-off");
});

test("speech line: main busy — a hand-off waits for the turn (no interrupt); an urgent one interrupts after 20 s", async () => {
  const t = phone();
  t.brain.wakeRegion("main", "在想事");
  const main = await mainWith(t, 1);
  main.busy = true;
  await line(t, "有空帮我看看那个", { tool: { name: "hand_off", args: { what: "看看那个" } }, say: "行" });
  t.clock.advance(21_000); await flush();
  assert.equal(main.interrupted, 0, "not urgent: no interrupt");
  assert.equal(main.sent.length, 1, "held behind the turn");
  main.busy = false;
  await main.play({ say: "NO_REPLY" });
  assert.match((await mainWith(t, 2)).sent.at(-1)!.text, /看看那个/, "woken after the turn");

  const u = phone();
  u.brain.wakeRegion("main", "在想事");
  const m2 = await mainWith(u, 1);
  m2.busy = true;
  await line(u, "帮我查天气 我等着", { tool: { name: "hand_off", args: { what: "查天气", urgent: true } }, say: "好" });
  u.clock.advance(21_000); await flush(); await flush();
  assert.equal(m2.interrupted, 1, "urgent: interrupted after HOLD_MAX_MS");
});

test("speech line: main asleep — the hand-off is kept as a reminder, and the line says so", async () => {
  const t = phone();
  (t.brain as unknown as { alertness: string }).alertness = "asleep";
  await line(t, "帮我定个明早八点的提醒", { tool: { name: "hand_off", args: { what: "明早八点提醒" } }, say: "好" });
  const kept = t.brain.listSchedule().filter((x) => x.kind === "remind");
  assert.equal(kept.length, 1);
  assert.match(kept[0]!.text, /明早八点提醒/);
  const result = rows(t).find((e) => e.src === "speech" && e.kind === "result")!;
  assert.match(result.text, /叫不醒/);
});

test("speech line: main's message to voice is said in the call; once the call is over it goes to the owner by WhatsApp", async () => {
  const t = phone();
  await line(t, "帮我查天气", { tool: { name: "hand_off", args: { what: "查天气" } } });
  const main = await mainWith(t, 1);
  await main.play({ tool: { name: "message", args: { channel: "voice", target: "ada", message: "明天墨尔本有雨" } }, say: "NO_REPLY" });
  await flush(); await flush();
  assert.match(rows(t).filter((e) => e.src === "main" && e.kind === "result").at(-1)!.text, /电话通着/);
  const p = t.brain.speechLine()!.poll();
  const s = await sessionWith(t, "speech");
  assert.match(s.sent.at(-1)!.text, /明天墨尔本有雨/);
  await s.play({ say: "诶 查到了 明天有雨" });
  assert.equal((await p)!.text, "诶 查到了 明天有雨");

  await t.brain.speechLine()!.hangup("owner");
  t.brain.wakeRegion("main", "再说一件");
  await (await mainWith(t, 2)).play({ tool: { name: "message", args: { channel: "voice", target: "ada", message: "提醒定好了" } }, say: "NO_REPLY" });
  await flush(); await flush();
  const out = rows(t).filter((e) => e.src === "main" && e.kind === "result").at(-1)!.text;
  assert.match(out, /挂了，改发了 WhatsApp/);
  assert.match(out, new RegExp(`whatsapp[\\s\\S]*\\${OWNER_WA}|\\${OWNER_WA}[\\s\\S]*whatsapp`, "i"));
});

test("speech line: the day's spend stops at the cap; the turn's usage and cost are in its log line", async () => {
  const t = phone({ dailyUsdCap: 0.01 });
  const total = { calls: 1, input: 100, cacheRead: 200_000, cacheWrite: 0, output: 40 };   // 0.00005 + 0.01 + 0.0001 = $0.01015 on Haiku
  const r = await line(t, "喂", { say: "喂", total });
  assert.equal(r.usd, 0.01015);
  const log = t.logs.find((l) => l.msg === "speech turn")!;
  assert.equal(log.cacheRead, 200_000);
  assert.equal(log.priced, "listed");
  assert.ok(typeof log.tailTokens === "number", "the first turn says how big the tail was");
  const capped = await t.brain.speechLine()!.say("还在吗");
  assert.deepEqual([capped.text, capped.ended], [B.speech.capLine, true], "the cap's line is said and the call ends");
  assert.ok(t.logs.some((l) => l.msg === "speech: daily cap reached"));
});

test("speech line: no key, or speech off — nothing is woken and the reply says why", async () => {
  const t = phone({ keyFile: join(tmpdir(), "hh-no-such-key") });
  assert.equal((await t.brain.speechLine()!.say("喂")).error, "没配 key（speech.keyFile 读不到）。");
  const off = makeBrain();
  assert.equal(off.brain.speechLine(), null, "speech off: no line (hh speech says it is off)");
  assert.equal(off.driver.sessions.filter((s) => s.id === "speech").length, 0);
});

test("speech line: a turn that fails after it began to speak leaves nothing said in central (the kernel rolled it back)", async () => {
  const t = phone();
  const p = t.brain.speechLine()!.say("喂");
  const s = await sessionWith(t, "speech");
  s.emitRaw({ type: "say", text: "说到一半" });
  s.emitRaw({ type: "turn-end", ok: false, error: "api_error:529", usage: { contextTokens: 0, cacheRead: 0, cacheWrite: 0, output: 0 } });
  const r = await p;
  assert.equal(r.text, B.speech.stuckLine, "step 3 (Lan 11-21): a failed turn with nothing said says it is stuck, not silence; the rolled-back words stay out");
  assert.match(r.error ?? "", /api_error:529/);
  assert.deepEqual(rows(t).filter((e) => e.src === "speech" && e.kind === "say").map((e) => e.text), [B.speech.stuckLine], "only the stuck line: the rolled-back words are not recorded");
});

test("speech line: a turn the kernel never ends is given up after two minutes and interrupted; the line goes on", async () => {
  const t = phone({ firstWordMs: 600_000 });   // the first-word limit out of the way: the two-minute backstop
  const p = t.brain.speechLine()!.say("喂");
  const s = await sessionWith(t, "speech");
  s.busy = true;   // stuck in the kernel; the interrupt ends it
  t.clock.advance(120_000);
  const r = await p;
  assert.match(r.error ?? "", /no-answer/);
  assert.equal(s.interrupted, 1);
  const again = await line(t, "还在吗", { say: "在" });
  assert.equal(again.text, "在");
});

test("speech line: when the session was replaced while a turn hung, the next line counts from the new session", async () => {
  const t = phone({ firstWordMs: 600_000 });   // the first-word limit out of the way: the two-minute backstop
  const p = t.brain.speechLine()!.say("喂");
  await sessionWith(t, "speech");
  await (t.brain as unknown as { region(id: string): { rotate(): Promise<void> } }).region("speech").rotate();   // e.g. a page turn
  t.clock.advance(120_000);
  assert.match((await p).error ?? "", /no-answer/);
  const again = await line(t, "还在吗", { say: "在" });
  assert.equal(again.text, "在");
});

test("speech line: its kernel says, in front of the next line, what a rolled-back turn had already handed off", async () => {
  const bodies: Array<{ messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }> }> = [];
  const replies: Array<unknown> = [
    { content: [{ type: "tool_use", id: "r1", name: "recall", input: { args: ["search", "雨"] } }, { type: "tool_use", id: "h1", name: "hand_off", input: { what: "查明天墨尔本会不会下雨" } }] },
    new Error("overloaded"),
    { content: [{ type: "text", text: "在" }] },
  ];
  const client = { messages: { stream(body: unknown) {
    bodies.push(JSON.parse(JSON.stringify(body)));
    const r = replies.shift();
    if (r instanceof Error) throw r;
    const m = { id: "m", type: "message", role: "assistant", model: "x", content: (r as { content: unknown[] }).content, stop_reason: (r as { content: Array<{ type: string }> }).content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn", stop_details: null, stop_sequence: null, usage: { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } };
    return Object.assign((async function* () { yield { type: "message_start", message: { ...m, content: [] } }; })(), { finalMessage: async () => m });
  } } } as unknown as FastClient;
  const handed: unknown[] = [];
  const driver = speechDriver(() => ({ ...SPEECH_DEFAULTS, enabled: true, keyFile }), () => client);
  const events: KernelEvent[] = [];
  const tools: ToolDef[] = [
    { name: "recall", description: "r", shape: { args: z.array(z.string()) }, handler: async () => "记得" },
    { name: "hand_off", description: "h", shape: { what: z.string() }, handler: async (a) => { handed.push(a); return "交过去了"; } },
  ];
  const s = driver.open({ id: "speech", model: "claude-haiku-5-5", systemAppend: "P", cwd: "/", permissionMode: "default", tools, builtinTools: [], hooks: { afterTool: () => undefined, beforeTool: () => undefined }, onEvent: (e) => { events.push(e); } });
  const turnEnds = async (n: number) => { for (let i = 0; i < 100 && events.filter((e) => e.type === "turn-end").length < n; i++) await new Promise((r) => setTimeout(r, 2)); };
  s.send("查一下明天会不会下雨");
  await turnEnds(1);
  s.send("好了吗");
  await turnEnds(2);
  assert.equal(handed.length, 1, "handed off once, for real");
  const last = bodies.at(-1)!.messages.at(-1)!;
  assert.deepEqual(last.content.map((b) => b.text), ["查一下明天会不会下雨", "（刚才已经交出去了，不用再递：查明天墨尔本会不会下雨）", "好了吗"]);
});

test("speech line: a hand-off whose handler failed is not said as handed off", () => {
  const note = rolledBackNote([{ name: "hand_off", input: { what: "查天气" }, result: "broke", isError: true }, { name: "recall", input: {}, result: "记得", isError: false }]);
  assert.equal(note, undefined);
  assert.equal(rolledBackNote([{ name: "hand_off", input: { what: "查天气" }, result: "交过去了", isError: false }]), "（刚才已经交出去了，不用再递：查天气）");
});

// ---- review0099a round 4: a turn given up must not leak into the next one ----

test("speech line: a turn given up after two minutes is interrupted (the kernel ends it)", async () => {
  const t = phone({ firstWordMs: 600_000 });   // the first-word limit out of the way: the two-minute backstop
  const p = t.brain.speechLine()!.say("喂");
  const s = await sessionWith(t, "speech");
  s.busy = true;
  t.clock.advance(120_000);
  await p;
  assert.equal(s.interrupted, 1, "giving up interrupts the speech session");
});

test("speech line: a given-up turn whose kernel answers late anyway: its words never reach the next turn or central", async () => {
  const t = phone({ firstWordMs: 600_000 });   // the first-word limit out of the way: the two-minute backstop
  const p = t.brain.speechLine()!.say("喂");
  const s = await sessionWith(t, "speech");
  t.clock.advance(120_000);   // not busy: the interrupt does nothing, the old turn goes on
  assert.match((await p).error ?? "", /no-answer/);
  const p2 = t.brain.speechLine()!.say("还在吗");
  await flush(); await flush();
  s.emitRaw({ type: "say", text: "这是一个语音电话场景，旧的那句 https://x.com/a" });
  s.emitRaw({ type: "turn-end", ok: true, usage: { contextTokens: 0, cacheRead: 0, cacheWrite: 0, output: 0 } });
  await flush(); await flush();
  await s.play({ say: "这是一个语音电话场景，在的 https://x.com/b" });
  const r2 = await p2;
  assert.equal(r2.text, "在的", "the second line's own reply, filtered");
  const said = rows(t).filter((e) => e.src === "speech" && e.kind === "say").map((e) => e.text);
  assert.deepEqual(said, [B.speech.stuckLine, "在的"], "nothing of the given-up turn but the stuck line (step 3), nothing unfiltered");
});

test("speech line: words the kernel says outside any turn of the line are filtered too", async () => {
  const t = phone();
  await line(t, "喂", { say: "在" });
  const s = t.driver.latest("speech");
  s.emitRaw({ type: "say", text: "这是一个语音电话场景，嗯 https://x.com/c" });
  const said = rows(t).filter((e) => e.src === "speech" && e.kind === "say").map((e) => e.text);
  assert.ok(!said.some((x) => /场景|https/.test(x)), JSON.stringify(said));
});

// ---- Lan after review0099a round 5: no promise guessing; when the call ends, main looks over it once ----

const CALL_ENDED = /\[电话\] 电话刚挂，看一下这通里我有没有答应了却没递出去的事/;
const callEndedWakes = (t: TestBrain) => t.driver.sessions.filter((s) => s.id === "main").flatMap((s) => s.sent).filter((m) => CALL_ENDED.test(m.text)).length;

test("speech line: when the call ends, main is woken once to look over it (even a call of chat only); hanging up again does not wake it again", async () => {
  const t = phone();
  await line(t, "喂", { say: "喂 在呢" });
  await line(t, "嗯那先这样 拜拜", { say: "拜拜", tool: { name: "end_call", args: {} } });
  await mainWith(t, 1);
  assert.equal(callEndedWakes(t), 1);
  await t.brain.speechLine()!.hangup("owner");
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(callEndedWakes(t), 1, "only once");
});

test("speech line: main busy when the call ends — the look-over waits for its turn, no interrupt", async () => {
  const t = phone();
  t.brain.wakeRegion("main", "在想事");
  const main = await mainWith(t, 1);
  main.busy = true;
  await line(t, "喂", { say: "在" });
  await t.brain.speechLine()!.hangup("owner");
  t.clock.advance(21_000); await flush();
  assert.equal(main.interrupted, 0);
  assert.equal(callEndedWakes(t), 0, "held behind the turn");
  main.busy = false;
  await main.play({ say: "NO_REPLY" });
  await mainWith(t, 2);
  assert.equal(callEndedWakes(t), 1);
});

test("speech line: a call hung up for being left alone also wakes main to look it over", async () => {
  const t = phone();
  await line(t, "喂", { say: "在" });
  t.clock.advance(10 * 60_000);
  for (let i = 0; i < 10; i++) await flush();
  await mainWith(t, 1);
  assert.equal(callEndedWakes(t), 1);
});

// ---- step 2a: the line in pieces, for a voice (onChunk), and cut short (interrupt) ----

const END_OK = { type: "turn-end" as const, ok: true, usage: { contextTokens: 0, cacheRead: 0, cacheWrite: 0, output: 0 } };

/** A line said with onChunk; the kernel's events are played by hand */
async function streamed(t: TestBrain, heard: string) {
  const chunks: Array<{ id: number; text: string }> = [];
  const p = t.brain.speechLine()!.say(heard, { onChunk: (c) => chunks.push(c) });
  const s = await sessionWith(t, "speech");
  return { p, s, chunks };
}

test("speech line (voice): the reply is handed on clause by clause as it streams; central gets what was handed on", async () => {
  const t = phone();
  const { p, s, chunks } = await streamed(t, "查天气");
  for (const c of Array.from("好 我去查 查")) s.emitRaw({ type: "say-part", text: c });
  assert.deepEqual(chunks.map((c) => c.text), ["好 我去查"], "the first clause is out before the reply is over");
  for (const c of Array.from("完告诉你")) s.emitRaw({ type: "say-part", text: c });
  s.emitRaw({ type: "say", text: "好 我去查 查完告诉你" });
  s.emitRaw(END_OK);
  const r = await p;
  assert.deepEqual(chunks.map((c) => c.text), ["好 我去查", "查完告诉你"]);
  assert.ok(chunks[1]!.id > chunks[0]!.id);
  assert.equal(r.text, "好 我去查 查完告诉你");
  assert.deepEqual(r.chunks?.map((c) => c.text), ["好 我去查", "查完告诉你"]);
  assert.deepEqual(rows(t).filter((e) => e.src === "speech" && e.kind === "say").map((e) => e.text), ["好 我去查 查完告诉你"]);
});

test("speech line (voice): a turn that only handed work over hands on its short word too", async () => {
  const t = phone();
  const chunks: Array<{ id: number; text: string }> = [];
  const p = t.brain.speechLine()!.say("帮我查天气", { onChunk: (c) => chunks.push(c) });
  await (await sessionWith(t, "speech")).play({ tool: { name: "hand_off", args: { what: "查天气" } } });
  const r = await p;
  assert.deepEqual(chunks.map((c) => c.text), ["好 我去弄"]);
  assert.equal(r.filler, true);
});

test("speech line (voice): a turn that fails after it began to speak keeps what was said, and the next line is told where it broke off", async () => {
  const t = phone();
  const { p, s } = await streamed(t, "查天气");
  for (const c of Array.from("好 我去查 查")) s.emitRaw({ type: "say-part", text: c });
  s.emitRaw({ type: "turn-end", ok: false, error: "api_error:529", usage: { contextTokens: 0, cacheRead: 0, cacheWrite: 0, output: 0 } });
  const r = await p;
  assert.equal(r.text, "好 我去查");
  const said = rows(t).filter((e) => e.src === "speech" && e.kind === "say");
  assert.deepEqual(said.map((e) => [e.text, e.meta?.partial]), [["好 我去查", true]]);
  await line(t, "还在吗", { say: "在" });
  assert.match(s.sent.at(-1)!.text, /（刚才你说到「好 我去查」就断了）/);
});

test("speech line (voice): cut short while it is still speaking — the kernel is interrupted, only what was played is kept", async () => {
  const t = phone();
  const { p, s, chunks } = await streamed(t, "讲个故事");
  for (const c of Array.from("从前有座山，山里有座庙，庙里有个老和尚")) s.emitRaw({ type: "say-part", text: c });
  assert.deepEqual(chunks.map((c) => c.text), ["从前有座山，", "山里有座庙，"]);
  s.busy = true;
  const said = t.brain.speechLine()!.interrupt(chunks[0]!.id);
  assert.equal(said, "从前有座山，");
  const r = await p;
  assert.equal(s.interrupted, 1);
  assert.equal(r.interrupted, true);
  assert.equal(r.error, undefined, "being cut short is not an error");
  assert.deepEqual(rows(t).filter((e) => e.src === "speech" && e.kind === "say").map((e) => [e.text, e.meta?.cut]), [["从前有座山，", true]]);
  await line(t, "等一下", { say: "嗯" });
  assert.match(s.sent.at(-1)!.text, /（刚才你说到「从前有座山，」就被他打断了）/);
});

test("speech line (voice): cut short after the words were all out but not all played — central is told what was really heard", async () => {
  const t = phone();
  const { p, s, chunks } = await streamed(t, "讲个故事");
  for (const c of Array.from("从前有座山，山里有座庙。")) s.emitRaw({ type: "say-part", text: c });
  s.emitRaw({ type: "say", text: "从前有座山，山里有座庙。" });
  s.emitRaw(END_OK);
  await p;
  assert.equal(t.brain.speechLine()!.interrupt(chunks[0]!.id), "从前有座山，");
  assert.ok(rows(t).some((e) => e.kind === "note" && e.meta?.cut === true && /只念到「从前有座山，」/.test(e.text)));
  await line(t, "等一下", { say: "嗯" });
  assert.match(s.sent.at(-1)!.text, /就被他打断了/);
});

test("speech line (voice): what is handed on to the voice is counted at Fish's price into the day's spend", async () => {
  const t = phone({ fishUsdPerMByte: 50 });
  const { p, s } = await streamed(t, "查天气");
  for (const c of Array.from("好 我去查 查完告诉你")) s.emitRaw({ type: "say-part", text: c });
  s.emitRaw({ type: "say", text: "好 我去查 查完告诉你" });
  s.emitRaw(END_OK);
  const r = await p;
  const bytes = Buffer.byteLength("好 我去查") + Buffer.byteLength("查完告诉你");
  assert.equal(r.usd, Math.round((bytes * 50) / 1e6 * 1e5) / 1e5);
  const log = t.logs.find((l) => l.msg === "speech turn")!;
  assert.equal(log.fishBytes, bytes);
});

test("speech line: a day's call minutes stop at speech.dailyCallMinutes: the line says so out loud and the call is hung up", async () => {
  const t = phone({ dailyCallMinutes: 1 });
  await line(t, "喂", { say: "在" });
  t.clock.advance(61_000);
  const chunks: string[] = [];
  const r = await t.brain.speechLine()!.say("还在吗", { onChunk: (c) => chunks.push(c.text) });
  assert.deepEqual([r.text, r.ended, chunks], [B.speech.minutesLine, true, [B.speech.minutesLine]], "said, not a silent error");
  assert.equal(t.brain.speechLine()!.inCall, false);
  assert.ok(t.logs.some((l) => l.msg === "speech: daily minutes reached"));
  assert.ok(t.logs.some((l) => l.msg === "speech call end" && l.why === "minutes"));
  const again = await t.brain.speechLine()!.say("喂");
  assert.equal(again.text, B.speech.minutesLine, "the minutes of the call that ended count");
});

// ---- review0099a on 2a ----

test("speech line: pieces put together keep the space after English punctuation, none after Chinese", () => {
  assert.equal(joinChunks(["Let me think.", "Sure."]), "Let me think. Sure.");
  assert.equal(joinChunks(["Sure,", "I'll check."]), "Sure, I'll check.");
  assert.equal(joinChunks(["在呢，", "你说吧"]), "在呢，你说吧");
  assert.equal(joinChunks(["好 我去查", "查完告诉你"]), "好 我去查 查完告诉你");
});

test("speech line: a call over midnight puts its minutes into each day; today's cap counts only today's part", async () => {
  const day0 = Date.UTC(2026, 9, 29, 23, 40);   // the test brain's day is UTC
  const t = makeBrain({ speech: { enabled: true, keyFile, dailyCallMinutes: 30 } }, day0);
  await line(t, "喂", { say: "在" });
  t.clock.advance(25 * 60_000);   // 00:05: 20 minutes yesterday, 5 today
  const r = await line(t, "还在吗", { say: "在" });
  assert.equal(r.error, undefined, "only today's 5 minutes count against today's 30");
  await t.brain.speechLine()!.hangup("owner");
  const book = JSON.parse(kvGet(t.db, "speechSpend") ?? "{}") as Record<string, { minutes: number }>;
  assert.equal(Math.round(book["2026-10-29"]!.minutes), 20);
  assert.equal(Math.round(book["2026-10-30"]!.minutes), 5);
});

// ---- review0099a on 2b ----

test("speech line: a given-up turn's late end still puts its Haiku spend into the day's ledger", async () => {
  const t = phone({ firstWordMs: 600_000 });   // the first-word limit out of the way: the two-minute backstop
  const p = t.brain.speechLine()!.say("喂");
  const s = await sessionWith(t, "speech");
  t.clock.advance(120_000);
  assert.match((await p).error ?? "", /no-answer/);
  const spent = () => Object.values(JSON.parse(kvGet(t.db, "speechSpend") ?? "{}") as Record<string, { usd: number }>).reduce((n, d) => n + d.usd, 0);
  const before = spent();
  const total = { calls: 1, input: 1_000, cacheRead: 0, cacheWrite: 0, output: 200 };
  s.emitRaw({ type: "turn-end", ok: true, usage: { contextTokens: 0, cacheRead: 0, cacheWrite: 0, output: 200 }, total });
  await flush(); await flush();
  const cfg = speechCfg(t.brain.cfg);
  const want = turnCost(cfg.prices[t.brain.cfg.models.haiku] ?? cfg.prices[cfg.fallbackModel]!, total);
  assert.ok(want > 0);
  assert.ok(Math.abs(spent() - before - want) < 1e-9, `late spend recorded: ${spent() - before} vs ${want}`);
});

test("speech line: cutting the turn short ends it at once, so a hangup behind it does not wait for the kernel", async () => {
  const t = phone();
  const l = t.brain.speechLine()!;
  const p = l.say("讲个长故事", { onChunk: () => {} });
  await sessionWith(t, "speech");
  let hung = false;
  l.cutTurn();
  const h = l.hangup("owner").then(() => { hung = true; });
  for (let i = 0; i < 10 && !hung; i++) await flush();
  assert.ok(hung, "hung up without the kernel answering and without the 2-minute give-up");
  assert.equal((await p).interrupted, true);
  await h;
  assert.equal(l.inCall, false);
});

// ---- Lan 2026-11-21: a test call is marked a test in central; it is not the owner calling ----

async function testLine(t: TestBrain, heard: string, script: Script): Promise<SpeechReply> {
  const p = t.brain.speechLine()!.say(heard, { test: true });
  const s = await sessionWith(t, "speech");
  await s.play(script);
  return p;
}

test("speech line: a test call is recorded as a test, not as the owner; hanging it up does not wake main", async () => {
  const t = phone();
  await testLine(t, "喂，这是测试电话", { say: "在" });
  const input = rows(t).find((e) => e.kind === "input" && e.text === "喂，这是测试电话")!;
  assert.equal(input.meta?.test, true);
  assert.notEqual(input.meta?.from, "ada", "not from the owner");
  await t.brain.speechLine()!.hangup("owner");
  for (let i = 0; i < 10; i++) await flush();
  const note = rows(t).filter((e) => e.kind === "note").at(-1)!;
  assert.match(note.text, /测试/);
  assert.doesNotMatch(note.text, /跟ada打了/);
  assert.equal(callEndedWakes(t), 0, "main is not asked to look the test call over");
});

test("speech line: in a test call a hand-off does not reach main, and main's reports are not taken into it", async () => {
  const t = phone();
  const r = await testLine(t, "帮我查一下天气", { tool: { name: "hand_off", args: { what: "查天气", urgent: true } }, say: "好" });
  assert.equal(r.text, "好");
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(t.driver.sessions.filter((s) => s.id === "main").flatMap((s) => s.sent).filter((m) => /查天气/.test(m.text)).length, 0, "main never woken with it");
  assert.equal(t.brain.speechLine()!.deliver("报告"), false, "a report for the owner goes the usual way, not into a test call");
});

test("speech line: the call after a test call is the owner's again", async () => {
  const t = phone();
  await testLine(t, "测试", { say: "在" });
  await t.brain.speechLine()!.hangup("owner");
  await line(t, "喂", { say: "在" });
  const input = rows(t).filter((e) => e.kind === "input" && e.text === "喂").at(-1)!;
  assert.equal(input.meta?.from, "ada");
  assert.equal(input.meta?.test, undefined);
});

test("speech line: a test line into an owner's call still open ends that call and opens a test one (review0099a on eaa617ce)", async () => {
  const t = phone();
  await line(t, "喂 我是命令行", { say: "在" });
  await testLine(t, "这是测试的话", { say: "嗯" });
  const input = rows(t).find((e) => e.kind === "input" && e.text === "这是测试的话")!;
  assert.equal(input.meta?.test, true);
  assert.equal(callEndedWakes(t), 1, "the owner's call ended: main looks it over once");
  await t.brain.speechLine()!.hangup("owner");
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(callEndedWakes(t), 1, "the test call does not add one");
  await line(t, "又是我", { say: "在" });
  assert.equal(rows(t).find((e) => e.kind === "input" && e.text === "又是我")!.meta?.from, "ada", "and back the other way");
});

test("speech line (A, #0099 step 4): what she says, thinks and does on the phone is hers — only the channel is marked (Lan 11-21)", async () => {
  const t = phone();
  await line(t, "帮我查一下明天墨尔本会不会下雨", { think: "他要天气", tool: { name: "hand_off", args: { what: "查明天墨尔本会不会下雨" } }, say: "好 我去看看" });
  await t.brain.speechLine()!.hangup("owner");
  t.brain.wakeRegion("main", "看看");
  await flush();
  const seen = t.driver.sessions.filter((x) => x.id === "main").flatMap((x) => x.sent.map((m) => m.text)).join("\n");
  assert.match(seen, /ada（电话，已经在接）：「帮我查一下明天墨尔本会不会下雨」/);
  assert.match(seen, /记下：（电话里跟 ada 说）好 我去看看/, "said on the phone reads like a message sent to him");
  assert.match(seen, /（ada在电话里让我做：查明天墨尔本会不会下雨）/);
  assert.match(seen, /记下：（跟ada打了 \d+ 分钟电话，说了 1 句）/);
  assert.doesNotMatch(seen, /电话里说|电话里想|电话里做了|电话里记下|电话里得到结果/, "no 'on the phone' speaker label left");
  assert.equal(t.brain.labelOf("speech"), "", "the night's organizer and recall label it as herself");
});

test("speech line (A): with the phone off, the speech region is the old casual one, label and all", () => {
  const t = makeBrain({});
  assert.equal(t.brain.labelOf("speech"), B.specs.speechLabel);
});

test("speech line (A): cut before a word of it was played — central says none of it was heard, not 「只念到「」」", async () => {
  const t = phone();
  const { p, s } = await streamed(t, "讲个故事");
  for (const c of Array.from("从前有座山，山里有座庙。")) s.emitRaw({ type: "say-part", text: c });
  s.emitRaw({ type: "say", text: "从前有座山，山里有座庙。" });
  s.emitRaw(END_OK);
  await p;
  assert.equal(t.brain.speechLine()!.interrupt(-1), "");
  const cut = rows(t).filter((e) => e.kind === "note" && e.meta?.cut === true);
  assert.deepEqual(cut.map((e) => e.text), [B.speech.cutNone]);
  assert.ok(!rows(t).some((e) => /只念到「」/.test(e.text)));
});

test("speech line (A, review0099a): recall and the night's recall say what was said on the phone the same way — 「记：（电话里跟 X 说）」, not 「我说」", async () => {
  const t = phone();
  await line(t, "明早提醒我开会", { say: "好，明早提醒你。" });
  const found = recallCentral(t.db, ["search", "明早提醒你"], t.brain.recallOpts());
  assert.match(found, /我记：（电话里跟 ada 说）好，明早提醒你。/);
  assert.doesNotMatch(found, /我说：好，明早提醒你/);
  const typed = recallCentral(t.db, ["search", "明早提醒我"], t.brain.recallOpts());
  assert.match(typed, /ada说：明早提醒我开会/, "his line as before");
});

test("speech line (A, review0099a): in a test call what is said reads as said to 测试, like its incoming line", async () => {
  const t = phone();
  await testLine(t, "喂 测一下", { say: "听得到。" });
  t.brain.wakeRegion("main", "看看");
  await flush();
  const seen = t.driver.sessions.filter((x) => x.id === "main").flatMap((x) => x.sent.map((m) => m.text)).join("\n");
  assert.match(seen, /测试（电话，已经在接）：「喂 测一下」/);
  assert.match(seen, /记下：（电话里跟 测试 说）听得到。/);
  assert.match(recallCentral(t.db, ["search", "听得到"], t.brain.recallOpts()), /我记：（电话里跟 测试 说）听得到。/);
});

// #0099 step 8 (rowan 11-23 16:09, 16:13「他本质上你自己的大脑……都要有」): the fast brain read main's tool calls and
// results in full — 82% of the ~490k it read each line. It now sees others as the subconscious does (fold): tool use
// folded to one line with its number, what was said, heard, noted and done (her own tools) as it is, main's thinking
// as it is; a side's long thinking only its start. The prefix (persona, compacted pages, mid-term, ledger) is not this.
test("speech line (#0099 step 8): the fast brain sees main's says, inputs, notes, done_with and message whole; Bash and Read folded to a line with a number; main's thinking whole, a side's cut", async () => {
  const t = phone();
  t.brain.fromChannel({ channel: "whatsapp", senderId: "+6155500099", text: "小栗问：银魂第几集最好看" });
  t.brain.wakeRegion("main", "做事");
  const main = t.driver.latest("main");
  main.emitRaw({ type: "act", tool: "Bash", input: { command: "grep -rn 银魂 ~/notes | head -400", description: "翻笔记" }, id: "tb1" });
  main.emitRaw({ type: "result", tool: "tb1", text: "很长的笔记输出".repeat(400), isError: false });
  main.emitRaw({ type: "act", tool: "Read", input: { file_path: "/x/ginmaku.md" }, id: "tb2" });
  main.emitRaw({ type: "result", tool: "tb2", text: "整份文件的内容".repeat(400), isError: false });
  main.emitRaw({ type: "think", text: "她问的是真选组那一段。" + "我把几集对比了一下，".repeat(30) + "结论：第 251 集最好。" });
  main.emitRaw({ type: "act", tool: "jot_down", input: { text: "小栗喜欢真选组篇" }, id: "tb3" });
  main.emitRaw({ type: "act", tool: "message", input: { channel: "whatsapp", target: "+6155500099", message: "真选组那段，第 251 集" }, id: "tb4" });
  main.emitRaw({ type: "act", tool: "done_with", input: { what: "给小栗挑银魂", how: "挑了第 251 集，已经发她了" }, id: "tb5" });
  main.emitRaw({ type: "say", text: "挑好了，发给小栗了" });
  main.emitRaw(END_OK);
  await flush();
  t.brain.wakeRegion("side-1", "查点东西");
  const side = t.driver.latest("side-1");
  side.emitRaw({ type: "think", text: "旁支开头的想法。" + "旁支后面很长的推理，".repeat(40) + "旁支的结尾" });
  side.emitRaw(END_OK);
  await flush();
  const p = t.brain.speechLine()!.say("你刚才在干嘛");
  const s = await sessionWith(t, "speech");
  const spec = s.spec as unknown as { systemAppend?: string; systemTail?: string };
  const seen = [spec.systemAppend ?? "", spec.systemTail ?? "", ...s.sent.map((x) => x.text)].join("\n");
  await s.play([{ type: "say", text: "在给小栗挑银魂" }, { type: "turn-end", ok: true }] as Script);
  await p;
  // whole
  assert.match(seen, /银魂第几集最好看/, "what was said to her");
  assert.match(seen, /挑好了，发给小栗了/, "what main said");
  assert.match(seen, /小栗喜欢真选组篇/, "what main noted");
  assert.match(seen, /真选组那段，第 251 集/, "what main sent (message)");
  assert.match(seen, /挑了第 251 集，已经发她了/, "what main said it had done (done_with)");
  assert.match(seen, /结论：第 251 集最好。/, "main's thinking, to its end");
  // folded: one line with its number, not the output
  assert.match(seen, /Bash：[^\n]*翻笔记[^\n]*→ 完成（#\d+）/);
  assert.match(seen, /Read：\/x\/ginmaku\.md → 完成（#\d+）/);
  assert.doesNotMatch(seen, /很长的笔记输出很长的笔记输出/);
  assert.doesNotMatch(seen, /整份文件的内容整份文件的内容/);
  // a side's long thinking: only its start
  assert.match(seen, /旁支开头的想法/);
  assert.doesNotMatch(seen, /旁支的结尾/);
});

// review0099a r40 (岚 11-23 17:10): in the fast brain's fold view, the tools that carry what she did or said to whom
// stay whole — like, sticker, mull_over, browser type, people_i_know's writes, what_reaches_me's rule changes; reading
// and looking things up (remember, recall_*, my_likes, reminders, what_do_i_know, browser snapshot, the lists) fold.
// The fast brain has a list of its own: the subconscious and the sync view between main and the sides keep SELF_TOOLS.
test("speech line (#0099 step 8, r40): in the fast brain, like, sticker, mull_over, browser type, people_i_know writes and what_reaches_me rule changes are whole; look-ups fold", async () => {
  const t = phone();
  t.brain.wakeRegion("main", "做事");
  const main = t.driver.latest("main");
  let n = 0;
  const act = (tool: string, input: Record<string, unknown>) => {
    const id = `k${++n}`;
    main.emitRaw({ type: "act", tool, input, id });
    main.emitRaw({ type: "result", tool: id, text: `结果${n}`.repeat(50), isError: false });
  };
  act("like", { what: "银魂真选组篇", how: "like", feeling: "看到土方那段笑出了声" });
  act("sticker", { to: "小栗", mood: "得意" });
  act("mull_over", { what: "要不要把整个真选组篇都推荐给小栗" });
  act("browser", { action: "type", url: "https://www.bilibili.com/video/BV1x", text: "这集真的太好笑了" });
  act("browser", { action: "snapshot", url: "https://www.bilibili.com/video/BV2y", max: 9000 });
  act("people_i_know", { action: "add", entry: { name: "小栗", note: "喜欢真选组篇" } });
  act("people_i_know", { action: "list", who: "列人名单" });
  act("what_reaches_me", { action: "add", rule: { from: "小栗", to: "main", why: "她的消息直接给我" } });
  act("what_reaches_me", { action: "list", note: "看看规则表" });
  act("remember", { cue: "上次推荐的番剧清单" });
  act("recall_event", { ref: "e0421" });
  act("reminders", { action: "cancel", id: 7 });
  act("what_do_i_know", { topic: "银魂的制作公司" });
  main.emitRaw(END_OK);
  await flush();
  const p = t.brain.speechLine()!.say("你在干嘛");
  const s = await sessionWith(t, "speech");
  const spec = s.spec as unknown as { systemAppend?: string; systemTail?: string };
  const seen = [spec.systemAppend ?? "", spec.systemTail ?? "", ...s.sent.map((x) => x.text)].join("\n");
  await s.play([{ type: "say", text: "在看银魂" }, END_OK] as Script);
  await p;
  for (const whole of ["看到土方那段笑出了声", "银魂真选组篇", "小栗", "得意", "要不要把整个真选组篇都推荐给小栗", "这集真的太好笑了", "https://www.bilibili.com/video/BV1x", "喜欢真选组篇", "她的消息直接给我"])
    assert.ok(seen.includes(whole), `whole in the fast brain: ${whole}`);
  for (const folded of ["列人名单", "看看规则表", "上次推荐的番剧清单", "e0421", "银魂的制作公司", "\"max\":9000"])
    assert.ok(!seen.includes(folded), `folded: ${folded}`);
  assert.match(seen, /browser[^\n]*BV2y[^\n]*→ 完成（#\d+）/, "a browser look keeps its address, folded");
  assert.doesNotMatch(seen, /结果1结果1/, "results stay folded, also for the whole ones");
});

// review0099a r40 ②: fullFor: "main" is the fast brain's only. The others see main as they did: a side (sync) main's
// thinking whole and its tools folded; the deep thinker (fold) main's long thinking cut; the hippocampus (full) all.
test("speech line (#0099 step 8, r40): a side, the deep thinker and the hippocampus see main as before — only the fast brain gets main's thinking whole in a fold", async () => {
  const t = phone();
  t.brain.wakeRegion("main", "做事");
  const main = t.driver.latest("main");
  main.emitRaw({ type: "act", tool: "Bash", input: { command: "ls", description: "列目录" }, id: "v1" });
  main.emitRaw({ type: "result", tool: "v1", text: "长输出".repeat(300), isError: false });
  main.emitRaw({ type: "think", text: "主线开头。" + "主线中间很长的想法，".repeat(40) + "主线结尾" });
  main.emitRaw(END_OK);
  await flush();
  const sees = (id: string) => { t.brain.wakeRegion(id, "看看"); return t.driver.latest(id).sent.map((x) => x.text).join("\n"); };
  const side = sees("side-1"), deep = sees("deep"), hippo = sees("hippocampus");
  assert.ok(side.includes("主线结尾") && !side.includes("长输出长输出"), "side: main's thinking whole, its tool output folded");
  assert.ok(deep.includes("主线开头") && !deep.includes("主线结尾") && !deep.includes("长输出长输出"), "deep: main's long thinking cut, tools folded");
  assert.ok(hippo.includes("主线结尾") && hippo.includes("长输出长输出"), "hippocampus: all of it");
});

test("speech line (#0099 step 8, r40 ③): a folded view tells to recall the details only to a region that has recall", async () => {
  const { renderMemory } = await import("../src/memory/central.ts");
  const e = [{ seq: 1, ts: 0, src: "main", kind: "say" as const, text: "在呢", tokens: 1, meta: null }];
  const o = { maxItemChars: 4000, timezone: "UTC", mode: "fold" as const };
  assert.match(renderMemory(e as never, (() => "") as never, o), /recall/);
  assert.doesNotMatch(renderMemory(e as never, (() => "") as never, { ...o, recall: false }), /recall/);
  assert.match(renderMemory(e as never, (() => "") as never, { ...o, recall: false }), /只留了一行/, "it still says the tool use is folded");
});

// #0099 step 9 (TTFT-1123 改法 2): what it says before a tool call goes to the voice once the words stop coming for
// 300 ms (it is writing the tool's input), not when the turn is over — without touching the kernel (protected files)
test("speech line (step 9): a short line with no punctuation, then the words stop for 300 ms — it is handed to the voice, before the turn ends; words still coming are not cut", async () => {
  const t = phone();
  const chunks: string[] = [];
  const p = t.brain.speechLine()!.say("帮我查下天气", { onChunk: (c) => chunks.push(c.text) });
  const s = await sessionWith(t, "speech");
  for (const c of Array.from("等我一下")) { s.emitRaw({ type: "say-part", text: c }); t.clock.advance(100); await flush(); }
  assert.deepEqual(chunks, [], "words coming every 100 ms: held until a break");
  t.clock.advance(300);
  await flush();
  assert.deepEqual(chunks, ["等我一下"], "handed on after 300 ms with no new words");
  s.emitRaw({ type: "say", text: "等我一下" });
  s.emitRaw(END_OK);
  await p;
  assert.deepEqual(chunks, ["等我一下"], "once");
});

// #0099 step 10 (rowan 11-23 19:08): the fast brain said 「他说的是英文，还有『Shalom』，我听着像是在跟旁边的人说，不是跟我。先不接话，
// 等他把话说完。」 aloud — 11 s of her thinking to herself. A turn whose first sentence is talk to herself (about the
// caller in the third person, 「我听着像」, 「先不接话」) is not said at all; in its place a short 「嗯？你在跟我说吗？」. A report of
// what someone said later in a turn is said.
async function voiced(t: ReturnType<typeof phone>, heard: string, text: string): Promise<string[]> {
  const chunks: string[] = [];
  const p = t.brain.speechLine()!.say(heard, { onChunk: (c) => chunks.push(c.text) });
  const s = await sessionWith(t, "speech");
  for (const c of Array.from(text)) s.emitRaw({ type: "say-part", text: c });
  s.emitRaw({ type: "say", text });
  s.emitRaw(END_OK);
  await p;
  return chunks;
}

for (const said of ["我听着像是在跟旁边的人说，不是跟我。先不接话，等他把话说完。", "先不接话，等他把话说完。", "对方在跟旁边的人说，不是跟我。等一下再接。"])
  test(`speech line (step 10): a turn that opens talking to herself is not said — 「${said.slice(0, 12)}…」`, async () => {
    const t = phone();
    const chunks = await voiced(t, "Check something. Shalom.", said);
    assert.deepEqual(chunks, [B.speech.selfTalkLine], "only the short question");
  });

// review0099a r44: the first version took ordinary openings for talk to herself and dropped whole turns — all 7 of these.
// Only clear signs count now (「不是跟我说」, 「(像是|他|对方)在跟旁边的人说」, a sentence opening 「先不接话」): better to let one through
for (const said of ["听着像是感冒了，多喝点热水。", "我听着像是信号不好，你再说一遍？", "他好像在开会，晚点再打给他吧。", "他在跟客户吃饭，九点以后有空。", "他说的是明天下午三点，在老地方。", "对方在跟你开玩笑呢，别当真。", "先别接话，让他说完再问。"])
  test(`speech line (step 10, r44): an ordinary opening is said — 「${said.slice(0, 10)}…」`, async () => {
    const t = phone();
    const chunks = await voiced(t, "怎么了", said);
    assert.equal(joinChunks(chunks).replace(/\s/g, ""), said.replace(/\s/g, ""));
  });

test("speech line (step 10, r44): the first sentence is watched to its end — 19:08's line stops where it says 「在跟旁边的人说」; a sign in a later sentence is said", async () => {
  const t = phone();
  const chunks = await voiced(t, "Check something. Shalom.", "他说的是英文，还有「Shalom」，我听着像是在跟旁边的人说，不是跟我。先不接话，等他把话说完。");
  const said = joinChunks(chunks);
  assert.ok(!said.includes("旁边") && !said.includes("先不接话") && !said.includes("等他把话说完"), said);
  const t2 = phone();
  const later = await voiced(t2, "你在吗", "好的我在。要是不是跟我说的，你就当我没出声。");
  assert.ok(joinChunks(later).includes("不是跟我说的"), "only the first sentence is watched");
});

test("speech line (#0140): a stage note in brackets at the head is not voiced nor written to central; the words after it are (seq 202550)", async () => {
  const t = phone();
  const chunks = await voiced(t, "same", "（电话里，一两句口语） 嗯 我这边线接好了 你刚说 same 是说什么 我这头有点回声");
  assert.equal(joinChunks(chunks), "嗯 我这边线接好了 你刚说 same 是说什么 我这头有点回声");
  assert.deepEqual(rows(t).filter((e) => e.src === "speech" && e.kind === "say").map((e) => e.text), ["嗯 我这边线接好了 你刚说 same 是说什么 我这头有点回声"]);
});

test("speech line (step 10): what someone said, reported later in the turn, is said", async () => {
  const t = phone();
  const chunks = await voiced(t, "小栗说什么了", "好的。他说明天来，让你别等他吃饭。");
  assert.ok(joinChunks(chunks).includes("他说明天来"), joinChunks(chunks));
});

// #0099 step 10 (岚 11-23 19:12): the link goes to the owner only, but the phone may be handed to someone with him
test("speech line (step 10): a real call's first line tells the fast brain the link was the owner's and someone with him may be on — the second line and a test call do not", async () => {
  const t = phone();
  const p = t.brain.speechLine()!.say("喂");
  const s = await sessionWith(t, "speech");
  assert.ok(s.sent.at(-1)!.text.includes(B.speech.callerNote(t.brain.speechLine()!["d"].owner())), s.sent.at(-1)!.text);
  await s.play({ say: "在呢" });
  await p;
  const p2 = t.brain.speechLine()!.say("你在干嘛");
  const s2 = await sessionWith(t, "speech");
  assert.ok(!s2.sent.at(-1)!.text.includes("链接是发给"), "only the first line");
  await s2.play({ say: "在想事" });
  await p2;
  const tt = phone();
  const p3 = tt.brain.speechLine()!.say("喂", { test: true });
  const s3 = await sessionWith(tt, "speech");
  assert.ok(!s3.sent.at(-1)!.text.includes("链接是发给"), "not in a test call");
  await s3.play({ say: "在" });
  await p3;
});

// #0099 step 11 A (rowan 11-23 21:24): main ran a focus turn every few seconds through the 21:21 call, each reading
// ~290k. While a call is on, focus, task and wandering wakes wait; someone's message wakes main as always; when the
// call is over, the waiting wake goes once.
test("speech line (step 11 A): on the phone, main's focus wake waits; a person's message still wakes it; after hanging up the focus wake goes once", async () => {
  const t = phone({ idleHangupMs: 12 * 3_600_000, dailyCallMinutes: 1_000 });   // the clock jumps 4.6 h to the focus slot: no hang-up on the way
  const p = t.brain.speechLine()!.say("喂");
  const s = await sessionWith(t, "speech");
  await s.play({ say: "在呢" });
  await p;
  assert.ok(t.brain.speechLine()!.inCall);
  const wakes = (cause: string) => t.logs.filter((r) => r.msg === "main wake" && r.cause === cause).length;
  const before = wakes("focus");
  t.clock.advance(4.6 * 3_600_000);   // 07:36: inside the first focus slot
  await t.brain.tick();
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(wakes("focus"), before, "no focus wake while on the phone");
  assert.ok(t.logs.some((r) => r.msg === "main wake held: on the phone"), "logged");
  t.brain.fromChannel({ channel: "whatsapp", senderId: "+6155500099", text: "在吗" });
  for (let i = 0; i < 10; i++) await flush();
  assert.ok(t.logs.some((r) => r.msg === "main wake" && r.cause !== "focus"), "a message still wakes main");
  await t.brain.speechLine()!.hangup("owner");
  assert.ok(!t.brain.speechLine()!.inCall);
  await t.brain.tick();
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(wakes("focus"), before + 1, "after the call: once");
});

// 11-25: a call's id is when it opened, not a counter from 1 at each start of hhd (calls on different days shared 1 and 2);
// his lines, hers, the cut note, the hand-off and the end all carry it, so the night can put one call's lines together
test("speech line: a call's id is when it opened, so a restart does not reuse it; every line of the call carries it", async () => {
  const ids: unknown[] = [];
  for (const later of [0, 60_000]) {   // two runs of hhd, a minute apart, each with its first call
    const t = phone();
    t.clock.advance(later);
    const opened = t.clock.now();
    const { p, s, chunks } = await streamed(t, "讲个故事");
    for (const c of Array.from("从前有座山，山里有座庙。")) s.emitRaw({ type: "say-part", text: c });
    s.emitRaw({ type: "say", text: "从前有座山，山里有座庙。" });
    s.emitRaw(END_OK);
    await p;
    t.brain.speechLine()!.interrupt(chunks[0]!.id);
    await line(t, "帮我查一下明天会不会下雨", { tool: { name: "hand_off", args: { what: "查明天会不会下雨" } }, say: "好 我去看看" });
    await t.brain.speechLine()!.hangup("owner");
    const of = (pick: (e: ReturnType<typeof rows>[number]) => boolean) => rows(t).filter(pick).map((e) => e.meta?.call);
    const all = [
      ...of((e) => e.kind === "input" && e.meta?.voice === true), ...of((e) => e.src === "speech" && e.kind === "say"),
      ...of((e) => e.meta?.cut === true), ...of((e) => e.meta?.handoff === true), ...of((e) => e.src === "speech" && e.kind === "note" && e.meta?.why === "owner"),
    ];
    assert.ok(all.length >= 6, JSON.stringify(all));
    assert.deepEqual([...new Set(all)], [opened], "one id, the time the call opened");
    ids.push(opened);
  }
  assert.notEqual(ids[0], ids[1], "the second run's call does not reuse the first's id");
});

// #0119: the opener (a line voiced beforehand, played the moment the call connects) is written down as said once the call is
// open and is numbered on the line like her other pieces; the nudge is a turn she takes on her own when he has been quiet
test("speech line (#0119): reserveChunk numbers a piece before the call is open; opener writes it down as said without counting a line", async () => {
  const t = phone();
  const l = t.brain.speechLine()!;
  const a = l.reserveChunk(), b = l.reserveChunk();
  assert.equal(b, a + 1);
  await l.prepare();
  await l.opener("喂 我在呢", a);
  const said = rows(t).filter((e) => e.src === "speech" && e.kind === "say");
  assert.deepEqual(said.map((e) => e.text), ["喂 我在呢"]);
  const greeting = l.greet({}, "喂 我在呢");
  const s = await sessionWith(t, "speech");
  assert.ok(s.sent.at(-1)!.text.includes(B.speech.greetMoreCue("喂 我在呢")));
  await s.play({ say: "今天把片子改完了。" });
  const r = await greeting;
  assert.ok(r && r.text.includes("片子"), JSON.stringify(r));
});

test("speech line (#0119): nudge is a turn of her own with its cue — null when no call is open", async () => {
  const t = phone();
  const l = t.brain.speechLine()!;
  assert.equal(await l.nudge(), null);
  await l.prepare();
  const p = l.nudge();
  const s = await sessionWith(t, "speech");
  assert.ok(s.sent.at(-1)!.text.includes(B.speech.nudgeCue));
  await s.play({ say: "对了，我今天看了条片子。" });
  assert.ok((await p)!.text.includes("片子"));
});

test("speech line (#0119): on a call she keeps the talk going — no handing the word back, something of her own with each answer, the quiet taken up; and the empty-turn filler no longer hands it back", () => {
  const p = B.specs.speechOnCall;
  assert.ok(!p.includes("问一句答一句"), "the line that taught her to answer and stop");
  assert.match(p, /别把话还给他/);
  assert.match(p, /你自己的一件事/);
  assert.match(p, /两三件/);
  assert.match(p, /停下来/);
  assert.notEqual(B.speech.fillerEmpty, "嗯 你说");
  assert.equal(B.speech.fillerEmpty, "嗯 我在听");
  assert.deepEqual(B.speech.greetLines, ["喂 我在呢", "诶 接通啦", "来啦来啦", "喂喂 听得到吗"]);
});

// 11-27 (the CEO): a role's own tunnel script is not the framework's: the link's hint says only to register the tunnel's https
// address in voice-origins; a role with a script that does it for it keeps that in its own notes
test("speech line: the call link's hint names no role's own script or workspace, and says to register the tunnel in voice-origins — in both languages", async () => {
  const { speech: en } = await import("../src/lang/en/brain.ts");
  for (const hint of [B.speech.voiceLink("LINK"), en.voiceLink("LINK")]) {
    assert.ok(hint.includes("LINK"));
    assert.ok(hint.includes("voice-origins"), hint);
    assert.ok(!/hh_tunnel|openclaw|workspace/.test(hint), hint);
  }
});

// #0133: an ordinary phone call (Twilio) tells the fast brain it is a phone and the other end sees no page — in place of the link's note
test("speech line (#0133): a phone call's first line says it is an ordinary phone and they see no page, not that a link was sent", async () => {
  const t = phone();
  const p = t.brain.speechLine()!.say("喂", { phone: true });
  const s = await sessionWith(t, "speech");
  const owner = t.brain.speechLine()!["d"].owner();
  assert.ok(s.sent.at(-1)!.text.includes(B.speech.phoneNote(owner)), s.sent.at(-1)!.text);
  assert.ok(!s.sent.at(-1)!.text.includes(B.speech.callerNote(owner)), "not the link's note");
  await s.play({ say: "在呢" });
  await p;
});
