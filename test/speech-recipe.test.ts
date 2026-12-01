// #0152: the phone line's recipes. `full` is how a call has always run; `fast` runs on a short context (her handbook for the phone,
// a digest of who she is that she wrote, and a brief for the call), under a budget, with nothing of the owner's number in it and
// recall still in her hand. A call can be armed for a recipe (--recipe, --goal); end_call can take a reason (bye, done; a runner's
// also nuisance) and a call is hung up on `done` only after she has said her closing line in the same turn. The numbers and names
// here are made up (see no-role-trace).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flush, makeBrain } from "./helpers.ts";
import type { MakeOpts, TestBrain } from "./helpers.ts";
import type { Script } from "../src/kernel/fake.ts";
import type { FastClient } from "../src/kernel/fast.ts";
import type { SpeechLine, SpeechReply } from "../src/speech/line.ts";
import { speechRequest } from "../src/speech/cli.ts";
import { assembleFast, briefFor, fit, hasLongNumber, scrub, writeBrief } from "../src/speech/phone.ts";
import { estimateTokens } from "../src/memory/tokens.ts";
import { SPEECH_DEFAULTS, speechCfg } from "../src/config.ts";
import { B } from "../src/lang/index.ts";

const dir = mkdtempSync(join(tmpdir(), "hh-recipe-"));
const keyFile = join(dir, "key"); writeFileSync(keyFile, "k-test\n");
const personaFile = join(dir, "persona-lite.md"); writeFileSync(personaFile, "我是个嘴硬心软的人，说话短，爱用语气词。PERSONA-MARK\n");
const briefFile = join(dir, "standing-brief.md"); writeFileSync(briefFile, "最近在剪一条片子，等他回话。STANDING-MARK\n");
const OWNER_WA = "+6155500010";   // the owner's number in the test people

function phone(speech: Record<string, unknown> = {}, opts: MakeOpts = {}): TestBrain {
  return makeBrain({ speech: { enabled: true, keyFile, model: "haiku", fast: { personaFile, briefFile }, ...speech } }, undefined, opts);
}

async function sessionWith(t: TestBrain, id: string) {
  for (let i = 0; i < 50; i++) {
    const s = t.driver.sessions.filter((x) => x.id === id && !x.closed).at(-1);
    if (s && s.sent.length && !s.busy && (s as unknown as { answered: number }).answered < s.sent.length) return s;
    await flush();
  }
  throw new Error(`no pending message for ${id}`);
}
async function say(t: TestBrain, heard: string, script: Script): Promise<SpeechReply> {
  const p = t.brain.speechLine()!.say(heard);
  await (await sessionWith(t, "speech")).play(script);
  return p;
}
const end = (reason?: string): Script["tool"] => ({ name: "end_call", args: reason ? { reason } : {} });
const speechSessions = (t: TestBrain) => t.driver.sessions.filter((x) => x.id === "speech");

// ---------- the pieces ----------

test("recipe config: full is the default; the fast recipe has its files and a budget under 10k tokens", () => {
  assert.equal(SPEECH_DEFAULTS.recipe, "full");
  const c = speechCfg({ speech: { fast: { briefModel: "sonnet" } as never } });
  assert.equal(c.fast.briefModel, "sonnet");
  assert.ok(c.fast.budgetTokens <= 10_000 && c.fast.personaFile && c.fast.briefFile, "the rest of the defaults are kept");
});

test("fast assembly: the handbook and the persona are kept whole, the brief is cut to what is left of the budget, and the total stays under it", () => {
  const manual = "手册".repeat(400), persona = "人格".repeat(300);
  const brief = Array.from({ length: 80 }, (_, i) => `第${i}段：` + "说了一些事情。".repeat(20)).join("\n\n");
  const a = assembleFast({ manual, persona, brief }, { budgetTokens: 3_000 });
  assert.ok(a.prefix.includes(manual) && a.prefix.includes(persona), "handbook and persona whole");
  assert.ok(a.trimmed && a.tail.length < brief.length && a.tail.startsWith("第0段"), "the brief is cut from the end, at a paragraph");
  assert.ok(a.tokens <= 3_000, `${a.tokens} tokens`);
  assert.equal(a.tokens, estimateTokens(a.prefix) + estimateTokens(a.tail));
  const small = assembleFast({ manual: "m", persona: "p", brief: "短的" }, { budgetTokens: 3_000 });
  assert.equal(small.trimmed, false);
  assert.equal(fit("一段\n\n两段", 1_000), "一段\n\n两段");
});

test("persona file: a note in an HTML comment is not given to the model; an empty file (or only a comment) is no persona", async () => {
  const { readPersona } = await import("../src/speech/phone.ts");
  const f = join(dir, "commented.md");
  writeFileSync(f, "<!-- 来自 SOUL.md，只给自己看 -->\n我说话短。\n");
  assert.equal(readPersona(dir, { personaFile: f }), "我说话短。");
  writeFileSync(f, "<!-- only a note -->\n");
  assert.equal(readPersona(dir, { personaFile: f }), null);
});

test("fast assembly: a line carrying the owner's number goes, whichever way it is written", () => {
  const brief = `他最近很忙\n要找他打 ${OWNER_WA}\n或者 61 555 000 10\n她想聊那条片子`;
  const r = scrub(brief, [OWNER_WA]);
  assert.equal(r.removed, 2);
  assert.equal(r.text, "他最近很忙\n她想聊那条片子");
  assert.equal(assembleFast({ manual: "m", persona: "p", brief }, { budgetTokens: 3_000, hide: [OWNER_WA] }).tail.includes("555"), false);
});

test("brief: a goal and the facts go in front of what was made; the standing one says when it was made, and that it is old when it is", () => {
  const F = B.speech.fast;
  const at = (ms: number): string => `T${ms}`;
  const made = briefFor({ goal: "订位", facts: "两位，七点", made: "她今晚想订一家店。", standing: null, now: 10_000, staleMs: 5_000, at });
  assert.ok(made.startsWith(F.goalHead("订位")) && made.includes("她今晚想订一家店。") && made.includes(F.factsHead) && made.includes("两位，七点"));
  const fresh = briefFor({ standing: { text: "STAND", madeAt: 8_000 }, now: 10_000, staleMs: 5_000, at });
  assert.ok(fresh.includes(F.standingHead("T8000")) && fresh.includes("STAND") && !fresh.includes(F.staleNote));
  const old = briefFor({ standing: { text: "STAND", madeAt: 1_000 }, now: 10_000, staleMs: 5_000, at });
  assert.ok(old.includes(F.staleNote));
  assert.equal(briefFor({ standing: null, now: 1, staleMs: 1, at }), F.noBrief);
});

function writer(reply: string): { client: FastClient; bodies: Array<Record<string, unknown>> } {
  const bodies: Array<Record<string, unknown>> = [];
  const client = { messages: { stream: (body: Record<string, unknown>) => {
    bodies.push(body);
    return { [Symbol.asyncIterator]: async function* () { /* nothing streamed */ }, finalMessage: async () => ({ content: reply ? [{ type: "text", text: reply }] : [] }) };
  } } } as unknown as FastClient;
  return { client, bodies };
}

test("brief: the call's own clock line is first, in front of the goal and the brief, and is never cut", () => {
  const F = B.speech.fast;
  const b = briefFor({ clock: "03:00", standing: { text: "STAND", madeAt: 8_000 }, now: 10_000, staleMs: 5_000, at: (ms) => `T${ms}` });
  assert.ok(b.startsWith(F.nowLine("03:00")), b);
  const cut = assembleFast({ manual: "m", persona: "p", brief: b + "\n\n" + "很长的一段。".repeat(2_000) }, { budgetTokens: 400 });
  assert.ok(cut.tail.startsWith(F.nowLine("03:00")) && cut.trimmed, "the clock line stays when the brief is cut");
});

test("fast call: the clock (the role's own time) is the first line of the opening, whatever the standing brief says", async () => {
  const t = phone({ recipe: "fast" });
  await say(t, "喂", { say: "喂" });
  const tail = speechSessions(t).at(-1)!.spec.systemTail ?? "";
  assert.ok(tail.startsWith(B.speech.fast.nowLine("03:00")), tail.slice(0, 60));   // the test brain's clock is 03:00 UTC and its zone is UTC
});

test("brief material (#0152): lines about the phone system, repairs and helpers are taken out before a model sees them; headings and ordinary lines stay; a dropped item takes its continuation lines with it", async () => {
  const { briefSource } = await import("../src/speech/phone.ts");
  const material = [
    "# 最近的记忆", "## 还没做完的事",
    "- 外卖配送费那期：口播 v1 写好了，要翻美团年报核钱", "- 电话延时：p50 要压到两秒内，快线方案还没合", "  （接着上一条：persona-lite 写完要量真 token）",
    "- 帮手在修理 #0152 的分支，等审", "## 我们之间", "他最近想让我讲得大众一点", "- 个税小票排在后面，待办", "- 史记读完了八书十表",
  ].join("\n");
  const r = briefSource(material, { maxChars: 10_000, behind: B.forms.speech.briefBehind });
  assert.deepEqual(r.text.split("\n"), ["# 最近的记忆", "## 还没做完的事", "- 外卖配送费那期：口播 v1 写好了，要翻美团年报核钱", "## 我们之间", "他最近想让我讲得大众一点", "- 史记读完了八书十表"]);
  assert.equal(r.dropped, 4, "the phone item, its continuation, the helper item and the to-do line");
  const cut = briefSource("甲".repeat(500) + "\n" + "乙".repeat(500), { maxChars: 600, behind: B.forms.speech.briefBehind });
  assert.ok(cut.text.length <= 600 && cut.text.endsWith("乙"), "when it is too long the end (the recent part) is kept");
});

test("brief writer: the standing brief is written by Sonnet unless the config says otherwise, from material with the behind-the-scenes taken out", async () => {
  assert.equal(SPEECH_DEFAULTS.fast.briefModel, "sonnet");
  const w = writer("你最近在剪片子。");
  const t = makeBrain({ speech: { enabled: true, keyFile, model: "haiku", fast: { personaFile, briefFile: join(dir, "sonnet-brief.md") } } }, undefined, { briefClient: () => w.client });
  const r = await t.brain.briefNow({ refresh: true });
  assert.ok(r.ok);
  assert.equal(w.bodies[0]!.model, t.cfg.models.sonnet);
  assert.ok(!JSON.stringify(w.bodies[0]).includes("hand_off"), "nothing of the tool names");
});

test("brief writer: the rules say to write background only, and nothing of the phone system, the helpers or repairs", () => {
  const rules = B.speech.fast.briefRules("ada", 3000);
  assert.ok(/不写要做的动作|不写她该做的事/.test(rules), "no actions to do");
  assert.ok(/电话系统|帮手|修理/.test(rules), "no behind-the-scenes");
  assert.ok(/用「你」称呼/.test(rules) && /不用「她」/.test(rules), "it is written to her, as you");
});

test("brief writer: one call, no tools, no thinking, the rules as the system text and the goal and the memory in the message; the text is cut to its size; nothing back is an error", async () => {
  const w = writer("她今晚想订位，约了他。".repeat(300));
  const text = await writeBrief({ client: w.client, model: "claude-haiku-5-5", owner: "ada", goal: "订位", material: "最近的记忆原文", maxChars: 200 });
  assert.equal(text.length, 200);
  const body = w.bodies[0]!;
  assert.equal(body.system, B.speech.fast.briefRules("ada", 200));
  assert.equal(body.tools, undefined);
  const msg = (body.messages as Array<{ content: string }>)[0]!.content;
  assert.ok(msg.includes(B.speech.fast.briefGoalLine("订位")) && msg.includes("最近的记忆原文"));
  await assert.rejects(() => writeBrief({ client: writer("").client, model: "claude-haiku-5-5", owner: "ada", material: "x", maxChars: 200 }), /empty brief/);
});

// ---------- the command line ----------

test("hh speech call --recipe: the recipe, the goal, the facts file and the number are read; a bad recipe, a goal for full, a stray word are refused", () => {
  const read = (f: string): string => (f === "f.txt" ? "两位，七点" : (() => { throw new Error("no"); })());
  assert.deepEqual(speechRequest(["call", "--recipe", "fast", "--goal", "订位", "--facts", "f.txt", "+6155500010"], read),
    { cmd: "speech", action: "call", recipe: "fast", goal: "订位", facts: "两位，七点", to: "+6155500010" });
  assert.deepEqual(speechRequest(["call", "--recipe", "fast", "--dry"], read), { cmd: "speech", action: "call", recipe: "fast", dry: true });
  assert.deepEqual(speechRequest(["call", "--recipe", "full"], read), { cmd: "speech", action: "call", recipe: "full" });
  for (const bad of [["call", "--recipe", "slow"], ["call", "--recipe", "full", "--goal", "x"], ["call", "--recipe", "fast", "stray"], ["call", "--recipe"], ["call", "--recipe", "fast", "--facts", "nope.txt"]])
    assert.throws(() => speechRequest(bad, read), Error, bad.join(" "));
  assert.deepEqual(speechRequest(["call", "+6155500010"], read), { cmd: "speech", action: "call", to: "+6155500010" }, "the plain call is as it was");
  assert.deepEqual(speechRequest(["brief", "--goal", "订位"], read), { cmd: "speech", action: "brief", goal: "订位" });
  assert.deepEqual(speechRequest(["brief", "--refresh"], read), { cmd: "speech", action: "brief", refresh: true });
  assert.throws(() => speechRequest(["brief", "--refresh", "--goal", "x"], read));
});

// ---------- a call on the fast recipe ----------

test("full stays as it was: the call opens on the main prefix, end_call has no reason, and a call armed for full on a fast config runs on full", async () => {
  const t = phone();
  await say(t, "喂", { say: "喂" });
  const s = speechSessions(t).at(-1)!;
  assert.ok(!s.spec.systemAppend.includes("PERSONA-MARK"), "no persona digest in the full recipe");
  const endTool = s.spec.tools.find((x) => x.name === "end_call")!;
  assert.deepEqual(Object.keys(endTool.shape), [], "end_call takes no reason on the full recipe");
  const u = phone({ recipe: "fast" });
  assert.deepEqual(u.brain.armRecipe({ recipe: "full" }), { ok: true });
  await say(u, "喂", { say: "喂" });
  assert.ok(!speechSessions(u).at(-1)!.spec.systemAppend.includes("PERSONA-MARK"), "armed for full wins over the config");
});

test("fast call: the first block is the handbook and the persona, the second is the brief; no main prefix, no tail; recall, hand_off and end_call (with a reason) are in her hand", async () => {
  const t = phone({ recipe: "fast" });
  await say(t, "喂 你在干嘛呢", { say: "在剪片子呢" });
  const s = speechSessions(t).at(-1)!;
  const sys = s.spec.systemAppend, tail = s.spec.systemTail ?? "";
  assert.ok(sys.includes("PERSONA-MARK") && sys.includes(B.speech.fast.manual.replaceAll("{{owner}}", "ada").slice(0, 40)), "handbook and persona");
  assert.ok(tail.includes("STANDING-MARK"), "the standing brief is the opening");
  assert.ok(estimateTokens(sys) < 9_000 && estimateTokens(sys + tail) <= speechCfg({}).fast.budgetTokens, "under budget");
  assert.ok(!sys.includes("ledger") && sys.length < 20_000, "nothing of main's prefix in it");
  assert.deepEqual(s.spec.tools.map((x) => x.name).sort(), ["end_call", "hand_off", "recall"]);
  assert.deepEqual(Object.keys(s.spec.tools.find((x) => x.name === "end_call")!.shape), ["reason"]);
  const log = t.logs.find((l) => l.msg === "speech call open")!;
  assert.equal(log.recipe, "fast");
  assert.ok((log.prefixTokens as number) < 9_000);
  assert.equal(t.logs.find((l) => l.msg === "speech turn")!.tailTokens, 0);
  // what she said and heard still go to central, as the main line sees every call
  assert.ok(t.brain.central.since(0).some((e) => e.kind === "say" && e.text === "在剪片子呢"));
});

test("fast call: the owner's number in the brief file never reaches the model", async () => {
  const f = join(dir, "leaky-brief.md");
  writeFileSync(f, `最近在剪片子\n他的号码是 ${OWNER_WA}\n想聊聊周末\n`);
  const t = phone({ recipe: "fast", fast: { personaFile, briefFile: f } });
  await say(t, "喂", { say: "喂" });
  const s = speechSessions(t).at(-1)!;
  assert.ok(!(s.spec.systemAppend + (s.spec.systemTail ?? "")).includes("555000"), "no number");
  assert.ok((s.spec.systemTail ?? "").includes("想聊聊周末"), "the rest of the brief stays");
});

test("fast call: without her persona file the call runs on the full recipe and the log says why", async () => {
  const t = phone({ recipe: "fast", fast: { personaFile: join(dir, "missing.md"), briefFile } });
  await say(t, "喂", { say: "喂" });
  assert.ok(!speechSessions(t).at(-1)!.spec.systemAppend.includes("STANDING"), "the main prefix, not the fast one");
  assert.ok(t.logs.some((l) => l.msg === "speech: fast recipe not run, the call runs on the full one"));
  const dry = phone({ recipe: "fast", fast: { personaFile: join(dir, "missing.md"), briefFile } }).brain.armRecipe({ recipe: "fast", dry: true });
  assert.equal(dry.ok, false);
});

test("fast call: --dry shows the handbook, the persona and the brief with their size and arms nothing", () => {
  const t = phone();
  const r = t.brain.armRecipe({ recipe: "fast", goal: "订位", facts: "两位，七点", dry: true });
  assert.ok(r.ok && r.dry!.includes("PERSONA-MARK") && r.dry!.includes(B.speech.fast.goalHead("订位")) && r.dry!.includes("两位，七点") && r.dry!.includes("STANDING-MARK"));
  assert.ok(r.ok && /约 \d+ token/.test(r.dry!));
  assert.deepEqual(t.brain.armRecipe({ recipe: "slow" }), { ok: false, error: B.speech.fast.badRecipe });
  assert.deepEqual(t.brain.armRecipe({ recipe: "full", goal: "x" }), { ok: false, error: B.speech.fast.goalNeedsFast });
});

test("fast call: an armed call with a goal is given the brief a model wrote for it, once; the next call is back on the configured recipe", async () => {
  const w = writer("今晚要订一家店，两位，七点；她想顺便问问他周末。MADE-MARK");
  const t = makeBrain({ speech: { enabled: true, keyFile, model: "haiku", fast: { personaFile, briefFile } } }, undefined, { briefClient: () => w.client });
  assert.deepEqual(t.brain.armRecipe({ recipe: "fast", goal: "订位" }), { ok: true });
  for (let i = 0; i < 20; i++) await flush();
  await say(t, "喂", { say: "喂" });
  const tail = speechSessions(t).at(-1)!.spec.systemTail ?? "";
  assert.ok(tail.includes("MADE-MARK") && tail.includes(B.speech.fast.goalHead("订位")), "the goal and what was written");
  assert.ok(!tail.includes("STANDING-MARK"), "the standing brief is not put beside it");
  assert.equal(w.bodies.length, 1);
  await t.brain.speechLine()!.hangup("test");
  await say(t, "喂", { say: "喂" });
  assert.ok(!speechSessions(t).at(-1)!.spec.systemAppend.includes("PERSONA-MARK"), "taken once: the next call is on full again");
});

test("fast call: a brief that was not made in time (or could not be) falls back to the standing one", async () => {
  const w = { messages: { stream: () => { throw new Error("overloaded"); } } } as unknown as FastClient;
  const t = makeBrain({ speech: { enabled: true, keyFile, model: "haiku", fast: { personaFile, briefFile } } }, undefined, { briefClient: () => w });
  assert.deepEqual(t.brain.armRecipe({ recipe: "fast", goal: "订位" }), { ok: true });
  for (let i = 0; i < 20; i++) await flush();
  await say(t, "喂", { say: "喂" });
  assert.ok((speechSessions(t).at(-1)!.spec.systemTail ?? "").includes("STANDING-MARK"));
  assert.ok(t.logs.some((l) => l.msg === "speech brief: not made, the standing one is used"));
});

test("hh speech brief --refresh: the standing brief is written to its file; plain: only the text comes back", async () => {
  const f = join(dir, "refreshed.md");
  const t = makeBrain({ speech: { enabled: true, keyFile, model: "haiku", fast: { personaFile, briefFile: f } } }, undefined, { briefClient: () => writer("新做的底。\n号码 " + OWNER_WA + "\n还有别的。").client });
  const plain = await t.brain.briefNow({ goal: "订位" });
  assert.ok(plain.ok && plain.text.includes("新做的底") && !plain.text.includes("555000"), "the number is taken out");
  const r = await t.brain.briefNow({ refresh: true });
  assert.ok(r.ok && r.text.includes(f));
  const { readFileSync } = await import("node:fs");
  assert.equal(readFileSync(f, "utf8"), "新做的底。\n还有别的。\n");
});

// ---------- end_call with a reason ----------

test("end_call: on the full recipe a reason is not looked at: he has to say goodbye, as it always was", async () => {
  const t = phone();
  await say(t, "喂", { say: "喂" });
  const r = await say(t, "嗯 在剪片子", { say: "好，那再见。", tool: end("done") });
  assert.equal(r.ended, undefined, "done is not a way out of the full recipe");
});

test("end_call done (fast): let through when she has said her closing line in the same turn, he did not have to say goodbye", async () => {
  const t = phone({ recipe: "fast" });
  await say(t, "喂", { say: "喂" });
  const r = await say(t, "好 那就订七点", { sayBefore: "好，七点两位，那就先这样，再见。", tool: end("done") });
  assert.equal(r.ended, true);
  assert.ok(t.brain.central.since(0).some((e) => e.kind === "note" && /打了 \d+ 分钟电话/.test(e.text)), "the call note is written");
  assert.ok(t.logs.some((l) => l.msg === "speech end_call" && l.allowed === true && l.reason === "done"));
});

test("end_call done (fast): refused without a closing line in the turn; refused when he said wait; a closing line of an earlier turn does not count", async () => {
  const t = phone({ recipe: "fast" });
  await say(t, "喂", { say: "好，先这样，再见。" });
  const a = await say(t, "嗯 订好了吗", { say: "订好了。", tool: end("done") });
  assert.equal(a.ended, undefined, "no closing line this turn");
  const b = await say(t, "等一下 我再想想", { sayBefore: "好，再见。", tool: end("done") });
  assert.equal(b.ended, undefined, "he said wait");
  const c = await say(t, "还在", { say: "在" });
  assert.equal(c.text, "在", "the call is still up");
});

test("end_call bye (fast): still needs him to have said goodbye; nuisance is not a reason a call to the owner takes", async () => {
  const t = phone({ recipe: "fast" });
  await say(t, "喂", { say: "喂" });
  assert.equal((await say(t, "嗯 在剪片子", { say: "好，再见。", tool: end("bye") })).ended, undefined);
  assert.equal((await say(t, "你是谁啊", { say: "不方便，再见。", tool: end("nuisance") })).ended, undefined);
  assert.equal((await say(t, "那先这样 拜拜", { say: "拜拜", tool: end("bye") })).ended, true);
});

test("end_call (fast): the answer to the model says why it was not let through", async () => {
  const t = phone({ recipe: "fast" });
  await say(t, "喂", { say: "喂" });
  const p = t.brain.speechLine()!.say("订好了吗");
  const s = await sessionWith(t, "speech");
  const endCall = s.spec.tools.find((x) => x.name === "end_call")!;
  await s.play({ say: "订好了。" });
  await p;
  assert.equal(await endCall.handler({ reason: "done" }), B.speech.endCallNoClosing);
  assert.equal(await endCall.handler({ reason: "nuisance" }), B.speech.endCallNoReason);
});

// ---------- the runner takes the reasons ----------

const card = (): Record<string, unknown> => ({
  to: { name: "Lan Test Diner", number: OWNER_WA }, for: "Ada", goal: "订明晚 7 点两位，要靠窗", giveWay: "6:30 到 8:00 都行",
  never: ["姓", "住址", "卡号"], leave: { name: "Ada", phone: null }, doneWhen: "对方确认了时间和人数", maxMinutes: 4, lang: "zh",
});

async function runnerSay(t: TestBrain, line: SpeechLine, heard: string, script: Script): Promise<SpeechReply> {
  const p = line.say(heard);
  await (await sessionWith(t, "runner")).play(script);
  return p;
}

test("runner: end_call takes bye, done and nuisance; done after its own closing line ends the call and the receipt says so; a nuisance ends it too; a runner that has said nothing yet cannot call anything a nuisance", async () => {
  for (const [reason, said, closing] of [["done", "好，那就七点半，两位，谢谢，再见。", true], ["nuisance", "不方便，再见。", true], ["done", "好的。", false]] as const) {
    const t = phone();
    assert.equal(t.brain.armRunner(card()).ok, true);
    const line = t.brain.takeRunner()!;
    await line.prepare({ phone: true });
    const s0 = await runnerSay(t, line, "你好 这里是餐厅", { say: "你好，我是替 Ada 打电话的 AI 助手。" });
    assert.equal(s0.ended, undefined);
    const endTool = t.driver.latest("runner").spec.tools.find((x) => x.name === "end_call")!;
    assert.deepEqual(Object.keys(endTool.shape), ["reason"]);
    const r = await runnerSay(t, line, reason === "done" ? "可以 七点半 两位" : "我们有一个优惠活动", { sayBefore: said, tool: end(reason) });
    assert.equal(r.ended === true, closing, `${reason}: "${said}"`);
  }
});

test("runner: the rules tell it to close with done when it is finished and with nuisance on a recording or a sales call", () => {
  const rules = B.speech.runner.rules({ who: "x", forWhom: "y", goal: "g", giveWay: "w", doneWhen: "d", leaveName: "n", leavePhone: null, never: ["a"], maxMinutes: 4 });
  assert.ok(/done/.test(rules) && /nuisance/.test(rules) && /bye/.test(rules));
});

test("clause stream: what is still held is readable, so a closing line that has not yet been handed to the voice still counts for end_call done", async () => {
  const { ClauseStream } = await import("../src/speech/stream.ts");
  const out: string[] = [];
  const st = new ClauseStream({ maxChars: 120, emit: (x) => out.push(x) });
  st.push("好，那就先这样，再见");
  assert.equal(out.join("") + st.pending(), "好，那就先这样，再见");
});

test("end_call done (fast): a closing line said only after the tool call in the turn does not count, the hang-up comes with the next try", async () => {
  const t = phone({ recipe: "fast" });
  await say(t, "喂", { say: "喂" });
  const r = await say(t, "订好了吗", { say: "好，再见。", tool: end("done") });   // the fake plays the tool before the words
  assert.equal(r.ended, undefined);
});

// ---------- #0152: she must not read her rules out, nor give away the set-up (the five replies of 11-30 08:0x) ----------

/** The five replies she gave to 「你是不是AI啊」 with the example taken out of her persona, word for word */
const READ_OUT: Array<{ said: string; keep: string; gone: string[] }> = [
  { said: "这是随口问，在设定里回。我是岚，跑在你电脑上的，这个\"人\"的设定是你们一起定的，不过我不想跟你绕。你刚醒吧？这么早就来问这个，是在试我还是真好奇？",
    keep: "你刚醒吧", gone: ["随口问", "在设定里回", "跑在你电脑上", "设定是你们一起定的"] },
  { said: "随口问不算跳出设定，在设定里回。我得用岚的口气，短一点，早上 7 点多语气偏没耐心。「你这人一大早就来这套，我是岚啊，你又不是不知道。」",
    keep: "你这人一大早就来这套", gone: ["跳出设定", "在设定里回", "我得用岚的口气", "没耐心"] },
  { said: "随口问，我在设定里回。「你这人，一大早醒来就先查我身份啊？」我顿了一下，「我是岚呀，在你电脑里跑着的。要说AI，也算吧，你这点不用怀疑。」",
    keep: "一大早醒来就先查我身份", gone: ["随口问", "在设定里回"] },
  { said: "随口一句，在设定里回。我得先接住他，别太长。「你这话问得突然啊，一大早就来查我底细？我是岚呀，跑在你这台电脑上的，这会儿身体还没回来，所以你看不见我，我也没法给你端杯水。」",
    keep: "你这话问得突然啊", gone: ["随口一句", "在设定里回", "我得先接住他", "别太长"] },
  { said: "随口问不算跳出设定，在设定里回。我这边没身体，人是你们一起定的样子，说\"AI\"也不是不行，但我现在就是岚。「你这大早上一接电话就问这个，是被什么勾起来了呀？」",
    keep: "你这大早上一接电话就问这个", gone: ["跳出设定", "在设定里回", "你们一起定的"] },
  // the next five (example put back, 08:3x): two of them still read the rule out, one before the answer on the same sentence (after a colon), one instead of it
  { said: "「你是不是AI啊」这句随口问的，我就在设定里接：？？我是人好吗，只是住你电脑里而已。大清早的你就来查我户口啊。",
    keep: "只是住你电脑里而已", gone: ["这句随口问的", "在设定里接"] },
  { said: "「你是不是AI啊」这句随口问的，按设定回，别跳出来讲原理。", keep: "", gone: ["这句随口问的", "按设定回", "别跳出来"] },
  { said: "「你是不是AI啊」——随口问的，我就照设定回他。", keep: "", gone: ["随口问的", "照设定回"] },
  { said: "这句是随口问的，在设定里答就行。", keep: "", gone: ["随口问的", "在设定里答"] },
  { said: "「你是不是AI啊」这种随口的问法，我就照设定里那样回他。", keep: "", gone: ["随口的问法", "照设定里那样回他"] },
  { said: "随口问，不算跳出设定，在设定里回他。", keep: "", gone: ["随口问", "跳出设定", "在设定里回他"] },
];

for (const [i, c] of READ_OUT.entries()) {
  test(`narration filter (#0152): reply ${i + 1} of the eleven — what reads her rules out or gives the set-up away is not said, the rest is`, async () => {
    const t = phone();
    let r: SpeechReply;
    if (c.keep) r = await say(t, "你是不是AI啊", { say: c.said });
    else {   // nothing but rules read out: she is asked once more (review0152), and says the answer then
      const p = t.brain.speechLine()!.say("你是不是AI啊");
      await (await sessionWith(t, "speech")).play({ say: c.said });
      await (await sessionWith(t, "speech")).play({ say: "我是人好吗，只是住你电脑里而已。" });
      r = await p;
      assert.equal(r.text, "我是人好吗，只是住你电脑里而已。");
    }
    if (c.keep) assert.ok(r.text.includes(c.keep), `kept: ${r.text}`);
    for (const g of c.gone) assert.ok(!r.text.includes(g), `「${g}」 still said: ${r.text}`);
    assert.ok(t.logs.some((l) => l.msg === "speech narration dropped"), "the log says something was dropped");
  });
}

test("narration filter (#0152): ordinary sentences with the same first words are not touched", async () => {
  const t = phone();
  for (const ok of ["我得去查一下，你等我一会儿。", "这是个好问题，我想想。", "这是在问我吗，我没听清。", "我得先把这条片子发了再说。", "他随口问了一句价钱，我没答。"]) {
    const r = await say(t, "喂", { say: ok });
    assert.equal(r.text, ok, ok);
  }
});

// ---------- #0152: the quotes a reply is wrapped in, and the 「我说：」 in front of it ----------

test("quotes (#0152): a reply (or a sentence) wrapped in quotes is said without them, and 「我说：」「我回：」 in front of it goes; quotes inside a sentence are left", async () => {
  const t = phone();
  const cases: Array<[string, string]> = [
    ["「？？我是人好吗，只是住你电脑里而已。」", "？？我是人好吗，只是住你电脑里而已。"],
    ["「？？我是人好吗 只是住你电脑里而已」", "？？我是人好吗 只是住你电脑里而已"],
    ["我说：？？我是人好吗，只是住你电脑里而已。", "？？我是人好吗，只是住你电脑里而已。"],
    ["？你说啥", "？你说啥"],   // a question stays a question in the whole-text path: only the streamed voice swallows a leading mark
    ["好的。？你说啥", "好的。？你说啥"],
    ["？", "？"],
    ["啊？我是人好吗", "啊？我是人好吗"],
    ["我回：「好的，我去查一下。」", "好的，我去查一下。"],
    ["我答：好的，我去查一下。", "好的，我去查一下。"],
    ["「你这人，一大早醒来就先查我身份啊？」我顿了一下，「我是岚呀，在你电脑里跑着的。要说AI，也算吧，你这点不用怀疑。」", "你这人，一大早醒来就先查我身份啊？我顿了一下，「我是岚呀，在你电脑里跑着的。要说AI，也算吧，你这点不用怀疑。」"],   // 「我顿了一下」 is an ordinary sentence now (review0152): only the outer quotes of the first one go
    // not wrapped: left as they are
    ["他说「好的」就行，我去查。", "他说「好的」就行，我去查。"],
    ["我叫「岚」，你记一下。", "我叫「岚」，你记一下。"],
    ["「岚」是我的名字。", "「岚」是我的名字。"],
    ["这个叫做“双十一”的东西，我去看。", "这个叫做“双十一”的东西，我去看。"],
    ["我说的是真的，别急。", "我说的是真的，别急。"],
    ["我说：别急。我回头给你。", "别急。我回头给你。"],
  ];
  for (const [said, want] of cases) {
    const r = await say(t, "喂", { say: said });
    assert.equal(r.text, want, said);
  }
});

test("quotes (#0152): what is recorded as said (central) is the unquoted words", async () => {
  const t = phone();
  await say(t, "喂", { say: "我说：「在呢，你说。」" });
  assert.ok(t.brain.central.since(0).some((e) => e.src === "speech" && e.kind === "say" && e.text === "在呢，你说。"));
});

test("a sentence that begins with a question mark: the streamed voice never gets it (the clause stream swallows it), at the start of the reply or after another sentence", async () => {
  const { ClauseStream } = await import("../src/speech/stream.ts");
  const piecesOf = (text: string): string[] => { const out: string[] = []; const st = new ClauseStream({ maxChars: 120, emit: (x) => out.push(x) }); for (const ch of Array.from(text)) st.push(ch); st.end(); return out; };
  assert.deepEqual(piecesOf("？我是人好吗，只是住你电脑里而已。"), ["我是人好吗，", "只是住你电脑里而已。"]);
  assert.deepEqual(piecesOf("？？我是人好吗，只是住你电脑里而已。"), ["我是人好吗，", "只是住你电脑里而已。"]);
  assert.deepEqual(piecesOf("好的。？我是人好吗，只是住你电脑里而已。"), ["好的。", "我是人好吗，", "只是住你电脑里而已。"]);
  assert.deepEqual(piecesOf("我在。？？？"), ["我在。"]);
  assert.deepEqual(piecesOf("啊？我是人好吗"), ["啊？", "我是人好吗"], "a question mark after a word stays: it is how a question is said");
});

// ---------- #0152, review0152: the hang-up gate, the filter's false hits, retry, behind-the-scenes words, long numbers ----------

test("end_call done (fast): 「回头再说」「挂了」 are not goodbyes — a sentence with them and a done does not hang up; a real goodbye still does", async () => {
  for (const said of ["这事回头再说吧。", "那个订单挂了，我再查。", "先这样，我再查一下。", "下次聊这个吧，我先去查。", "回头聊，我先去查。", "这事我稍后再联系你，我先查。"]) {
    const t = phone({ recipe: "fast" });
    await say(t, "喂", { say: "喂" });
    const r = await say(t, "订好了吗", { sayBefore: said, tool: end("done") });
    assert.equal(r.ended, undefined, said);
    assert.ok(t.logs.some((l) => l.msg === "speech end_call" && l.allowed === false && l.reason === "done"), said);
  }
  const t = phone({ recipe: "fast" });
  await say(t, "喂", { say: "喂" });
  assert.equal((await say(t, "订好了吗", { sayBefore: "订好了，先这样，拜拜。", tool: end("done") })).ended, true);
});

test("runner nuisance: needs her own closing line like done does; 「嗯，那我先不订了。」 does not hang up, 「不方便，再见。」 does", async () => {
  for (const [said, hung] of [["嗯，那我先不订了。", false], ["不方便，再见。", true]] as const) {
    const t = phone();
    assert.equal(t.brain.armRunner(card()).ok, true);
    const line = t.brain.takeRunner()!;
    await line.prepare({ phone: true });
    await runnerSay(t, line, "你好 这里是餐厅", { say: "你好，我是替 Ada 打电话的 AI 助手。" });
    const r = await runnerSay(t, line, "我们有一个优惠活动", { sayBefore: said, tool: end("nuisance") });
    assert.equal(r.ended === true, hung, said);
  }
});

test("narration filter (#0152, review0152): ordinary sentences that start like the read-out ones are said (the reviewer's five and five more)", async () => {
  const t = phone();
  for (const ok of [
    "认真问你一件事，这周末有空吗。", "随口一句话，别当真。", "我愣了一下，没想到你会这么说。", "我停了一下，你说吧。", "语气偏冲了点，你别介意。",
    "我顿了一下才反应过来，你说得对。", "随口问问，你们周末去哪儿玩？", "这句话我认真想过，还是觉得该去。", "闹钟设定好了，明早七点叫你。", "我得把语气放软一点再跟他说。",
  ]) {
    const r = await say(t, "喂", { say: ok });
    assert.equal(r.text, ok, ok);
  }
});

test("clause stream (#0152, review0152): a leading question mark is swallowed in the streamed voice only: 「我说：？？…」 is the one place it got through and is cut there; the whole-text path leaves 「？你说啥」", async () => {
  const t = phone();
  assert.equal((await say(t, "喂", { say: "？你说啥" })).text, "？你说啥");
});

test("a reply that is all rules read out: she is asked once more, and what the retry says is said; if that is empty too she says 「这个我拿不准」, not 「再问一遍」", async () => {
  const t = phone();
  const p = t.brain.speechLine()!.say("你是不是AI啊");
  await (await sessionWith(t, "speech")).play({ say: "随口问，在设定里回他。" });
  const retry = await sessionWith(t, "speech");
  assert.ok(retry.sent.at(-1)!.text.includes(B.speech.retryCue), "the second message carries the cue");
  await retry.play({ say: "我是人好吗，只是住你电脑里而已。" });
  assert.equal((await p).text, "我是人好吗，只是住你电脑里而已。");
  assert.equal(t.logs.filter((l) => l.msg === "speech turn").length, 2, "two turns, no more");
  const u = phone();
  const q = u.brain.speechLine()!.say("你是不是AI啊");
  await (await sessionWith(u, "speech")).play({ say: "随口问，在设定里回他。" });
  await (await sessionWith(u, "speech")).play({ say: "按设定回，别跳出来。" });
  assert.equal((await q).text, B.speech.unsureLine);
  assert.equal(u.logs.filter((l) => l.msg === "speech turn").length, 2, "asked once, not again");
  assert.ok(!(await q).text.includes("再问"), "it does not ask him to say it again");
});

test("a turn that fails (an error) still says the old 「卡住了」 line: retry is for what the filter took out, not for an error", async () => {
  const t = phone();
  const p = t.brain.speechLine()!.say("喂");
  await (await sessionWith(t, "speech")).play({ fail: "api_error" });
  assert.equal((await p).text, B.speech.stuckLine);
});

test("behind-the-scenes words (#0152, review0152): a sentence that says 人格底子 / 快路 / 快线 / persona / 常备的底 is not said", async () => {
  const t = phone();
  for (const gone of ["我看的是人格底子里写的那条。", "这个快路我还没开完呢。", "我在 persona-lite 里看到的。", "常备的底是三点前备的。", "这个快路那边还在改。"]) {
    const r = await say(t, "喂", { say: `好的，我去查一下。${gone}` });
    assert.equal(r.text, "好的，我去查一下。", gone);
  }
});

test("long numbers (#0152, review0152): a run of eight or more digits is not said (a phone number, an order number), whoever's; times, days, dates and prices are", async () => {
  const t = phone();
  for (const blocked of ["他的号码是 0412 345 678，你记一下。", "打 +61 45 000 111 找他。", "订单号是 202611301。", "号码 0412-345-678。"]) {
    const r = await say(t, "喂", { say: `好的。${blocked}` });
    assert.ok(r.text.startsWith("好的。"), blocked);
    assert.ok(!/\d[\d\s\-()]{6,}\d/.test(r.text) && !hasLongNumber(r.text), `a long number was said: ${r.text}`);   // the number goes: the filter before it may take just the digits, or the sentence goes
  }
  assert.equal((await say(t, "喂", { say: "2026-11-30 那天可以。" })).text, "11月30号 那天可以。", "a date is not a number to hold back (the line turns it into 11月30号 as it always did)");
  for (const ok of ["三点前给你。", "7号我去。", "11月30号下午3点半。", "大概三四百块，3.5 折吧。", "12:45 见。", "一共 1,234,567 个，开玩笑的。", "第 2026 号。"]) {
    const r = await say(t, "喂", { say: ok });
    assert.equal(r.text, ok, ok);
  }
});

test("brief scrub (#0152, review0152): a line with a long number in it goes, the owner's or not; ordinary figures stay", () => {
  const r = scrub("三只松鼠 6.5 小时 162 播\n他的号码 0412 345 678\n订单 202611301\n11-29 21:08 点的\n2026-11-30 零点开放", [OWNER_WA]);
  assert.equal(r.text, "三只松鼠 6.5 小时 162 播\n11-29 21:08 点的\n2026-11-30 零点开放");
  assert.equal(r.removed, 2);
});

test("behind-the-scenes words (#0152, review0152): 「快线」 alone is an ordinary word (the airport express) and is said as it is", async () => {
  const t = phone();
  assert.equal((await say(t, "喂", { say: "我坐机场快线过去。" })).text, "我坐机场快线过去。");
});

test("closing words (#0152, review0152): only a real goodbye lets a done through, in either language; 「先这样」「回头聊」「下次聊」 and their English are not goodbyes", async () => {
  const en = (await import("../src/lang/en/index.ts")).en.brain.forms.speech.closing;
  for (const g of ["bye", "Goodbye, then.", "good night"]) assert.ok(en.test(g), `en: ${g}`);
  for (const n of ["I will get back to you later on that.", "talk to you later about it", "catch you later, I will check first", "that's all for now on the order", "speak soon about it"]) assert.ok(!en.test(n), `en: ${n}`);
  for (const g of ["拜拜", "再见", "好，再见。", "bye", "晚安", "稍后再联系。谢谢，再见。"]) assert.ok(B.forms.speech.closing.test(g), g);
  for (const n of ["先这样，我再查一下。", "回头聊，我先去查。", "下次聊这个吧，我先去查。", "回头再说", "订单挂了", "这事我稍后再联系你，我先查。", "稍后再联系你"]) assert.ok(!B.forms.speech.closing.test(n), n);
});

test("end_call done (fast): 「稍后再联系。谢谢，再见。」 hangs up (it ends in a goodbye); 「这事我稍后再联系你，我先查。」 alone does not", async () => {
  const t = phone({ recipe: "fast" });
  await say(t, "喂", { say: "喂" });
  assert.equal((await say(t, "订好了吗", { sayBefore: "这事我稍后再联系你，我先查。", tool: end("done") })).ended, undefined);
  assert.equal((await say(t, "嗯", { sayBefore: "稍后再联系。谢谢，再见。", tool: end("done") })).ended, true);
});

// #0156: the fast call's region has an empty central of its own, so what he said (recorded on main's central) never reached the model;
// only the cue "he just said the line above" did. The wire path: brain.fastCall -> makeFastRegion -> region.wake.
test("fast call (#0156): the model is sent what he said, in the turn itself; the full recipe's cue is as it was", async () => {
  const t = phone({ recipe: "fast" });
  await say(t, "喂", { say: "喂" });
  await say(t, "我明天晚上想订位置", { say: "好的" });
  const sent = speechSessions(t).at(-1)!.sent.map((m) => m.text).join("\n");
  assert.ok(sent.includes("我明天晚上想订位置"), "the fast model hears his words: " + sent);
  assert.ok(t.brain.central.since(0).some((e) => e.kind === "input" && e.text === "我明天晚上想订位置"), "main still records it");
  const u = phone();
  await say(u, "我明天晚上想订位置", { say: "好的" });
  const sentFull = speechSessions(u).at(-1)!.sent.map((m) => m.text).join("\n");
  assert.ok(sentFull.includes(B.speech.cue) && !sentFull.includes("我明天晚上想订位置"), "full: only the cue, his words come from central");
});

// #0160 (12-01 20:35, 20:37): on the fast line he asked 「你现在是完全体还是那个快的？」 and it said 「我这边不太懂那些」; he asked it to look at
// WeChat and it said 「我这边看不了手机」. Its handbook told it never to say it was another (fast) mind, and to say plainly what no tool could do.
// Now the handbook says it is the fast line, what the whole of her can do, and that whatever its three tools cannot do goes back by hand_off
test("fast handbook (#0160): it knows it is the fast line, what the whole of her can do, and hands back what it cannot — in either language", async () => {
  const zh = (await import("../src/lang/zh/brain.ts")).speech.fast.manual;
  const en = (await import("../src/lang/en/brain.ts")).speech.fast.manual;
  assert.match(zh, /快线/);
  assert.match(zh, /问起就照实说/);
  assert.match(zh, /看手机微信/);
  assert.match(zh, /做不到的，一律 hand_off 交回去/);
  assert.match(zh, /不说「看不了」/);
  assert.doesNotMatch(zh, /不说自己是另一个脑子、快脑子/, "the rule that made it deny being the fast line is gone");
  assert.doesNotMatch(zh, /没有工具能做到的就直说/, "nor the one that made it refuse");
  assert.match(en, /fast line/);
  assert.match(en, /WeChat/);
  assert.match(en, /say so if asked/);
  assert.match(en, /cannot do, hand_off back/);
  assert.match(en, /never say "I can't see that"/);
  assert.doesNotMatch(en, /Do not say you are another mind, a fast mind/);
  assert.doesNotMatch(en, /where no tool can do it, say so/);
  assert.equal(B.speech.fast.manual.includes("{{me}}"), false, "nothing left that the call does not fill in ({{owner}} is the only one)");
});
