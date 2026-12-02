// #0165: the fast phone line, from the calls of 12-02 00:01–00:19.
// - her reading of what she hears said out loud at the start of a turn (「他说的是英文留言提示音，像是语音信箱……我按底子里的口气……」)
// - a when / how-many question answered with a day nothing had said: those turns bring a word to look it up or hand it off
// - what main did meanwhile (a message it sent) is told to the next turn of a fast call
// - end_call done let through two lines after the other end asked to talk on
// - a call to someone on her list who is not the owner: the line, the handbook and the call's note name them; no hand_off
// - the brief made for the call is kept to read afterwards
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flush, makeBrain } from "./helpers.ts";
import type { TestBrain } from "./helpers.ts";
import type { Script } from "../src/kernel/fake.ts";
import type { Chunk, SpeechReply } from "../src/speech/line.ts";
import { writeLastBrief } from "../src/speech/phone.ts";
import { B } from "../src/lang/index.ts";

const dir = mkdtempSync(join(tmpdir(), "hh-0165-"));
const keyFile = join(dir, "key"); writeFileSync(keyFile, "k-test\n");
const personaFile = join(dir, "persona-lite.md"); writeFileSync(personaFile, "我是个嘴硬心软的人。PERSONA-MARK\n");
const briefFile = join(dir, "standing-brief.md"); writeFileSync(briefFile, "最近在剪一条片子。STANDING-MARK\n");
const GUEST = { name: "小贝", owner: false };   // on the test list as a guest, +6155500011

function phone(speech: Record<string, unknown> = {}): TestBrain {
  return makeBrain({ speech: { enabled: true, keyFile, model: "haiku", fast: { personaFile, briefFile }, ...speech } });
}
async function sessionWith(t: TestBrain) {
  for (let i = 0; i < 50; i++) {
    const s = t.driver.sessions.filter((x) => x.id === "speech" && !x.closed).at(-1);
    if (s && s.sent.length && !s.busy && (s as unknown as { answered: number }).answered < s.sent.length) return s;
    await flush();
  }
  throw new Error("no pending message for speech");
}
async function say(t: TestBrain, heard: string, script: Script): Promise<SpeechReply> {
  const p = t.brain.speechLine()!.say(heard);
  await (await sessionWith(t)).play(script);
  return p;
}
/** A streamed turn: the words come piece by piece, as the voice gets them */
async function sayStreamed(t: TestBrain, heard: string, pieces: string[]): Promise<{ r: SpeechReply; chunks: string[] }> {
  const chunks: string[] = [];
  const p = t.brain.speechLine()!.say(heard, { onChunk: (c: Chunk) => { chunks.push(c.text); } });
  const k = await sessionWith(t);
  for (const x of pieces) k.emitRaw({ type: "say-part", text: x });
  k.emitRaw({ type: "say", text: pieces.join("") });
  k.emitRaw({ type: "turn-end", ok: true, usage: { contextTokens: 0, cacheRead: 0, cacheWrite: 0, output: 0 } });
  return { r: await p, chunks };
}
const lastSent = (t: TestBrain): string => t.driver.sessions.filter((x) => x.id === "speech").at(-1)!.sent.at(-1)!.text;
const end = (reason: string): Script["tool"] => ({ name: "end_call", args: { reason } });

// the reply of 12-02 00:02, word for word
const VOICEMAIL_REPLY = ["他说的是英文留言提示音，", "像是语音信箱，", "不是真人在跟我聊。", "我按底子里的口气，", "简短接一句，", "别绕。", "喂，我在呢。", "你那边好像是录音的提示音，", "是不是在测留言功能？"];

test("#0165 narration: her reading of a voicemail and her plan for the answer are not said, the answer is (streamed)", async () => {
  const t = phone({ recipe: "fast" });
  const { r, chunks } = await sayStreamed(t, "please record your message.", VOICEMAIL_REPLY);
  const said = chunks.join("");
  assert.equal(said, "喂，我在呢。你那边好像是录音的提示音，是不是在测留言功能？");
  assert.equal(r.text.includes("他说的是"), false);
  assert.ok(t.logs.some((l) => l.msg === "speech narration dropped"));
});

test("#0165 narration: the same reply whole (the command line) loses the same two sentences", async () => {
  const t = phone({ recipe: "fast" });
  const r = await say(t, "please record your message.", { say: VOICEMAIL_REPLY.join("") });
  assert.equal(r.text, "喂，我在呢。你那边好像是录音的提示音，是不是在测留言功能？");
});

test("#0165 narration: a first sentence opening on 他说 that only passes on what someone said is held to its end and said whole", async () => {
  const t = phone({ recipe: "fast" });
  const { chunks } = await sayStreamed(t, "他怎么说", ["他说明天来，", "让你别等了。", "你早点睡吧。"]);
  assert.equal(chunks.join(""), "他说明天来，让你别等了。你早点睡吧。");
  const u = phone({ recipe: "fast" });
  const r = await say(u, "他怎么说", { say: "他说明天来，让你别等了。" });
  assert.equal(r.text, "他说明天来，让你别等了。");
  const v = phone({ recipe: "fast" });   // never ended by a mark: what there is is said at the end of the turn
  assert.equal((await sayStreamed(v, "他怎么说", ["他说明天来"])).chunks.join(""), "他说明天来");
});

test("#0165 narration (review0165): 底子 or 口气 in words said to him are left — only her own plan, anchored, goes", async () => {
  for (const ok of ["他底子里是个好人，你别担心。", "我按你说的口气来，短一点。", "她说话的口气挺冲的。"]) {
    const t = phone({ recipe: "fast" });
    assert.equal((await say(t, "你怎么看", { say: ok })).text, ok, ok);
    const u = phone({ recipe: "fast" });
    assert.equal((await sayStreamed(u, "你怎么看", ok.split(/(?<=，)/))).chunks.join(""), ok, `${ok} (streamed)`);
  }
});

test("#0165 fact cue: a when / how-many line brings the word to look it up; other lines do not; the full recipe is as before", async () => {
  const t = phone({ recipe: "fast" });
  await say(t, "最近什么时候发的？", { say: "我得查一下。" });
  assert.ok(lastSent(t).includes(B.speech.fast.factCue), lastSent(t));
  await say(t, "嗯，好的", { say: "嗯。" });
  assert.ok(!lastSent(t).includes(B.speech.fast.factCue));
  assert.equal(t.logs.filter((l) => l.msg === "speech fact cue").length, 1);
  const u = phone();
  await say(u, "最近什么时候发的？", { say: "我想想。" });
  assert.ok(!lastSent(u).includes(B.speech.fast.factCue), "the full recipe reads main's record itself");
});

test("#0165 main's messages: what main sent while the call is up is told on the next turn, once; a message to the call itself is not", async () => {
  const t = phone({ recipe: "fast" });
  await say(t, "喂", { say: "喂，在呢。" });
  const c = t.brain.central;
  c.append(0, "main", "note", "（发给 小贝）你现在方便接电话吗？", { sent: true, to: "+6155500011", name: "小贝" });
  c.append(0, "main", "note", "（发给 ada）那通我来打", { sent: true, to: "ada", name: "ada" });   // through the voice channel: a report
  await say(t, "你问她了吗", { say: "问了。" });
  const sent = lastSent(t);
  assert.ok(sent.includes(B.speech.fast.mainDidCue("（发给 小贝）你现在方便接电话吗？")), sent);
  assert.ok(!sent.includes("那通我来打"), "the owner's own report comes as a report");
  await say(t, "好", { say: "嗯。" });
  assert.ok(!lastSent(t).includes("方便接电话"), "told once");
});

test("#0165 end_call done: not while one of the last lines asks to talk on; a goodbye of theirs still ends it", async () => {
  const t = phone({ recipe: "fast" });
  await say(t, "你不跟我多聊一会儿吗？", { say: "可以呀，多聊一会儿。" });
  const r = await say(t, "嗯，有段时间没玩了。", { sayBefore: "好呀，那晚安。", tool: end("done") });
  assert.equal(r.ended, undefined, "not hung up");
  assert.ok(t.logs.some((l) => l.msg === "speech end_call" && l.allowed === false));
  assert.ok(t.brain.speechLine()!.inCall);
  const r2 = await say(t, "好，拜拜", { say: "拜拜。", tool: end("bye") });
  assert.equal(r2.ended, true);
});

test("#0165 end_call done: with no ask to talk on in the last lines it goes as before", async () => {
  const t = phone({ recipe: "fast" });
  await say(t, "订好了", { say: "好。" });
  const r = await say(t, "嗯", { sayBefore: "那就这样，再见。", tool: end("done") });
  assert.equal(r.ended, true);
});

test("#0165 who: a call with someone on her list who is not the owner — the line marks them, the handbook names them, no hand_off, the note says who", async () => {
  const t = phone({ recipe: "fast" });
  t.brain.speechLine()!.expect({ ...GUEST, via: "list", last4: "0011" });
  await say(t, "Hey, can you hear me?", { say: "听得见。" });
  const s = t.driver.sessions.filter((x) => x.id === "speech").at(-1)!;
  assert.ok(s.spec.systemAppend.includes("跟小贝打电话") && !s.spec.systemAppend.includes("ada"), "the handbook is about her");
  assert.ok((s.spec.systemTail ?? "").includes(B.speech.fast.otherNote("小贝", "ada")));
  assert.ok(!(s.spec.systemTail ?? "").includes("STANDING-MARK"), "review0165: none of the owner's brief");
  assert.deepEqual(s.spec.tools.map((x) => x.name), ["end_call"], "review0165: no hand_off, no recall");
  t.brain.central.append(0, "main", "note", "（发给 小贝）MAIN-MARK", { sent: true, to: "+6155500011", name: "小贝" });
  await say(t, "你在干嘛", { say: "在聊天呀。" });
  for (const x of s.sent) assert.ok(!x.text.includes("STANDING-MARK") && !x.text.includes("MAIN-MARK"), x.text);
  const heard = t.brain.central.since(0).find((e) => e.kind === "input" && e.text === "Hey, can you hear me?")!;
  assert.equal(heard.meta?.from, "小贝");
  await t.brain.speechLine()!.hangup("far-end");
  const note = t.brain.central.since(0).filter((e) => e.src === "speech" && e.kind === "note").at(-1)!;
  assert.ok(note.text.includes("小贝") && !note.text.includes("ada"), note.text);
});

test("#0165 who (review0165 round 2): a guest asking when gets told not to guess, not to look it up; the handbook's note says what she may say", async () => {
  const t = phone({ recipe: "fast" });
  t.brain.speechLine()!.expect({ ...GUEST, via: "list", last4: "0011" });
  await say(t, "上次是什么时候？", { say: "这个我不知道。" });
  const turn = lastSent(t);
  assert.ok(turn.includes(B.speech.fast.factCueOther), turn);
  assert.ok(!turn.includes("hand_off") && !turn.includes("recall"), turn);
  const tail = t.driver.sessions.filter((x) => x.id === "speech").at(-1)!.spec.systemTail ?? "";
  const note = B.speech.fast.otherNote("小贝", "ada");
  assert.ok(tail.includes(note) && !note.includes("hand_off") && !note.includes("recall"), note);
  assert.ok(note.includes("不知道就说不知道") && note.includes("我记下了"), note);
});

test("#0165 who: the owner's own call is as before (hand_off, the owner named); the next call does not keep the last one's person", async () => {
  const t = phone({ recipe: "fast" });
  t.brain.speechLine()!.expect({ name: "ada", owner: true });
  await say(t, "喂", { say: "在。" });
  const s = t.driver.sessions.filter((x) => x.id === "speech").at(-1)!;
  assert.deepEqual(s.spec.tools.map((x) => x.name).sort(), ["end_call", "hand_off", "recall"]);
  assert.equal(t.brain.central.since(0).find((e) => e.kind === "input")!.meta?.from, "ada");
});

test("#0165 who (review0165): a call to someone not the owner with a goal: the goal and facts only, no brief from her memory", async () => {
  const t = phone({ recipe: "fast" });
  assert.deepEqual(t.brain.armRecipe({ recipe: "fast", goal: "打个招呼 GOAL-MARK", facts: "FACTS-MARK", to: "+6155500011" }), { ok: true });
  t.brain.speechLine()!.expect(t.brain.whoIsNumber("+6155500011"));
  await say(t, "喂", { say: "喂，是我。" });
  const tail = t.driver.sessions.filter((x) => x.id === "speech").at(-1)!.spec.systemTail ?? "";
  assert.ok(tail.includes("GOAL-MARK") && tail.includes("FACTS-MARK"), tail);
  assert.ok(!tail.includes("STANDING-MARK"), tail);
  assert.equal(t.logs.some((l) => String(l.msg).startsWith("speech brief")), false, "no brief made for it");
});

test("#0165 who: a number is the person on the list it belongs to; another number is unknown, by its last four digits", () => {
  const t = phone();
  assert.deepEqual(t.brain.whoIsNumber("+6155500011"), { ...GUEST, via: "list", last4: "0011" });
  assert.deepEqual(t.brain.whoIsNumber("+6155500010"), { name: "ada", owner: true, via: "list", last4: "0010" });
  assert.deepEqual(t.brain.whoIsNumber("+6155509999"), { name: B.speech.phone.unknownCaller("9999"), owner: false, via: "unknown", last4: "9999" });
});

test("#0165 who (review0165): a number on phone.allow her list does not know is the owner's, as before, with a warning in the log", async () => {
  const t = phone({ recipe: "fast", voice: { phone: { allow: ["+6155509999"] } } });
  const who = t.brain.whoIsNumber("+6155509999");
  assert.deepEqual(who, { name: "ada", owner: true, via: "allow", last4: "9999" });
  t.brain.speechLine()!.expect(who);
  const warn = t.logs.find((l) => l.level === "warn" && String(l.msg).includes("phone.allow"))!;
  assert.ok(warn, "warned");
  assert.equal(warn.last4, "9999");
  assert.equal(JSON.stringify(warn).includes("+6155509999"), false, "not the whole number");
  await say(t, "喂", { say: "在。" });
  assert.deepEqual(t.driver.sessions.filter((x) => x.id === "speech").at(-1)!.spec.tools.map((x) => x.name).sort(), ["end_call", "hand_off", "recall"]);
});

test("#0165 keyterms: the config's words and the names on her list, once each, no numbers", () => {
  const t = phone();
  const k = t.brain.phoneKeyterms(["阿甲", "ada", " "]);
  assert.deepEqual(k, ["阿甲", "ada", "小贝"]);
});

test("#0165 the brief made for a call is kept next to the standing one, each call over the last", () => {
  const state = mkdtempSync(join(tmpdir(), "hh-0165-state-"));
  const f = writeLastBrief(state, { briefFile: "phone/standing-brief.md" }, "第一份");
  writeLastBrief(state, { briefFile: "phone/standing-brief.md" }, "第二份");
  assert.equal(f, join(state, "phone", "brief-last.md"));
  assert.ok(existsSync(f));
  assert.equal(readFileSync(f, "utf8"), "第二份\n");
});

test("#0165 keyterms: the worker is sent the words (the config's alone when hhd gives none)", async () => {
  const { workerConfigFor } = await import("../src/voice/server.ts");
  const { speechCfg } = await import("../src/config.ts");
  const vc = speechCfg({ speech: { voice: { asrKeyterms: ["阿甲"] } as never } }).voice;
  assert.deepEqual(workerConfigFor(vc, dir, true).asrKeyterms, ["阿甲"]);
  assert.deepEqual(workerConfigFor(vc, dir, true, ["阿甲", "小贝"]).asrKeyterms, ["阿甲", "小贝"]);
  assert.deepEqual(workerConfigFor(speechCfg({}).voice, dir, false).asrKeyterms, []);
});

// #0103b (review0103b): anyone may ring in, so "the owner's number" is the whole number: not its last nine digits
// (the numbers are put together here from short pieces: no long number is written out in the file)
test("#0103b who: a number on phone.allow is the owner's by the whole number (written with spaces, 00, +61 0 or a local 0 all alike); the same last nine digits under another country are a stranger", () => {
  const body = ["555", "00", "111"].join("");   // 8 digits
  const at = (head: string) => head + body;
  const who = (allow: string, caller: string) => phone({ voice: { phone: { allow: [allow] } } }).brain.whoIsNumber(caller);
  const caller = at("+61");
  for (const a of [at("+61"), `+61 ${body.slice(0, 3)} ${body.slice(3)}`, at("0061"), at("+61 0"), at("0"), `+61-${body.slice(0, 4)}-${body.slice(4)}`]) assert.equal(who(a, caller).owner, true, a);
  const other = who(at("+61"), at("+44"));   // another country, the rest the same
  assert.equal(other.owner, false);
  assert.equal(other.via, "unknown");
  assert.equal(who(at("+61"), at("+1")).owner, false);
  assert.equal(who(at("+61"), at("+61").replace(/.$/, "2")).owner, false);
  assert.equal(who(at("+61"), at("+610")).owner, true, "+61 0… is +61…");
});
