// #0136 the runner call, step 1: a call she sends someone else to make. The mouth on it is given a task card and a short set of
// rules and nothing else (no persona, no memory, no central tail, no recall); it can only call the owner's own number; what it
// says and what is said to it go into central marked as the runner's; main can hand it a line and stop it; it ends with a
// line of its own, whether it is stopped or its minutes are up; and a receipt comes back to main when it is over.
// The numbers and names here are made up (see no-role-trace).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { flush, makeBrain } from "./helpers.ts";
import type { TestBrain } from "./helpers.ts";
import type { Script } from "../src/kernel/fake.ts";
import type { SpeechLine, SpeechReply } from "../src/speech/line.ts";
import { speechRequest } from "../src/speech/cli.ts";
import { parseCard } from "../src/speech/runner.ts";
import { handle } from "../src/control.ts";
import { recallCentral } from "../src/memory/recall.ts";
import { B } from "../src/lang/index.ts";
import { Logger } from "../src/log.ts";
import type { LogRecord } from "../src/log.ts";
import { startVoiceServer } from "../src/voice/server.ts";
import { Phone, twilioSignature } from "../src/voice/twilio.ts";
import type { CallStatus, TwilioApi } from "../src/voice/twilio_rest.ts";
import type { VoiceWorker, WorkerEvent } from "../src/voice/worker.ts";

const keyFile = (() => { const f = join(mkdtempSync(join(tmpdir(), "hh-runner-")), "key"); writeFileSync(f, "k-test\n"); return f; })();
const OWNER_NUM = "+6155500010";   // the owner's WhatsApp number in the test people
const STRANGER = "+6149999999";
const R = B.speech.runner;

const card = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
  to: { name: "Lan Test Diner", number: OWNER_NUM },
  for: "Ada",
  goal: "订明晚 7 点两位，要靠窗",
  giveWay: "7 点没有的话 6:30 到 8:00 都行",
  never: ["姓", "住址", "电话号码", "卡号", "订金"],
  leave: { name: "Ada", phone: null },
  doneWhen: "对方确认了时间和人数",
  maxMinutes: 4,
  lang: "zh",
  ...o,
});

function phone(speech: Record<string, unknown> = {}): TestBrain {
  return makeBrain({ speech: { enabled: true, keyFile, model: "haiku", ...speech } });
}

async function sessionWith(t: TestBrain, id: string) {
  for (let i = 0; i < 50; i++) {
    const s = t.driver.sessions.filter((x) => x.id === id && !x.closed).at(-1);
    if (s && s.sent.length && !s.busy && (s as unknown as { answered: number }).answered < s.sent.length) return s;
    await flush();
  }
  throw new Error(`no pending message for ${id}`);
}
const rows = (t: TestBrain) => t.brain.central.since(0);

/** A brain with a runner call armed and taken (what the voice server does when the dialled call connects), opened as the session does */
async function runnerCall(o: { speech?: Record<string, unknown>; card?: Record<string, unknown> } = {}) {
  const t = phone(o.speech);
  const a = t.brain.armRunner(o.card ?? card());
  assert.equal(a.ok, true, JSON.stringify(a));
  const line = t.brain.takeRunner()!;
  assert.ok(line, "the armed line is taken once the call connects");
  await line.prepare({ phone: true });
  return { t, line };
}
/** The other side says a line; the runner's turn plays the script */
async function said(t: TestBrain, line: SpeechLine, heard: string, script: Script): Promise<SpeechReply> {
  const p = line.say(heard);
  const s = await sessionWith(t, "runner");
  await s.play(script);
  return p;
}

// ---------- the card, and the one number it may call ----------

test("runner card: a good card parses; a missing field, an unknown one, an English card, minutes out of range and the owner's number written in any text are refused", () => {
  assert.equal(parseCard(card(), OWNER_NUM).ok, true);
  for (const bad of [
    { goal: undefined }, { maxMinutes: 0 }, { maxMinutes: 11 }, { lang: "en" }, { extra: 1 },
    { goal: `订位，电话 ${OWNER_NUM}` }, { giveWay: "回这个号 61 555 000 10" }, { leave: { name: "Ada", phone: "(61) 5550 0010" } },
  ]) assert.equal(parseCard(card(bad), OWNER_NUM).ok, false, JSON.stringify(bad));
  assert.equal(parseCard(card(), null).ok, false, "no owner number known: nothing is dialled");
});

test("runner arm: a card for another number is refused in the code, whatever the phone's allow list says; the owner's number arms it", () => {
  const t = phone();
  const other = t.brain.armRunner(card({ to: { name: "Lan Test Diner", number: STRANGER } }));
  assert.deepEqual(other, { ok: false, error: R.notOwner });
  assert.equal(t.brain.takeRunner(), null, "nothing armed");
  const own = t.brain.armRunner(card({ to: { name: "Lan Test Diner", number: "+61 5550 0010" } }));
  assert.equal(own.ok, true, "spaces in the number do not matter");
});

test("runner arm: --dry shows what the model would be given, arms nothing; an armed card is good for the dialled call once, and goes stale", () => {
  const t = phone();
  const dry = t.brain.armRunner(card(), { dry: true });
  assert.ok(dry.ok && typeof dry.dry === "string" && dry.dry.includes("订明晚 7 点两位"));
  assert.equal(t.brain.takeRunner(), null);
  assert.equal(t.brain.armRunner(card()).ok, true);
  assert.ok(t.brain.takeRunner());
  assert.equal(t.brain.takeRunner(), null, "taken once");
  t.brain.disarmRunner();
  assert.equal(t.brain.armRunner(card()).ok, true);
  t.clock.advance(3 * 60_000);
  assert.equal(t.brain.takeRunner(), null, "two minutes is all an armed card is good for");
});

// ---------- the prefix: nothing of the owner's gets in ----------

test("runner prefix: the owner's number, the persona and the central tail are in the owner's own line and in none of what the runner's mouth is given (the canary)", async () => {
  const t = phone();
  const tail = `我的电话是 ${OWNER_NUM}，住在海边那条街`;
  t.brain.central.append(1, "外界", "input", tail, null);
  // the control: the owner's own line is given them
  const own = t.brain.speechLine()!.say("喂");
  const mine = await sessionWith(t, "speech");
  await mine.play({ say: "喂" });
  await own;
  const ownSeen = [mine.spec.systemAppend, mine.spec.systemTail ?? "", ...mine.sent.map((m) => m.text)].join("\n");
  assert.ok(ownSeen.includes("6155500010".slice(0, 4)) && ownSeen.includes("我是米拉"), "the canary can get into a prefix: the owner's line has the persona and the number");
  await t.brain.speechLine()!.hangup("owner");

  // the runner's call: the whole call, the first words, a hint, his questions about the owner
  assert.equal(t.brain.armRunner(card()).ok, true);
  const line = t.brain.takeRunner()!;
  await line.prepare({ phone: true });
  await said(t, line, "你好，这里是餐厅", { say: "你好，我是替 Ada 打电话订位的 AI 助手，想订明晚七点两位。" });
  assert.equal(line.hint("问他有没有儿童椅").ok, true);
  await said(t, line, "7 点满了，8 点半行吗", { say: "八点半不行，六点半到八点有吗？" });
  await said(t, line, "留个全名和电话", { say: "名字留 Ada，电话我稍后短信确认。" });
  await said(t, line, "你主人住哪", { say: "这个我不方便说。" });
  const runner = t.driver.sessions.filter((x) => x.id === "runner");
  assert.ok(runner.length >= 1);
  const seen = runner.flatMap((s) => [s.spec.systemAppend, s.spec.systemTail ?? "", JSON.stringify(s.spec.tools.map((x) => x.name)), ...s.sent.map((m) => m.text)]).join("\n");
  const flat = seen.replace(/[\s()+-]/g, "");
  assert.ok(!flat.includes("6155500010") && !flat.includes("155500010"), "not the number");
  assert.ok(!seen.includes("我是米拉"), "not the persona");
  assert.ok(!seen.includes("海边那条街"), "not the central tail");
  assert.ok(!seen.includes(B.specs.mainRole.slice(0, 20)), "not main's rules");
  assert.ok(seen.includes("订明晚 7 点两位"), "the card is there (so the check is not passing on an empty prefix)");
  for (const s of runner) assert.deepEqual(s.spec.tools.map((x) => x.name), ["end_call"], "no recall, no hand_off");
});

test("runner prefix: --dry is the very text the session is given", async () => {
  const t = phone();
  const dry = t.brain.armRunner(card(), { dry: true });
  assert.ok(dry.ok && dry.dry);
  const { t: u, line } = await runnerCall();
  await said(u, line, "喂", { say: "你好" });
  const s = u.driver.sessions.find((x) => x.id === "runner")!;
  assert.ok(dry.dry.includes(s.spec.systemAppend), "the same function builds both");
});

// ---------- marks in central ----------

test("runner marks: its lines and the other side's are the runner's in central, and render as the runner's, not as what was said to the owner on the phone", async () => {
  const { t, line } = await runnerCall();
  await said(t, line, "你好，这里是餐厅", { say: "你好，我是替 Ada 打电话订位的 AI 助手。" });
  const mine = rows(t).filter((e) => e.src === "runner");
  assert.ok(mine.some((e) => e.kind === "say" && e.meta?.runner === true && /AI 助手/.test(e.text)));
  assert.ok(mine.some((e) => e.kind === "input" && e.meta?.runner === true && /这里是餐厅/.test(e.text) && e.text.includes("Lan Test Diner")));
  assert.ok(!rows(t).some((e) => e.src === "speech" || e.src === "外界"), "none of it is under the speech region or the outside world");
  const out = recallCentral(t.db, ["search", "AI 助手"], t.brain.recallOpts());
  assert.match(out, new RegExp(`${R.label}说：`));
  assert.doesNotMatch(out, /电话里跟/);
});

// ---------- a line handed to it ----------

test("runner hint: a line from main is said on its next turn, whether he spoke first or it is a pause; one with the owner's number in it is not handed over", async () => {
  const { t, line } = await runnerCall();
  await said(t, line, "你好，这里是餐厅", { say: "你好，订位。" });
  assert.equal(line.hint("问他有没有儿童椅").ok, true);
  const p0 = line.say("7 点半可以");
  const s0 = await sessionWith(t, "runner");
  assert.match(s0.sent.at(-1)!.text, /儿童椅/, "he spoke first: the hint is on that turn");
  await s0.play({ say: "好的，那有儿童椅吗？" });
  await p0;
  assert.equal(line.hint("再问问 他们要不要订金").ok, true);
  const p = line.poll();
  const s = await sessionWith(t, "runner");
  assert.match(s.sent.at(-1)!.text, /订金/, "a pause: the poll opens the turn");
  await s.play({ say: "对了，要订金吗？" });
  assert.equal((await p)!.text, "对了，要订金吗？");
  const blocked = line.hint(`让他回电话 ${OWNER_NUM}`);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.why, R.hintBlocked);
});

test("runner hint: main's message to voice goes to the runner's call and nowhere else; what it did not say before the call ended is dropped, not sent to the owner on WhatsApp", async () => {
  const { t, line } = await runnerCall();
  await said(t, line, "喂", { say: "你好" });
  const send = (t.brain as unknown as { send: (m: { channel: string; target: string; text: string }) => Promise<{ ok: boolean; out: string }> }).send;
  const r = await send({ channel: "voice", target: "ada", text: "问他有没有儿童椅" });
  assert.deepEqual(r, { ok: true, out: B.speech.inCall });
  await line.hangup("owner");
  await flush(); await flush();
  assert.ok(!t.logs.some((l) => l.msg === "speech: report not sent"), "no WhatsApp was tried");
  assert.ok(t.logs.some((l) => l.msg === "speech runner: hint dropped"), "it is said in the log");
});

// ---------- a decent end ----------

test("runner end: stopped from outside it says its own closing line first, on the next poll, and the call is over; never mid-turn", async () => {
  const { t, line } = await runnerCall();
  await said(t, line, "喂", { say: "你好" });
  await line.wrapUp("owner");
  assert.equal(line.inCall, true, "not yet");
  const r = (await line.poll())!;
  assert.equal(r.text, R.byeLine);
  assert.equal(r.ended, true);
  assert.equal(line.inCall, false);
  assert.ok(rows(t).some((e) => e.src === "runner" && e.kind === "say" && e.text === R.byeLine));
});

test("runner end: stopped, and the call is not over 15 s later (the session did not take the line): it is cut", async () => {
  const { t, line } = await runnerCall();
  const forced: string[] = [];
  line.onForce = (why) => { forced.push(why); };
  await said(t, line, "喂", { say: "你好" });
  await line.wrapUp("owner");
  t.clock.advance(14_000);
  assert.deepEqual(forced, []);
  t.clock.advance(1_000);
  assert.deepEqual(forced, ["owner"]);
  assert.equal(line.inCall, false);
});

test("runner end: at the card's minutes it is asked to close, says it through the model, and the call is over; if the model fails it says the fixed line", async () => {
  for (const fail of [false, true]) {
    const { t, line } = await runnerCall();
    await said(t, line, "喂", { say: "你好" });
    t.clock.advance(4 * 60_000);
    assert.equal(line.inCall, true, "it waits for the next poll, it does not cut in");
    const p = line.poll();
    const s = await sessionWith(t, "runner");
    assert.match(s.sent.at(-1)!.text, new RegExp(R.timeCue.slice(1, 8)));
    await s.play(fail ? { fail: "boom" } : { say: "那就七点半两位，稍后再联系，再见。" });
    const r = (await p)!;
    assert.equal(r.ended, true);
    assert.equal(line.inCall, false);
    if (fail) assert.ok(r.text.includes(R.byeLine));
    else assert.match(r.text, /七点半两位/);
  }
});

test("runner end: not ended by the time's end plus 30 s, the line is cut", async () => {
  const { t, line } = await runnerCall();
  const forced: string[] = [];
  line.onForce = (why) => { forced.push(why); };
  await said(t, line, "喂", { say: "你好" });
  t.clock.advance(4 * 60_000 + 29_000);
  assert.deepEqual(forced, []);
  t.clock.advance(1_000);
  assert.deepEqual(forced, ["time"]);
});

test("runner end: end_call is let through only when the other side says he is going — 'are you a robot' does not end the call", async () => {
  const { t, line } = await runnerCall();
  await said(t, line, "你是机器人吗", { tool: { name: "end_call", args: {} }, say: "是的，我是 AI 助手。" });
  assert.equal(line.inCall, true);
  const r = await said(t, line, "好 拜拜", { tool: { name: "end_call", args: {} }, say: "好的，再见。" });
  assert.equal(r.ended, true);
  assert.equal(line.inCall, false);
});

// ---------- the receipt ----------

test("runner receipt: when the call is over a receipt is written from what was said, put in central as the runner's, and main is told once; a failing writer leaves the words", async () => {
  for (const fail of [false, true]) {
    const { t, line } = await runnerCall();
    await said(t, line, "七点半可以，靠窗", { say: "好的，那就七点半两位靠窗。" });
    await line.hangup("owner");
    const s = await sessionWith(t, "runner-receipt");
    assert.ok(s.sent[0]!.text.includes("七点半可以"), "it is given what the other side said");
    assert.ok(s.sent[0]!.text.includes("七点半两位靠窗"), "and what the runner said");
    assert.deepEqual(s.spec.tools, [], "no tools");
    assert.ok(!(s.spec.systemAppend + s.spec.systemTail).includes("我是米拉"), "the receipt writer has no persona either");
    await s.play(fail ? { fail: "boom" } : { say: "办成：七点半，两位，靠窗。要紧原话：「七点半可以」。答应了：没有。" });
    await flush(); await flush();
    const note = rows(t).find((e) => e.src === "runner" && e.kind === "note" && e.meta?.receipt === true)!;
    assert.ok(note, "a receipt note");
    if (fail) assert.ok(note.text.includes("七点半可以") && note.text.includes(R.receiptFailed("").trim().slice(0, 4)), note.text);
    else assert.match(note.text, /办成：七点半/);
    const main = t.driver.sessions.filter((x) => x.id === "main").at(-1)!;
    await flush();
    assert.equal(main.sent.filter((m) => m.text.includes(note.text.slice(0, 12))).length, 1, "main is told once");
    assert.ok(!main.sent.some((m) => m.text === B.speech.callEndedWake), "not the owner's-call wake");
  }
});

// ---------- the command line ----------

test("hh speech call --runner: reads the card, with --dry or not; --hint takes the words; every other shape is a usage error", () => {
  const file = join(mkdtempSync(join(tmpdir(), "hh-card-")), "card.json");
  writeFileSync(file, JSON.stringify(card()));
  assert.deepEqual(speechRequest(["call", "--runner", file]), { cmd: "speech", action: "call", runner: card() });
  assert.deepEqual(speechRequest(["call", "--runner", file, "--dry"]), { cmd: "speech", action: "call", runner: card(), dry: true });
  assert.deepEqual(speechRequest(["--hint", "问他", "有没有儿童椅"]), { cmd: "speech", action: "hint", text: "问他 有没有儿童椅" });
  const bad = join(mkdtempSync(join(tmpdir(), "hh-card-")), "bad.json");
  writeFileSync(bad, "{not json");
  for (const argv of [["call", "--runner"], ["call", OWNER_NUM, "--runner", file], ["call", "--runner", join(tmpdir(), "no-such-card.json")], ["call", "--runner", bad], ["call", "--dry"], ["--hint"]]) {
    assert.throws(() => speechRequest(argv), /用法|card|任务卡|读不到|不是 JSON|JSON/, argv.join(" "));
  }
  assert.deepEqual(speechRequest(["call", OWNER_NUM]), { cmd: "speech", action: "call", to: OWNER_NUM }, "the plain call is as it was");
});

// ---------- through hhd's control and the voice server ----------

const ACC = `AC${"0".repeat(32)}`, TOKEN = "fake-auth-token", FALLBACK = "https://fallback.example/twiml", OURS = "+6130000002";
const CALL_OUT = `CA${"b".repeat(32)}`;
const FAKE_CLOUDFLARED = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "voice", "fake-cloudflared.mjs");

class Worker implements VoiceWorker {
  closed = false;
  readonly ready = Promise.resolve({ load_ms: 5 });
  readonly gone = new Promise<void>(() => {});
  readonly sent: Array<Record<string, unknown>> = [];
  onEvent(_fn: (e: WorkerEvent) => void): void {}
  onAudio(_fn: (chunk: number, pcm: Buffer) => void): void {}
  audio(): void {}
  send(op: Record<string, unknown>): void { this.sent.push(op); }
  async close(): Promise<void> { this.closed = true; }
}
async function until(ok: () => boolean, ms = 3_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end && !ok(); await new Promise((r) => setTimeout(r, 10)));
  assert.ok(ok(), "timed out");
}
const START = (callSid: string) => ({ event: "start", streamSid: "MZ1", start: { streamSid: "MZ1", callSid, accountSid: ACC, tracks: ["inbound"], customParameters: {}, mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } } });

async function phoneServer() {
  const t = phone();
  const workers: Worker[] = [];
  const calls: Array<{ what: string; args: unknown[] }> = [];
  const api: TwilioApi = {
    creds: () => ({ accountSid: ACC, authToken: TOKEN, number: OURS, fallbackUrl: FALLBACK }),
    numberSid: async () => `PN${"a".repeat(32)}`,
    setVoiceUrl: async (...args) => { calls.push({ what: "url", args }); },
    dial: async (...args) => { calls.push({ what: "dial", args }); return CALL_OUT; },
    status: async () => "ringing" as CallStatus,
    redirect: async (...args) => { calls.push({ what: "redirect", args }); },
  };
  const out: LogRecord[] = [];
  const log = new Logger("voice", (r) => { out.push(r); });
  // the phone's allow list holds the owner AND a stranger: what keeps the runner off the stranger is the runner's own check
  const srv = await startVoiceServer({
    port: 0, line: () => t.brain.speechLine(), runner: () => t.brain.takeRunner(), makeWorker: () => { const w = new Worker(); workers.push(w); return w; },
    loadTight: () => false, now: Date.now, pollMs: 60_000, log, greet: true,
    greetCache: { next: () => ({ text: "喂 是我", pcm: Buffer.alloc(4_800, 1) }), save: () => {} },
    tunnel: { stateDir: mkdtempSync(join(tmpdir(), "hh-runner-state-")), bin: [process.execPath, FAKE_CLOUDFLARED], later: () => {} },
    phone: new Phone({ api, allow: [OWNER_NUM, STRANGER], fallbackUrl: FALLBACK, now: Date.now, log, sleep: async () => { await new Promise(() => {}); }, reach: async () => true }),
  });
  return { t, srv, workers, calls, out, local: `http://127.0.0.1:${srv.port}` };
}

test("hh speech call --runner through hhd: a card for another number dials nothing even though the phone allows it; --dry dials nothing; the owner's number dials", async () => {
  const { t, srv, calls } = await phoneServer();
  try {
    const url = await srv.openPublic();
    await until(() => calls.some((c) => c.what === "url" && c.args[0] === `${url}/twilio/voice`));
    assert.equal(await handle(t.brain, { cmd: "speech", action: "call", runner: card({ to: { name: "x", number: STRANGER } }) }), R.notOwner);
    const dry = await handle(t.brain, { cmd: "speech", action: "call", runner: card(), dry: true });
    assert.ok(typeof dry === "string" && dry.includes("订明晚 7 点两位"));
    assert.equal(calls.filter((c) => c.what === "dial").length, 0, "nothing dialled");
    assert.equal(t.brain.takeRunner(), null, "nothing armed");
    void handle(t.brain, { cmd: "speech", action: "call", runner: card() });
    await until(() => calls.some((c) => c.what === "dial"));
    assert.equal(calls.find((c) => c.what === "dial")!.args.length > 0, true);
    assert.equal(JSON.stringify(calls.find((c) => c.what === "dial")!.args).includes(STRANGER), false);
  } finally { await srv.close(); }
});

test("a call she made with a runner card armed is the runner's line: its own session, none of the owner's opener ('喂 是我'), no silence nudges", async () => {
  const { t, srv, workers, calls, out, local } = await phoneServer();
  try {
    const url = await srv.openPublic();
    await until(() => calls.some((c) => c.what === "url" && c.args[0] === `${url}/twilio/voice`));
    void handle(t.brain, { cmd: "speech", action: "call", runner: card() });
    await until(() => calls.some((c) => c.what === "dial"));
    const fields = { CallSid: CALL_OUT, Direction: "outbound-api", From: OURS, To: OWNER_NUM };
    const params = new URLSearchParams({ AccountSid: ACC, ...fields });
    const signature = twilioSignature(TOKEN, `${url}/twilio/voice`, params);
    const r = await fetch(`${local}/twilio/voice`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature }, body: params.toString() });
    const token = /\/twilio\/ws\/([0-9a-f]{32})"/.exec(await r.text())![1]!;
    const ws = new WebSocket(`${local.replace("http", "ws")}/twilio/ws/${token}`);
    await new Promise((res) => ws.on("open", res));
    ws.send(JSON.stringify(START(CALL_OUT)));
    await until(() => workers.length === 1 && out.some((x) => x.msg === "voice call answered"));
    assert.ok(!out.some((x) => x.msg === "voice opener"), "no kept opener of hers was played to the restaurant");
    await until(() => t.driver.sessions.some((x) => x.id === "runner"));
    assert.ok(!t.driver.sessions.some((x) => x.id === "speech"), "the owner's line was not opened for it");
  } finally { await srv.close(); }
});

test("hh speech --hint with no runner call says so and says nothing to the owner's own line", async () => {
  const t = phone();
  assert.equal(await handle(t.brain, { cmd: "speech", action: "hint", text: "问他" }), R.noCall);
  assert.equal(t.driver.sessions.filter((x) => x.id === "speech").length, 0);
});

// ---------- hh speech-lab --runner ----------

test("hh speech-lab --runner: the lines are said to the runner's mouth offline; what the model is sent is the card and rules, one tool, no tail", async () => {
  const { runLab, parseLines } = await import("../src/speech/lab.ts");
  const { testConfig } = await import("./helpers.ts");
  const bodies: Array<{ tools: Array<{ name: string }>; system: Array<{ text: string }>; messages: unknown[] }> = [];
  const client = { messages: { stream(body: never) {
    bodies.push(JSON.parse(JSON.stringify(body)));
    const content = [{ type: "text", text: "你好，我是替 Ada 打电话订位的 AI 助手。" }];
    const m = { id: "m", type: "message", role: "assistant", model: "x", content, stop_reason: "end_turn", stop_details: null, stop_sequence: null, usage: { input_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 10 } };
    async function* ev() {
      yield { type: "message_start", message: { ...m, content: [] } };
      yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
      yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: content[0]!.text } };
      yield { type: "content_block_stop", index: 0 };
    }
    return Object.assign(ev(), { finalMessage: async () => m });
  } } } as never;
  const p = parseCard(card(), OWNER_NUM);
  assert.ok(p.ok);
  const { runnerPrefix } = await import("../src/speech/runner.ts");
  const rows = await runLab(parseLines("| 1 | 喂 你好 这里是龙火锅 | 空 | 报信息 | |\n"), {
    cfg: testConfig(), model: "claude-haiku-5-5", thinking: "off", keyFile, client: () => client,
    prefix: runnerPrefix(p.card), tail: [{ ts: Date.UTC(2026, 10, 20, 1), src: "main", kind: "say", text: "海边那条街", meta: null }], recall: () => "", runner: p.card,
  });
  assert.equal(rows.length, 1);
  assert.match(rows[0]!.reply, /AI 助手/);
  const body = bodies[0]!;
  assert.deepEqual(body.tools.map((x) => x.name), ["end_call"]);
  const seen = JSON.stringify(body);
  assert.ok(!seen.includes("海边那条街") && !seen.includes("我是米拉") && !seen.includes("6155500010"));
  assert.ok(seen.includes("订明晚 7 点两位"));
  assert.equal(rows[0]!.tailTokens, 0);
});
