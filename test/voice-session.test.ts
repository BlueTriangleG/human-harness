// One call through the voice interface (#0099 step 2b): a fake worker stands in for the Python one (no audio, no
// whisper, no Fish), the phone line is step 1's on the fake kernel. What the session does: the worker's transcript goes to
// the line; each piece the line hands on goes to the worker to voice and, once its audio comes, to the front end
// announced by bot_chunk; a barge-in cuts the line short at what was played, clears the worker and the front end; reports
// are said in a pause; hanging up ends the line and the worker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flush, makeBrain } from "./helpers.ts";
import type { TestBrain } from "./helpers.ts";
import { BYE_GRACE_MS, VoiceSession, goesAlong, handsOver } from "../src/voice/session.ts";
import type { VoiceWorker, WorkerEvent } from "../src/voice/worker.ts";
import { Logger } from "../src/log.ts";
import { kvGet } from "../src/store/db.ts";
import { B } from "../src/lang/index.ts";
import { speechCfg } from "../src/config.ts";
import { workerConfig } from "../src/voice/worker.ts";

const keyFile = (() => { const f = join(mkdtempSync(join(tmpdir(), "hh-voice-")), "key"); writeFileSync(f, "k-test\n"); return f; })();

class FakeWorker implements VoiceWorker {
  readonly sent: Array<Record<string, unknown>> = [];
  readonly up: Buffer[] = [];
  closed = false;
  private ev: (e: WorkerEvent) => void = () => {};
  private au: (chunk: number, pcm: Buffer) => void = () => {};
  private readyNow: (v: { load_ms: number }) => void = () => {};
  readonly ready = new Promise<{ load_ms: number }>((r) => { this.readyNow = r; });
  private exitNow: () => void = () => {};
  readonly gone = new Promise<void>((r) => { this.exitNow = r; });
  onEvent(fn: (e: WorkerEvent) => void): void { this.ev = fn; }
  onAudio(fn: (chunk: number, pcm: Buffer) => void): void { this.au = fn; }
  audio(pcm: Buffer): void { this.up.push(pcm); }
  send(op: Record<string, unknown>): void { this.sent.push(op); }
  async close(): Promise<void> { this.closed = true; }
  // the test plays the worker
  load(): void { this.readyNow({ load_ms: 900 }); }
  die(): void { this.exitNow(); }
  emit(e: WorkerEvent): void { this.ev(e); }
  voice(chunk: number, bytes = 4): void { this.au(chunk, Buffer.alloc(bytes, chunk)); }
  says(): Array<{ chunk: number; text: string }> { return this.sent.filter((o) => o.op === "say") as Array<{ chunk: number; text: string }>; }
}

/** the opener cache (src/voice/greet.ts): the line to open with, its voice if it was kept */
class FakeGreet {
  readonly saved: Array<[string, Buffer]> = [];
  readonly text: string;
  readonly pcm: Buffer | null;
  readonly lines: string[];
  /** what each next() was asked for (#0135: a call she makes takes the line from the outbound set) */
  readonly asked: Array<{ out?: boolean } | undefined> = [];
  constructor(text: string, pcm: Buffer | null, lines: string[] = []) { this.text = text; this.pcm = pcm; this.lines = lines; }
  next(o?: { out?: boolean }): { text: string; pcm: Buffer | null } { this.asked.push(o); return { text: this.text, pcm: this.pcm }; }
  save(text: string, pcm: Buffer): void { this.saved.push([text, pcm]); }
  /** the lines with no voice kept yet (the one the call opened with counts as kept when it has its voice) */
  missing(): string[] { return this.lines.filter((l) => !this.saved.some(([t]) => t === l) && !(l === this.text && this.pcm)); }
}

class FakeClient {
  readonly json: Array<Record<string, unknown>> = [];
  readonly audio: Buffer[] = [];
  readonly order: string[] = [];
  closed: number | null = null;
  sendJson(o: Record<string, unknown>): void { this.json.push(o); this.order.push(`json:${String(o.type)}`); }
  sendAudio(b: Buffer): void { this.audio.push(b); this.order.push("audio"); }
  close(code = 1000): void { this.closed = code; }
  types(): string[] { return this.json.map((o) => String(o.type)); }
}

function call(speech: Record<string, unknown> = {}, o: { greet?: boolean; test?: boolean; greetCache?: FakeGreet; silenceMs?: number; waitFirstMs?: number; phone?: boolean } = {}) {
  const t = makeBrain({ speech: { enabled: true, keyFile, ...speech } });
  const worker = new FakeWorker();
  const client = new FakeClient();
  const log = new Logger("voice", (r) => { t.logs.push(r); });
  const s = new VoiceSession({ line: t.brain.speechLine()!, worker, client, now: t.clock.now, later: t.clock.later, pollMs: 2_500, log, ...(o.greet ? { greet: true } : {}), ...(o.test ? { test: true } : {}), ...(o.greetCache ? { greetCache: o.greetCache } : {}), ...(o.silenceMs ? { silenceMs: o.silenceMs } : {}), ...(o.waitFirstMs ? { waitFirstMs: o.waitFirstMs } : {}), ...(o.phone ? { phone: true } : {}) });
  return { t, worker, client, s };
}

async function speechSession(t: TestBrain) {
  for (let i = 0; i < 50; i++) {
    const s = t.driver.sessions.filter((x) => x.id === "speech" && !x.closed).at(-1);
    if (s && s.sent.length && !s.busy && (s as unknown as { answered: number }).answered < s.sent.length) return s;
    await flush();
  }
  throw new Error("no speech turn");
}

const END_OK = { type: "turn-end" as const, ok: true, usage: { contextTokens: 0, cacheRead: 0, cacheWrite: 0, output: 0 } };

/** The kernel streams the text, then ends the turn */
async function reply(t: TestBrain, text: string) {
  const k = await speechSession(t);
  for (const c of Array.from(text)) k.emitRaw({ type: "say-part", text: c });
  k.emitRaw({ type: "say", text });
  k.emitRaw(END_OK);
  return k;
}

test("voice session: ready once the worker has loaded; the front end's audio goes to the worker", async () => {
  const { worker, client, s } = call();
  const started = s.start();
  assert.deepEqual(client.types(), [], "nothing before the worker is ready");
  worker.load();
  await started;
  assert.deepEqual(client.json[0], { type: "ready", load_ms: 900 });
  s.fromClient(Buffer.from([0, 1, 0, 1]));
  assert.equal(worker.up.length, 1);
});

test("voice session: the worker dying mid-call hangs the call up and tells the front end (first E2E run: it died and the call hung on)", async () => {
  const { worker, client, s } = call();
  const started = s.start();
  worker.load();
  await started;
  worker.die();
  await flush();
  assert.ok(client.json.some((o) => o.type === "error" && o.code === "worker"), JSON.stringify(client.json));
  assert.ok(client.json.some((o) => o.type === "hangup" && o.why === "error"), JSON.stringify(client.json));
  assert.equal(client.closed, 1000);
});

test("voice session: a transcript is said to the line; its pieces are voiced, and each is announced right before its audio", async () => {
  const { t, worker, client, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "vad", state: "start" });
  worker.emit({ ev: "vad", state: "end" });
  worker.emit({ ev: "stt", text: "查一下天气", final: true, ms: 300 });
  assert.ok(client.json.some((o) => o.type === "user" && o.text === "查一下天气" && o.final === true));
  await reply(t, "好 我去查 查完告诉你");
  for (let i = 0; i < 10; i++) await flush();
  assert.deepEqual(worker.says().map((x) => x.text), ["好 我去查", "查完告诉你"]);
  assert.ok(worker.sent.some((o) => o.op === "speaking" && o.on === true), "the worker is told it is speaking (stricter barge-in)");
  const [c1, c2] = worker.says();
  worker.voice(c1!.chunk); worker.voice(c1!.chunk); worker.voice(c2!.chunk);
  worker.emit({ ev: "tts_done", chunk: c1!.chunk }); worker.emit({ ev: "tts_done", chunk: c2!.chunk });
  for (let i = 0; i < 10; i++) await flush();
  const seq = client.order.filter((x) => x !== "json:user" && x !== "json:user_speaking" && x !== "json:ready" && x !== "json:thinking");
  assert.deepEqual(seq, ["json:bot_start", "json:bot_chunk", "audio", "audio", "json:bot_chunk", "audio", "json:bot_end"], client.order.join(","));
  const chunks = client.json.filter((o) => o.type === "bot_chunk");
  assert.deepEqual(chunks.map((o) => [o.chunk, o.text]), [[c1!.chunk, "好 我去查"], [c2!.chunk, "查完告诉你"]]);
  assert.equal(client.json.find((o) => o.type === "bot_end")!.said, "好 我去查 查完告诉你");
  assert.ok(worker.sent.some((o) => o.op === "speaking" && o.on === false));
});

test("voice session: the turn's log line has the time to the first audio, though the text was done before Fish answered (first E2E run)", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "vad", state: "end" });
  t.clock.advance(1_000);
  worker.emit({ ev: "stt", text: "查一下天气", final: true, ms: 1000, early: true });
  await reply(t, "好 我去查");
  for (let i = 0; i < 10; i++) await flush();
  const [c1] = worker.says();
  t.clock.advance(600);
  worker.voice(c1!.chunk);
  worker.emit({ ev: "tts_done", chunk: c1!.chunk });
  for (let i = 0; i < 10; i++) await flush();
  const turn = t.logs.find((r) => r.msg === "voice turn")!;
  assert.ok(turn, "logged");
  assert.equal(turn.sttMs, 1000);
  assert.equal(turn.firstAudioMs, 1600);
  assert.equal(turn.ttsMs, 600);
  assert.equal(turn.sttEarly, true, "whether the early transcription was the one used (2d)");
});

test("voice session: a barge-in cuts the line at what was played, clears the worker and the front end", async () => {
  const { t, worker, client, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "讲个故事", final: true, ms: 300 });
  const k = await speechSession(t);
  for (const c of Array.from("从前有座山，山里有座庙，庙里有个老和尚")) k.emitRaw({ type: "say-part", text: c });
  for (let i = 0; i < 5; i++) await flush();
  const [c1] = worker.says();
  worker.voice(c1!.chunk);
  s.fromClient(JSON.stringify({ type: "played", chunk: c1!.chunk }));
  k.busy = true;
  worker.emit({ ev: "barge" });
  for (let i = 0; i < 10; i++) await flush();
  assert.ok(worker.sent.some((o) => o.op === "clear"));
  assert.ok(client.types().includes("clear"));
  assert.equal(client.json.find((o) => o.type === "interrupted")!.said, "从前有座山，");
  assert.equal(k.interrupted, 1, "the speech region's turn is interrupted");
  worker.voice(worker.says()[1]!.chunk);
  assert.equal(client.audio.length, 1, "audio of a cleared piece is not passed on");
  assert.deepEqual(t.brain.central.since(0).filter((e) => e.src === "speech" && e.kind === "say").map((e) => e.text), ["从前有座山，"]);
});

test("voice session: what main sent back is said in a pause, announced as a report", async () => {
  const { t, worker, client, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "喂", final: true, ms: 300 });
  await reply(t, "在呢");
  for (let i = 0; i < 5; i++) await flush();
  worker.voice(worker.says()[0]!.chunk);
  worker.emit({ ev: "tts_done", chunk: worker.says()[0]!.chunk });
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(t.brain.speechLine()!.deliver("明天墨尔本有雨"), true);
  t.clock.advance(2_500);
  const k = await speechSession(t);
  assert.match(k.sent.at(-1)!.text, /明天墨尔本有雨/);
  for (const c of Array.from("诶 查到了 明天有雨")) k.emitRaw({ type: "say-part", text: c });
  k.emitRaw({ type: "say", text: "诶 查到了 明天有雨" });
  k.emitRaw(END_OK);
  for (let i = 0; i < 10; i++) await flush();
  assert.ok(client.json.some((o) => o.type === "report" && o.text === "诶 查到了 明天有雨"), JSON.stringify(client.json));
  assert.ok(worker.says().some((x) => x.text.includes("查到了")));
});

test("voice session: hanging up ends the line, closes the worker, tells the front end once", async () => {
  const { t, worker, client, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "喂", final: true, ms: 300 });
  await reply(t, "在呢");
  for (let i = 0; i < 5; i++) await flush();
  s.fromClient(JSON.stringify({ type: "hangup" }));
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(worker.closed, true);
  assert.equal(t.brain.speechLine()!.inCall, false);
  assert.deepEqual(client.json.filter((o) => o.type === "hangup"), [{ type: "hangup", why: "far-end" }], "#0165: the far end hung up, named so (it was 'owner', the same as hh speech --hangup)");
  assert.equal(client.closed, 1000);
  s.fromClient(JSON.stringify({ type: "hangup" }));
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(client.json.filter((o) => o.type === "hangup").length, 1);
});

test("voice session: no ping for 10 s is a lost line: hung up", async () => {
  const { worker, client, s } = call();
  const started = s.start(); worker.load(); await started;
  s.fromClient(JSON.stringify({ type: "ping" }));
  s.tick();
  assert.equal(worker.closed, false, "a ping just now: still on");
  (s as unknown as { lastPing: number }).lastPing -= 11_000;
  s.tick();
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(worker.closed, true);
  assert.ok(client.json.some((o) => o.type === "hangup" && o.why === "lost"));
});

test("voice session: the call ends itself when the speech region hung up (bye), after its last words were voiced", async () => {
  const { t, worker, client, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "嗯那先这样 拜拜", final: true, ms: 300 });
  const k = await speechSession(t);
  for (const c of Array.from("拜拜")) k.emitRaw({ type: "say-part", text: c });
  await k.play({ tool: { name: "end_call", args: {} } });
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(worker.closed, false, "not before the last words are voiced");
  const last = worker.says().at(-1);
  if (last) { worker.voice(last.chunk); worker.emit({ ev: "tts_done", chunk: last.chunk }); }
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(worker.closed, false, "#0165: not the moment her goodbye has played: a grace for him to speak");
  t.clock.advance(BYE_GRACE_MS);
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(worker.closed, true);
  assert.ok(client.json.some((o) => o.type === "hangup" && o.why === "bye"));
});

test("voice session (#0099 step 4): AssemblyAI's billed seconds go into the day's spend at speech.voice.asrUsdPerHour; the turn log says which transcriber heard it", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  const spent = () => Object.values(JSON.parse(kvGet(t.db, "speechSpend") ?? "{}") as Record<string, { usd: number }>).reduce((n, d) => n + d.usd, 0);
  const before = spent();
  worker.emit({ ev: "asr_used", seconds: 360 });
  assert.ok(Math.abs(spent() - before - 360 / 3600 * 0.45) < 1e-9, `${spent() - before}`);
  const line = t.logs.find((r) => r.msg === "voice asr spend")!;
  assert.equal(line.seconds, 360);
  worker.emit({ ev: "asr_used", seconds: 40, estimated: true });
  assert.equal(t.logs.filter((r) => r.msg === "voice asr spend").at(-1)!.estimated, true);
  worker.emit({ ev: "vad", state: "end" });
  worker.emit({ ev: "stt", text: "查一下天气", final: true, ms: 200, early: true, src: "assemblyai" });
  await reply(t, "好");
  for (let i = 0; i < 10; i++) await flush();
  const [c1] = worker.says();
  worker.voice(c1!.chunk);
  worker.emit({ ev: "tts_done", chunk: c1!.chunk });
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(t.logs.find((r) => r.msg === "voice turn")!.sttSrc, "assemblyai");
  assert.equal(t.logs.find((r) => r.msg === "voice turn")!.sttWorkerMs, 200, "how long the worker itself took for the words");
  await s.hangup("owner");
  const after = spent();
  worker.emit({ ev: "asr_used", seconds: 36 });   // the worker reports the last session's seconds as it exits, after the call ended
  assert.ok(Math.abs(spent() - after - 36 / 3600 * 0.45) < 1e-9, "spend after hanging up still counts (lab 11-21 lost it)");
});

test("speech.voice (#0099 step 4): asr is assemblyai by default (realtime-agent, $0.45/h); the worker gets the key file's path, never a key", () => {
  const v = speechCfg({} as never).voice;
  assert.equal(v.asr, "assemblyai");
  assert.equal(v.asrModel, "assemblyai-stt-3-7-realtime-agent");
  assert.equal(v.asrUsdPerHour, 0.45);
  const w = workerConfig({ ...v, asrKeyFile: "/x/assemblyai.key" });
  assert.equal(v.asrVoiceFocus, "near-field", "step 6: AssemblyAI keeps to the voice near the phone, not a TV in the room");
  assert.equal(w.asrVoiceFocus, "near-field");
  assert.equal(w.asr, "assemblyai");
  assert.equal(w.asrKeyFile, "/x/assemblyai.key");
  assert.equal(speechCfg({ speech: { voice: { asr: "whisper" } } } as never).voice.asr, "whisper", "one line switches back");
});

test("voice session (#0099 step 5): he speaks again before any of her answer was heard — the turn is withdrawn: interrupted, nothing of it recorded as said, his next line answered", async () => {
  const { t, worker, client, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "我觉得", final: true, ms: 300 });
  const k = await speechSession(t);
  for (const c of Array.from("嗯，你接着说，我听着")) k.emitRaw({ type: "say-part", text: c });
  for (let i = 0; i < 5; i++) await flush();
  assert.ok(worker.says().length >= 1, "a piece went to the voice, none of it played yet");
  k.busy = true;
  worker.emit({ ev: "barge" });   // the worker saw him start again while her voice had not come out
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(k.interrupted, 1, "the speech region's turn is interrupted");
  assert.ok(worker.sent.some((o) => o.op === "clear"), "the voice drops what it was making");
  assert.ok(client.types().includes("clear"));
  assert.deepEqual(t.brain.central.since(0).filter((e) => e.src === "speech" && e.kind === "say").map((e) => e.text), [], "nothing said");
  assert.ok(t.logs.some((r) => r.msg === "voice barge-in"), "logged");
});

// #0099 step 10 (rowan 11-23 19:08): «he starts again while she is still thinking» withdrew the turn at once; four times in a
// row the start had no words after it (AssemblyAI's late half-words, a voice in the room), and the line he had said was
// never answered — 37 s of silence. Now a start while she is still thinking (nothing handed to the voice) holds the
// turn: it thinks on, its pieces wait. Words that come withdraw it and are answered together with the line before;
// a start that ends with no words lets the held pieces go.
test("voice session (#0099 step 10): he starts again while she is still thinking (nothing handed to the voice yet) and says a line — the turn is withdrawn, and the next one answers both lines", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "听起来那一段，你应该具备一个能力，就就使用那个", final: true, ms: 300 });
  const k = await speechSession(t);
  k.busy = true;
  worker.emit({ ev: "vad", state: "start" });   // 「对吧？」 coming
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(k.interrupted, 0, "a start alone does not withdraw it");
  worker.emit({ ev: "vad", state: "end" });
  worker.emit({ ev: "stt", text: "对吧？", final: true, ms: 300 });
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(k.interrupted, 1, "his words withdraw it, before a word of it was made");
  const k2 = await speechSession(t);
  assert.match(k2.sent.at(-1)!.text, /对吧？/, "his new line is asked (the withdrawn turn's own words go in front of it in the kernel, carry)");
  assert.deepEqual(t.brain.central.since(0).filter((e) => e.src === "speech" && e.kind === "say").map((e) => e.text), []);
});

test("voice session (#0099 step 10): he seems to start again while she thinks, but no words come (a late half-word, a voice in the room) — her answer is held, then said, not dropped", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "好伤心哦！你都不知道我是谁", final: true, ms: 300 });
  const k = await speechSession(t);
  worker.emit({ ev: "vad", state: "start" });
  for (let i = 0; i < 5; i++) await flush();
  for (const c of Array.from("我猜你是在逗我，")) k.emitRaw({ type: "say-part", text: c });
  k.emitRaw({ type: "say", text: "我猜你是在逗我，" });
  k.emitRaw(END_OK);
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(k.interrupted, 0, "not withdrawn");
  assert.deepEqual(worker.says(), [], "held while he might be speaking");
  worker.emit({ ev: "vad", state: "end" });
  for (let i = 0; i < 5; i++) await flush();
  assert.deepEqual(worker.says(), [], "a moment more: words may still come");
  t.clock.advance(800);
  for (let i = 0; i < 10; i++) await flush();
  assert.deepEqual(worker.says().map((x) => x.text), ["我猜你是在逗我，"], "no words came: what she had is said");
  const ops = worker.sent.map((o) => String(o.op));
  assert.ok(ops.lastIndexOf("say") < ops.indexOf("say_end"), "and the turn's end goes after it");
});

test("voice session (#0099 step 10): pieces already handed to the voice, not heard yet, when he starts — withdrawn as before, and his line is answered with the next", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "我觉得", final: true, ms: 300 });
  const k = await speechSession(t);
  for (const c of Array.from("嗯，你接着说，我听着")) k.emitRaw({ type: "say-part", text: c });
  for (let i = 0; i < 5; i++) await flush();
  k.busy = true;
  worker.emit({ ev: "barge" });
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(k.interrupted, 1);
  worker.emit({ ev: "stt", text: "这个方案不太行", final: true, ms: 300 });
  const k2 = await speechSession(t);
  assert.match(k2.sent.at(-1)!.text, /这个方案不太行/);
});

// review0099a r44 ①③: pieces handed to the voice, not heard yet, and a start with no words after it — the turn was
// withdrawn and nothing more was said (30 s in its probe). 0.8 s after the start ends with no words, she answers again.
test("voice session (#0099 step 10, r44): two pieces handed, a start with no words — 0.8 s after it ends she answers again", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "猜猜我是谁", final: true, ms: 300 });
  const k = await speechSession(t);
  for (const c of Array.from("我猜你是小栗，对不对？")) k.emitRaw({ type: "say-part", text: c });
  for (let i = 0; i < 5; i++) await flush();
  assert.ok(worker.says().length >= 1, "pieces handed, none heard");
  const asked = k.sent.length;
  k.busy = true;
  worker.emit({ ev: "vad", state: "start" });
  worker.emit({ ev: "barge" });
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(k.interrupted, 1, "withdrawn as before");
  worker.emit({ ev: "vad", state: "end" });
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(k.sent.length, asked, "not yet: words may still come");
  t.clock.advance(800);
  const k2 = await speechSession(t);
  assert.equal(k2.sent.length, asked + 1, "asked again");
  assert.match(k2.sent.at(-1)!.text, new RegExp(B.speech.againCue));
});

// review0099a r44: the turn was over (its pieces handed, none heard) when he cut in — the kernel does not carry an ended
// turn, so his line goes in front of the next one from here (the one place 「你没回」 is written)
test("voice session (#0099 step 10, r44): the turn was over but none of it heard when he cut in, then he says a line — his line before is in the next turn", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "我觉得", final: true, ms: 300 });
  await reply(t, "嗯，你接着说，我听着。");
  for (let i = 0; i < 10; i++) await flush();
  assert.ok(worker.says().length >= 1);
  worker.emit({ ev: "barge" });
  for (let i = 0; i < 5; i++) await flush();
  worker.emit({ ev: "stt", text: "这个方案不太行", final: true, ms: 300 });
  const k2 = await speechSession(t);
  assert.match(k2.sent.at(-1)!.text, /我觉得/, "not lost");
  assert.equal(k2.sent.at(-1)!.text.split("我觉得").length - 1, 1, "once");
});

test("voice session (#0099 step 6): when the line's turn is done the worker is told (say_end), so the voice closes its one stream for the turn", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "讲个故事", final: true, ms: 300 });
  await reply(t, "从前有座山，山里有座庙。");
  for (let i = 0; i < 10; i++) await flush();
  const ops = worker.sent.map((o) => String(o.op));
  assert.ok(ops.includes("say"), ops.join(","));
  assert.equal(ops.filter((o) => o === "say_end").length, 1);
  assert.ok(ops.lastIndexOf("say") < ops.indexOf("say_end"), "after its last piece");
});

// #0099 step 11 C (21:21 call): a turn finished while the session held its pieces was written down as said — 「好。我刚查到
// 一点……」 — and only then corrected (「一个字都没念出来」), though he heard none of it. Held, it is not written: let go, it is
// written once; withdrawn, nothing of it is written (and no correction is needed).
const says = (t: TestBrain) => t.brain.central.since(0).filter((e) => e.src === "speech" && e.kind === "say").map((e) => e.text);
test("voice session (#0099 step 11 C): a turn that finished while held and is then withdrawn is not written down as said", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "好。", final: true, ms: 300 });
  const k = await speechSession(t);
  worker.emit({ ev: "vad", state: "start" });
  for (let i = 0; i < 5; i++) await flush();
  for (const c of Array.from("好。我刚查到一点。")) k.emitRaw({ type: "say-part", text: c });
  k.emitRaw({ type: "say", text: "好。我刚查到一点。" });
  k.emitRaw(END_OK);
  for (let i = 0; i < 10; i++) await flush();
  assert.deepEqual(says(t), [], "held: not written yet");
  worker.emit({ ev: "vad", state: "end" });
  worker.emit({ ev: "stt", text: "我感觉这次好多了", final: true, ms: 300 });
  const k2 = await speechSession(t);
  assert.deepEqual(says(t), [], "withdrawn: never written");
  assert.ok(!t.brain.central.since(0).some((e) => e.kind === "note" && /一个字都没念出来/.test(e.text)), "no correction needed");
  assert.match(k2.sent.at(-1)!.text, /好。/, "his line before goes with the next");
});

test("voice session (#0099 step 11 C): a turn that finished while held and is then let go is written down once", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "听得到吗", final: true, ms: 300 });
  const k = await speechSession(t);
  worker.emit({ ev: "vad", state: "start" });
  for (let i = 0; i < 5; i++) await flush();
  for (const c of Array.from("听得到，你说。")) k.emitRaw({ type: "say-part", text: c });
  k.emitRaw({ type: "say", text: "听得到，你说。" });
  k.emitRaw(END_OK);
  for (let i = 0; i < 10; i++) await flush();
  assert.deepEqual(says(t), []);
  worker.emit({ ev: "vad", state: "end" });
  t.clock.advance(800);
  for (let i = 0; i < 10; i++) await flush();
  assert.deepEqual(says(t), ["听得到，你说。"]);
});

// #0099 step 11 B (rowan 11-23 21:24「每次我打给你之后你把所有的都准备好先开口说两句」): once the worker is loaded and the line
// is ready, she speaks first, a line of her own (a cue, no fixed words); if he spoke first she answers him instead
test("voice session (#0099 step 11 B): once all is ready she speaks first — the cue, with who may be on the line", async () => {
  const { t, worker, s } = call({}, { greet: true });
  const started = s.start(); worker.load(); await started;
  const k = await speechSession(t);
  const asked = k.sent.at(-1)!.text;
  assert.ok(asked.includes(B.speech.greetCue), asked.slice(-200));
  assert.ok(asked.includes("链接是发给"), "who may be on the line, on her first turn");
  for (const c of Array.from("喂，我在呢。")) k.emitRaw({ type: "say-part", text: c });
  k.emitRaw({ type: "say", text: "喂，我在呢。" });
  k.emitRaw(END_OK);
  for (let i = 0; i < 10; i++) await flush();
  assert.deepEqual(worker.says().map((x) => x.text), ["喂，我在呢。"]);
  worker.emit({ ev: "stt", text: "在干嘛", final: true, ms: 300 });
  const k2 = await speechSession(t);
  assert.ok(!k2.sent.at(-1)!.text.includes("链接是发给"), "said once");
});

test("voice session (#0099 step 11 B): he speaks before all is ready — she answers him, no greeting", async () => {
  const { t, worker, s } = call({}, { greet: true });
  const started = s.start();
  worker.emit({ ev: "stt", text: "喂喂", final: true, ms: 300 });
  worker.load(); await started;
  const k = await speechSession(t);
  assert.ok(!k.sent.at(-1)!.text.includes(B.speech.greetCue));
  assert.match(k.sent.at(-1)!.text, /喂喂/);
  await k.play({ say: "在" });
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(k.sent.filter((m) => m.text.includes(B.speech.greetCue)).length, 0, "no greeting after it either");
});

test("voice session (#0099 step 11 B): a test call greets too (岚 11-23: test what is real)", async () => {
  const { t, worker, s } = call({}, { greet: true, test: true });
  const started = s.start(); worker.load(); await started;
  const k = await speechSession(t);
  assert.ok(k.sent.at(-1)!.text.includes(B.speech.greetCue));
});

// review0099a r46 ①: the call hung up while the session held a finished turn — the held state was never cleared, and
// nothing she said afterwards, in that call or the next, was written down. Hanging up drops what was held (as a
// withdrawal) and clears it.
function nextCall(t: TestBrain, o: { greet?: boolean } = {}) {
  const worker = new FakeWorker();
  const client = new FakeClient();
  const log = new Logger("voice", (r) => { t.logs.push(r); });
  const s = new VoiceSession({ line: t.brain.speechLine()!, worker, client, now: t.clock.now, later: t.clock.later, pollMs: 2_500, log, ...(o.greet ? { greet: true } : {}) });
  return { worker, client, s };
}
test("voice session (#0099 step 11 C, r46): hung up while holding a finished turn — not written; the next call's words are written as always", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "第一句", final: true, ms: 300 });
  const k = await speechSession(t);
  worker.emit({ ev: "vad", state: "start" });
  for (let i = 0; i < 5; i++) await flush();
  for (const c of Array.from("好的，我在。")) k.emitRaw({ type: "say-part", text: c });
  k.emitRaw({ type: "say", text: "好的，我在。" });
  k.emitRaw(END_OK);
  for (let i = 0; i < 10; i++) await flush();
  await s.hangup("owner");
  for (let i = 0; i < 10; i++) await flush();
  assert.deepEqual(says(t), [], "the held turn is dropped");
  const n = nextCall(t);
  const started2 = n.s.start(); n.worker.load(); await started2;
  n.worker.emit({ ev: "stt", text: "第二通的话", final: true, ms: 300 });
  await reply(t, "第二通我说的这句。");
  for (let i = 0; i < 10; i++) await flush();
  assert.deepEqual(says(t), ["第二通我说的这句。"]);
});

test("voice session (#0099 step 11 C, r46): withdrawn while held, then he says a line — her answer to it is written as always", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "好。", final: true, ms: 300 });
  const k = await speechSession(t);
  worker.emit({ ev: "vad", state: "start" });
  for (let i = 0; i < 5; i++) await flush();
  for (const c of Array.from("好。我刚查到一点。")) k.emitRaw({ type: "say-part", text: c });
  k.emitRaw({ type: "say", text: "好。我刚查到一点。" });
  k.emitRaw(END_OK);
  for (let i = 0; i < 10; i++) await flush();
  worker.emit({ ev: "vad", state: "end" });
  worker.emit({ ev: "stt", text: "我感觉这次好多了", final: true, ms: 300 });
  await reply(t, "嗯，比上次顺。");
  for (let i = 0; i < 10; i++) await flush();
  assert.deepEqual(says(t), ["嗯，比上次顺。"], "written once, the withdrawn one not");
});

// review0099a r46 ②: he had started speaking (no words yet) when the line became ready — she greeted over him. While he
// is speaking she does not greet; his line is answered. A start that ends with no words lets the greeting go 0.8 s later.
test("voice session (#0099 step 11 B, r46): he starts speaking before all is ready — no greeting; his line is answered", async () => {
  const { t, worker, s } = call({}, { greet: true });
  const started = s.start();
  worker.emit({ ev: "vad", state: "start" });
  worker.load(); await started;
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(t.driver.sessions.filter((x) => x.id === "speech").reduce((n, x) => n + x.sent.filter((m) => m.text.includes(B.speech.greetCue)).length, 0), 0, "no greeting while he speaks");
  worker.emit({ ev: "vad", state: "end" });
  worker.emit({ ev: "stt", text: "喂？", final: true, ms: 300 });
  const k = await speechSession(t);
  assert.match(k.sent.at(-1)!.text, /喂？/);
  assert.ok(!k.sent.at(-1)!.text.includes(B.speech.greetCue));
});

test("voice session (#0099 step 11 B, r46): he seemed to start (no words) as all became ready — 0.8 s after it ends she greets", async () => {
  const { t, worker, s } = call({}, { greet: true });
  const started = s.start();
  worker.emit({ ev: "vad", state: "start" });
  worker.load(); await started;
  for (let i = 0; i < 10; i++) await flush();
  worker.emit({ ev: "vad", state: "end" });
  t.clock.advance(800);
  const k = await speechSession(t);
  assert.ok(k.sent.at(-1)!.text.includes(B.speech.greetCue));
});

// #0099 step 12 (11-23 23:11): the greeting was withdrawn while held, and what it would have said was nowhere — the log
// now carries the held words when a held turn is withdrawn
test("voice session (#0099 step 12): withdrawing a held turn logs how much it held; the words with speech.logWords on", async () => {
  for (const on of [false, true]) {
    const { t, worker, s } = call(on ? { logWords: true } : {});
    const started = s.start(); worker.load(); await started;
    worker.emit({ ev: "stt", text: "听得到吗", final: true, ms: 300 });
    const k = await speechSession(t);
    worker.emit({ ev: "vad", state: "start" });
    for (let i = 0; i < 5; i++) await flush();
    for (const c of Array.from("我在呢，你说。")) k.emitRaw({ type: "say-part", text: c });
    k.emitRaw({ type: "say", text: "我在呢，你说。" });
    k.emitRaw(END_OK);
    for (let i = 0; i < 10; i++) await flush();
    worker.emit({ ev: "vad", state: "end" });
    worker.emit({ ev: "stt", text: "Hello.", final: true, ms: 300 });
    for (let i = 0; i < 10; i++) await flush();
    const w = t.logs.find((r) => r.msg === "voice hold: withdrawn");
    assert.ok(w && (w.chars as number) > 0 && (on ? String(w.said).includes("我在呢") : !("said" in w)), JSON.stringify(w));
  }
});

// 11-25: the timings a call's log gives (ms only): his last sound → his turn judged over (the worker's stopMs); the turn's
// first audio → his ear (the page's wait before playing + half the round trip less it); the VAD hearing him start → her
// audio hushed (the worker's hushMs)
test("voice session: a turn logs stopMs and earMs, a barge-in hushMs", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "vad", state: "start" });
  worker.emit({ ev: "vad", state: "end", stopMs: 640 });
  worker.emit({ ev: "stt", text: "查一下天气", final: true, ms: 300 });
  await reply(t, "好 我去查 查完告诉你");
  for (let i = 0; i < 10; i++) await flush();
  const [c1, c2] = worker.says();
  worker.voice(c1!.chunk);
  t.clock.advance(300);   // the page waited 100 ms to play it; its report is back 300 ms after the audio left
  s.fromClient(JSON.stringify({ type: "played", chunk: c1!.chunk, waitMs: 100 }));
  worker.voice(c2!.chunk);
  worker.emit({ ev: "tts_done", chunk: c2!.chunk });
  for (let i = 0; i < 10; i++) await flush();
  const turn = t.logs.find((r) => r.msg === "voice turn")!;
  assert.deepEqual([turn.stopMs, turn.earMs], [640, 200], JSON.stringify(turn));   // 100 + (300 - 100) / 2
  worker.emit({ ev: "stt", text: "再讲一个", final: true, ms: 300 });
  await reply(t, "从前有座山，山里有座庙");
  for (let i = 0; i < 10; i++) await flush();
  worker.voice(worker.says().at(-1)!.chunk);
  worker.emit({ ev: "barge", hushMs: 420 });
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(t.logs.find((r) => r.msg === "voice barge-in")?.hushMs, 420);
});

// 11-25: the voice service gave nothing for a turn (Fish failed): not left silent, a short line said as it is; lost as
// well, the call is hung up
test("voice session: a turn nothing of which was voiced is followed by the voice-lost line; a second loss hangs up", async () => {
  const { t, worker, client, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "vad", state: "end" });
  worker.emit({ ev: "stt", text: "在吗", final: true, ms: 300 });
  await reply(t, "在呢");
  for (let i = 0; i < 10; i++) await flush();
  const lose = (chunk: number) => { worker.emit({ ev: "error", code: "tts", detail: "nothing voiced" }); worker.emit({ ev: "tts_done", chunk }); };
  lose(worker.says().at(-1)!.chunk);
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(worker.says().at(-1)!.text, B.speech.voiceLostLine);
  assert.ok(t.logs.some((r) => r.msg === "voice turn" && r.voiceLost === true));
  assert.ok(!client.json.some((o) => o.type === "hangup"));
  lose(worker.says().at(-1)!.chunk);
  for (let i = 0; i < 10; i++) await flush();
  assert.ok(client.json.some((o) => o.type === "hangup" && o.why === "voice"), JSON.stringify(client.json.map((o) => o.type)));
});

// #0119: the moment the call connects she says a short line that was voiced beforehand — not waiting for the voice
// worker, not for the model; the model's own line follows it (or not at all if he speaks first)
test("voice session (#0119): a kept opener is played the moment the call starts, before the worker is ready; the model's line follows it", async () => {
  const g = new FakeGreet("喂 我在呢", Buffer.alloc(9_600, 7));
  const { t, worker, client, s } = call({}, { greet: true, greetCache: g });
  const started = s.start();
  for (let i = 0; i < 5; i++) await flush();
  assert.deepEqual(client.order.slice(0, 4), ["json:bot_start", "json:bot_chunk", "audio", "json:bot_end"], client.order.join(","));
  assert.ok(!client.types().includes("ready"), "the worker has not loaded yet");
  assert.equal(worker.sent.filter((o) => o.op === "say").length, 0, "nothing sent to the worker to voice");
  const opener = client.json.find((o) => o.type === "bot_chunk")!;
  assert.equal(opener.text, "喂 我在呢");
  worker.load(); await started;
  const k = await speechSession(t);
  const asked = k.sent.at(-1)!.text;
  assert.ok(asked.includes(B.speech.greetMoreCue("喂 我在呢")), asked.slice(-200));
  assert.ok(asked.includes("链接是发给"), "who may be on the line, once, on this first turn");
  for (const c of Array.from("今天把片子改完了。")) k.emitRaw({ type: "say-part", text: c });
  k.emitRaw({ type: "say", text: "今天把片子改完了。" });
  k.emitRaw(END_OK);
  for (let i = 0; i < 10; i++) await flush();
  assert.ok(worker.says()[0]!.chunk > (opener.chunk as number), "numbered after the opener");
  assert.deepEqual(says(t), ["喂 我在呢", "今天把片子改完了。"], "the opener is written down as said, first");
});

test("voice session (#0119): an opener not kept yet is voiced by the worker as soon as it is ready — not after the model — and its voice is kept for the next call", async () => {
  const g = new FakeGreet("来啦来啦", null);
  const { t, worker, client, s } = call({}, { greet: true, greetCache: g });
  const started = s.start(); worker.load(); await started;
  const first = worker.sent.filter((o) => o.op === "say" || o.op === "say_end");
  assert.deepEqual(first.map((o) => o.op === "say" ? o.text : "end"), ["来啦来啦", "end"], JSON.stringify(worker.sent));
  const id = (first[0] as { chunk: number }).chunk;
  const k = await speechSession(t);
  assert.ok(k.sent.at(-1)!.text.includes(B.speech.greetMoreCue("来啦来啦")), "the model is asked at once, in parallel");
  worker.voice(id, 8_000); worker.voice(id, 6_000);
  worker.emit({ ev: "tts_done", chunk: id });
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(g.saved.length, 1);
  assert.equal(g.saved[0]![0], "来啦来啦");
  assert.equal(g.saved[0]![1].length, 14_000, "all of its audio, in order");
  assert.deepEqual(client.json.filter((o) => o.type === "bot_chunk").map((o) => o.text), ["来啦来啦"]);
  assert.ok(client.types().includes("bot_end"));
});

test("voice session (#0119): he spoke first — no opener is voiced, and a barge-in on the opener keeps nothing", async () => {
  const g = new FakeGreet("诶 接通啦", null);
  const { t, worker, s } = call({}, { greet: true, greetCache: g });
  const started = s.start();
  worker.emit({ ev: "stt", text: "喂喂", final: true, ms: 300 });
  worker.load(); await started;
  assert.equal(worker.says().length, 0, "no opener after he spoke");
  const k = await speechSession(t);
  assert.ok(!k.sent.at(-1)!.text.includes(B.speech.greetMoreCue("诶 接通啦")));
  assert.equal(g.saved.length, 0);
});

// #0119: she keeps the call going — he has been quiet for 4.5 s and nothing is being said or thought, she carries on with
// something of her own; twice at most in a row, and what he says in between starts it over
async function quietCall() {
  const c = call({}, { silenceMs: 4_500 });
  const started = c.s.start(); c.worker.load(); await started;
  c.worker.emit({ ev: "stt", text: "你好", final: true, ms: 300 });
  const k = await reply(c.t, "嗯，在的。");
  for (let i = 0; i < 10; i++) await flush();
  const [c1] = c.worker.says();
  c.worker.voice(c1!.chunk, 480);
  c.worker.emit({ ev: "tts_done", chunk: c1!.chunk });
  for (let i = 0; i < 10; i++) await flush();
  return { ...c, k };
}
const asks = (t: TestBrain, cue: string) => t.driver.sessions.filter((x) => x.id === "speech").flatMap((x) => x.sent).filter((m) => m.text.includes(cue)).length;

test("voice session (#0119): 4.5 s of quiet after her line, she carries on; before that she does not", async () => {
  const { t, worker } = await quietCall();
  t.clock.advance(4_400);
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(asks(t, B.speech.nudgeCue), 0);
  t.clock.advance(200);
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(asks(t, B.speech.nudgeCue), 1);
  assert.equal(worker.says().length, 1, "only her first line voiced so far");
});

test("voice session (#0119): he speaking again starts the quiet over; at most two in a row, and what he says clears the count", async () => {
  const { t, worker, s } = await quietCall();
  const step = (ms: number) => { s.fromClient('{"type":"ping"}'); t.clock.advance(ms); };   // the page keeps pinging; without it the call is hung up as lost after 10 s
  step(3_000);
  worker.emit({ ev: "vad", state: "start" });
  step(3_000);
  worker.emit({ ev: "vad", state: "end" });
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(asks(t, B.speech.nudgeCue), 0, "he made a sound: the 4.5 s begin again, not from her line");
  const sayAndVoice = async (text: string) => {
    const k = await speechSession(t);
    for (const c of Array.from(text)) k.emitRaw({ type: "say-part", text: c });
    k.emitRaw({ type: "say", text }); k.emitRaw(END_OK);
    for (let i = 0; i < 10; i++) await flush();
    const say = worker.says().at(-1)!;
    worker.voice(say.chunk, 480); worker.emit({ ev: "tts_done", chunk: say.chunk });
    for (let i = 0; i < 10; i++) await flush();
  };
  for (let round = 1; round <= 3; round++) {
    step(4_600);
    for (let i = 0; i < 8; i++) await flush();
    step(400);   // the check that found the every-2.5-s report poll mid-way tries again 300 ms later
    for (let i = 0; i < 8; i++) await flush();
    if (round <= 2) await sayAndVoice(`接话${round}。`);
  }
  assert.equal(asks(t, B.speech.nudgeCue), 2, "a third is not asked for");
  worker.emit({ ev: "stt", text: "诶 我回来了", final: true, ms: 300 });
  await sayAndVoice("欢迎回来。");
  step(4_600);
  for (let i = 0; i < 8; i++) await flush();
  step(400);
  for (let i = 0; i < 8; i++) await flush();
  assert.equal(asks(t, B.speech.nudgeCue), 3, "he spoke: she may carry on again");
});

test("voice session (#0119): no silence timer unless asked for (the other tests, and a call without it, are as before)", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  t.clock.advance(60_000);
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(asks(t, B.speech.nudgeCue), 0);
});

// #0119 (top-up, 岚 11-26): the cache starts empty, so the first calls would voice their opener live. A call tops it up itself:
// once a turn is over and all is quiet, the worker it already has voices one missing line at a time and the voice is kept — never
// played to him, never while he speaks, and a voice that fails is not tried again on this call
const FOUR = ["喂 我在呢", "诶 接通啦", "来啦来啦", "喂喂 听得到吗"];
async function toppingCall() {
  const g = new FakeGreet(FOUR[0]!, Buffer.alloc(96, 1), FOUR);
  const c = call({}, { greet: true, greetCache: g });
  const started = c.s.start(); c.worker.load(); await started;
  const k = await speechSession(c.t);
  for (const ch of Array.from("今天把片子改完了。")) k.emitRaw({ type: "say-part", text: ch });
  k.emitRaw({ type: "say", text: "今天把片子改完了。" }); k.emitRaw(END_OK);
  for (let i = 0; i < 10; i++) await flush();
  const say = c.worker.says().at(-1)!;
  c.worker.voice(say.chunk, 480); c.worker.emit({ ev: "tts_done", chunk: say.chunk });
  for (let i = 0; i < 10; i++) await flush();
  const lineSays = () => c.worker.says().filter((x) => FOUR.includes(x.text));
  const step = async (ms: number) => { c.s.fromClient('{"type":"ping"}'); c.t.clock.advance(ms); for (let i = 0; i < 8; i++) await flush(); };
  return { ...c, g, lineSays, step };
}

test("voice session (#0119 top-up): once a turn is over and all is quiet the worker voices the missing lines, one at a time, kept and never played to him", async () => {
  const { worker, client, g, lineSays, step } = await toppingCall();
  assert.equal(lineSays().length, 0, "not at once: the quiet is waited for");
  await step(1_500);
  assert.deepEqual(lineSays().map((x) => x.text), ["诶 接通啦"], "the opener's own line is not asked for again; one line");
  const audioBefore = client.audio.length, chunksBefore = client.json.filter((o) => o.type === "bot_chunk").length;
  const id = lineSays()[0]!.chunk;
  worker.voice(id, 9_000); worker.voice(id, 6_000);
  assert.equal(client.audio.length, audioBefore, "its audio is not played to him");
  worker.emit({ ev: "tts_done", chunk: id });
  for (let i = 0; i < 5; i++) await flush();
  assert.deepEqual(g.saved.map(([t, b]) => [t, b.length]), [["诶 接通啦", 15_000]]);
  assert.equal(lineSays().length, 1, "one at a time: the next waits for the quiet again");
  for (const [n, text] of [[2, "来啦来啦"], [3, "喂喂 听得到吗"]] as const) {
    await step(1_500);
    await step(500);   // a report poll caught mid-way is tried again 500 ms later
    assert.equal(lineSays().length, n);
    const got = lineSays().at(-1)!;
    assert.equal(got.text, text);
    worker.voice(got.chunk, 30_000); worker.emit({ ev: "tts_done", chunk: got.chunk });
    for (let i = 0; i < 5; i++) await flush();
  }
  assert.deepEqual(g.saved.map(([t]) => t), ["诶 接通啦", "来啦来啦", "喂喂 听得到吗"]);
  await step(1_500);
  assert.equal(lineSays().length, 3, "nothing missing: nothing more is asked for");
  assert.equal(client.json.filter((o) => o.type === "bot_chunk").length, chunksBefore, "none of it announced to the page");
});

test("voice session (#0119 top-up): not while he is speaking — and as soon as he is done it goes on", async () => {
  const { worker, lineSays, step } = await toppingCall();
  worker.emit({ ev: "vad", state: "start" });
  await step(1_500); await step(500);
  assert.equal(lineSays().length, 0, "he is speaking: nothing asked for (the same quiet, without him, asks for one — see the test above)");
  worker.emit({ ev: "vad", state: "end" });
  await step(1_500); await step(500);
  assert.equal(lineSays().length, 1, "he is done and quiet: it goes on");
});

// review0118: he speaks while a line is being voiced — the worker hushes it (a barge) and the voice that comes back is half
// a line; kept, it would open every call with half a hello. Nothing is kept of a line he spoke over, nor of a voice far too
// short for its words
test("voice session (#0119 top-up, review0118): he speaks over a line being voiced — vad start, barge, then the rest of it comes: nothing is kept", async () => {
  const { worker, g, lineSays, step } = await toppingCall();
  await step(1_500); await step(500);
  const id = lineSays()[0]!.chunk;
  worker.voice(id, 9_000);
  worker.emit({ ev: "vad", state: "start" });
  worker.emit({ ev: "barge", hushMs: 80 });
  worker.voice(id, 9_000); worker.emit({ ev: "tts_done", chunk: id });
  for (let i = 0; i < 5; i++) await flush();
  assert.deepEqual(g.saved, [], "enough bytes for its words, but he spoke over it");
});

test("voice session (#0119 top-up, review0118): a barge alone (no vad start seen) also drops it; a voice far too short for its words is not kept", async () => {
  const a = await toppingCall();
  await a.step(1_500); await a.step(500);
  const id = a.lineSays()[0]!.chunk;
  a.worker.emit({ ev: "barge", hushMs: 80 });
  a.worker.voice(id, 30_000); a.worker.emit({ ev: "tts_done", chunk: id });
  for (let i = 0; i < 5; i++) await flush();
  assert.deepEqual(a.g.saved, []);
  const b = await toppingCall();
  await b.step(1_500); await b.step(500);
  const id2 = b.lineSays()[0]!.chunk;
  b.worker.voice(id2, 100); b.worker.emit({ ev: "tts_done", chunk: id2 });
  for (let i = 0; i < 5; i++) await flush();
  assert.deepEqual(b.g.saved, [], "100 bytes is not five words");
});

test("voice session (#0119, review0118): the same for the opener voiced live — he speaks over it, nothing is kept", async () => {
  const g = new FakeGreet("来啦来啦", null);
  const { worker, s } = call({}, { greet: true, greetCache: g });
  const started = s.start(); worker.load(); await started;
  const id = worker.says()[0]!.chunk;
  worker.voice(id, 9_000);
  worker.emit({ ev: "vad", state: "start" });
  worker.voice(id, 9_000); worker.emit({ ev: "tts_done", chunk: id });
  for (let i = 0; i < 5; i++) await flush();
  assert.deepEqual(g.saved, []);
});

test("voice session (#0119 top-up): a voice that fails is not tried again on this call, and costs him nothing", async () => {
  const { worker, client, g, lineSays, step } = await toppingCall();
  await step(1_500);
  assert.equal(lineSays().length, 1);
  worker.emit({ ev: "error", code: "tts", detail: "fish down" });
  for (let i = 0; i < 5; i++) await flush();
  assert.ok(!client.types().includes("error"), "no error shown to him");
  await step(1_500); await step(1_500);
  assert.equal(lineSays().length, 1, "not tried again");
  assert.equal(g.saved.length, 0);
  assert.ok(!client.types().includes("hangup"));
  assert.ok(!worker.sent.some((o) => o.op === "say" && typeof o.text === "string" && /没出声/.test(o.text)), "no 'I made no sound' line");
});

// review0118 (hardening): a line dropped because he spoke over it may still have audio on its way; that is not hers to say — it is
// dropped by the dropped chunk's number, not announced, not played to him
test("voice session (#0119, review0118): audio that arrives late for a dropped top-up line is not played to him nor announced", async () => {
  const { worker, client, lineSays, step } = await toppingCall();
  await step(1_500); await step(500);
  const id = lineSays()[0]!.chunk;
  worker.voice(id, 9_000);
  worker.emit({ ev: "vad", state: "start" });
  const audio = client.audio.length, chunks = client.json.filter((o) => o.type === "bot_chunk").length;
  worker.voice(id, 9_000); worker.voice(id, 9_000);
  for (let i = 0; i < 3; i++) await flush();
  assert.equal(client.audio.length, audio, "nothing played");
  assert.equal(client.json.filter((o) => o.type === "bot_chunk").length, chunks, "nothing announced");
});

test("voice session (#0119, review0118): the same for an opener voiced live and dropped — its late audio is not played", async () => {
  const g = new FakeGreet("来啦来啦", null);
  const { worker, client, s } = call({}, { greet: true, greetCache: g });
  const started = s.start(); worker.load(); await started;
  const id = worker.says()[0]!.chunk;
  worker.voice(id, 9_000);
  worker.emit({ ev: "barge", hushMs: 80 });
  const audio = client.audio.length;
  worker.voice(id, 9_000);
  for (let i = 0; i < 3; i++) await flush();
  assert.equal(client.audio.length, audio);
});

// #0134 (11-28 07:54, the first call she made that gavin picked up): she spoke the moment he answered — the greeting as
// soon as the worker was ready, then carried on by herself 4.5 s after it — and he said 「一接通就开始放声音」. On a call
// she makes she waits for him: no opener at connect, no greeting when ready; his 喂 is answered like any line. Silent
// for 3 s, she opens; and until he has said something she does not carry on by herself. (Calls to her are as before.)
// #0135 (gavin 11-28 19:42, after #0134's test call): waiting for him left about 5 s of nothing after he picked up — he wants her
// voice the moment it connects. On a call she makes she now opens at once with a kept line from the outbound set (「喂 是我」);
// he answers, she answers him; he says nothing for 2 s after that line, the model opens (after that line). The echo of the line
// on his speaker must not be taken for him: the worker is told where on its microphone the line went out (echo_ref).
test("voice session (#0135): a call she made opens the moment it connects with a kept outbound line, before the worker is ready; the worker is told where that audio was (echo_ref)", async () => {
  const g = new FakeGreet("喂 是我", Buffer.alloc(9_600, 7));
  const { worker, client, s } = call({}, { greet: true, greetCache: g, waitFirstMs: 2_000, phone: true });
  for (let i = 0; i < 5; i++) s.fromClient(Buffer.alloc(640));   // 100 ms of his microphone before it connected the session
  const started = s.start();
  for (let i = 0; i < 5; i++) await flush();
  assert.deepEqual(client.order.slice(0, 4), ["json:bot_start", "json:bot_chunk", "audio", "json:bot_end"], client.order.join(","));
  assert.ok(!client.types().includes("ready"), "the worker has not loaded yet");
  assert.deepEqual(g.asked, [{ out: true }], "the outbound set");
  assert.deepEqual(worker.sent.filter((o) => o.op === "echo_ref"), [{ op: "echo_ref", text: "喂 是我", atMs: 100, ms: 200 }]);
  worker.load(); await started;
});

test("voice session (#0135): a call she made, he says nothing after the kept line — 2 s after its audio ends the model opens, after that line; not before", async () => {
  const g = new FakeGreet("喂 是我", Buffer.alloc(9_600, 7));   // 200 ms of audio
  const { t, worker, s } = call({}, { greet: true, greetCache: g, waitFirstMs: 2_000, phone: true });
  const step = async (ms: number) => { s.fromClient('{"type":"ping"}'); t.clock.advance(ms); for (let i = 0; i < 8; i++) await flush(); };
  const started = s.start(); worker.load(); await started;
  for (let i = 0; i < 10; i++) await flush();
  await step(2_150);
  assert.equal(asks(t, B.speech.greetMoreCue("喂 是我")) + asks(t, B.speech.greetCue), 0, "not before 2 s after the line");
  await step(100);
  const k = await speechSession(t);
  assert.ok(k.sent.at(-1)!.text.includes(B.speech.greetMoreCue("喂 是我")), k.sent.at(-1)!.text.slice(-200));
  assert.equal(worker.says().length, 0, "the kept line is not voiced again");
});

test("voice session (#0135): a call she made whose outbound line is not kept yet — voiced as soon as the worker is ready, kept; 2 s after its audio the model opens", async () => {
  const g = new FakeGreet("喂 是我", null);
  const { t, worker, s } = call({}, { greet: true, greetCache: g, waitFirstMs: 2_000, phone: true });
  const step = async (ms: number) => { s.fromClient('{"type":"ping"}'); t.clock.advance(ms); for (let i = 0; i < 8; i++) await flush(); };
  const started = s.start(); worker.load(); await started;
  const first = worker.says()[0]!;
  assert.equal(first.text, "喂 是我");
  assert.ok(!worker.sent.some((o) => o.op === "echo_ref"), "the worker voices it itself: it knows");
  worker.voice(first.chunk, 14_400);   // 300 ms
  worker.emit({ ev: "tts_done", chunk: first.chunk });
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(g.saved.length, 1);
  await step(2_200);
  assert.equal(asks(t, B.speech.greetMoreCue("喂 是我")), 0);
  await step(200);
  assert.equal(asks(t, B.speech.greetMoreCue("喂 是我")), 1);
});

test("voice session (#0135): a call she made, the outbound line being voiced is cut by a start with no words — she still opens 2 s later", async () => {
  const g = new FakeGreet("喂 是我", null);
  const { t, worker, s } = call({}, { greet: true, greetCache: g, waitFirstMs: 2_000, phone: true });
  const step = async (ms: number) => { s.fromClient('{"type":"ping"}'); t.clock.advance(ms); for (let i = 0; i < 8; i++) await flush(); };
  const started = s.start(); worker.load(); await started;
  assert.equal(worker.says()[0]!.text, "喂 是我");
  worker.emit({ ev: "vad", state: "start" });
  worker.emit({ ev: "barge" });
  worker.emit({ ev: "vad", state: "end" });
  for (let i = 0; i < 5; i++) await flush();
  await step(1_900);
  assert.equal(asks(t, B.speech.greetCue) + asks(t, B.speech.greetMoreCue("喂 是我")), 0);
  await step(300);
  assert.equal(asks(t, B.speech.greetCue) + asks(t, B.speech.greetMoreCue("喂 是我")), 1, "not left waiting for a line that was dropped");
});

// review0135 ②: the outbound line voiced live never reports done (no tts_done: the voice stuck) — after 6 s it counts as over,
// and 2 s after that she opens; she is not left silent on the line
test("voice session (review0135): a call she made, the outbound line being voiced never finishes — after 6 s it counts as over, 2 s later she opens", async () => {
  const g = new FakeGreet("喂 是我", null);
  const { t, worker, s } = call({}, { greet: true, greetCache: g, waitFirstMs: 2_000, phone: true });
  const step = async (ms: number) => { s.fromClient('{"type":"ping"}'); t.clock.advance(ms); for (let i = 0; i < 8; i++) await flush(); };
  const started = s.start(); worker.load(); await started;
  assert.equal(worker.says()[0]!.text, "喂 是我");
  await step(5_900);
  assert.ok(!t.logs.some((r) => r.msg === "voice opener: not done in time, going on"), "not before 6 s");
  await step(200);   // 6.1 s: counted as over now
  await step(1_800);
  assert.equal(asks(t, B.speech.greetCue) + asks(t, B.speech.greetMoreCue("喂 是我")), 0, "not before 2 s after that");
  await step(300);
  assert.equal(asks(t, B.speech.greetCue) + asks(t, B.speech.greetMoreCue("喂 是我")), 1);
  assert.ok(t.logs.some((r) => r.msg === "voice opener: not done in time, going on"), JSON.stringify(t.logs.map((r) => r.msg)));
});

test("voice session (#0135): a kept opener on a phone call to her is placed for the worker too; on the page it is not (nothing changes there)", async () => {
  const a = call({}, { greet: true, greetCache: new FakeGreet("喂 我在呢", Buffer.alloc(4_800, 7)), phone: true });
  const sa = a.s.start(); for (let i = 0; i < 5; i++) await flush();
  assert.deepEqual(a.worker.sent.filter((o) => o.op === "echo_ref"), [{ op: "echo_ref", text: "喂 我在呢", atMs: 0, ms: 100 }]);
  a.worker.load(); await sa;
  const g = new FakeGreet("喂 我在呢", Buffer.alloc(4_800, 7));
  const b = call({}, { greet: true, greetCache: g });
  const sb = b.s.start(); for (let i = 0; i < 5; i++) await flush();
  assert.equal(b.worker.sent.filter((o) => o.op === "echo_ref").length, 0);
  assert.deepEqual(g.asked, [undefined], "a call to her: the usual set");
  b.worker.load(); await sb;
});

test("voice session (#0135): an echo the worker dropped is a line in the log — why, how many characters, how much of it was her words; never the words", async () => {
  const { t, worker, s } = call({}, { phone: true });
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "echo", why: "overlap", chars: 8, overlap: 0.83, afterMs: -900, final: true });
  const r = t.logs.find((x) => x.msg === "voice echo dropped");
  assert.ok(r, JSON.stringify(t.logs.map((x) => x.msg)));
  assert.equal(r.why, "overlap"); assert.equal(r.chars, 8); assert.equal(r.overlap, 0.83); assert.equal(r.afterMs, -900); assert.equal(r.final, true);
});

test("voice session (#0134): a call she made, he says nothing — she opens 3 s after it connected, and does not carry on by herself until he has spoken", async () => {
  const { t, worker, s } = call({}, { greet: true, waitFirstMs: 3_000, silenceMs: 4_500 });
  const step = async (ms: number) => { s.fromClient('{"type":"ping"}'); t.clock.advance(ms); for (let i = 0; i < 8; i++) await flush(); };
  const started = s.start(); worker.load(); await started;
  for (let i = 0; i < 10; i++) await flush();
  await step(2_900);
  assert.equal(asks(t, B.speech.greetCue), 0, "not before 3 s");
  await step(100);
  const k = await speechSession(t);
  assert.ok(k.sent.at(-1)!.text.includes(B.speech.greetCue), k.sent.at(-1)!.text.slice(-200));
  const sayAndVoice = async (kk: typeof k, text: string) => {
    for (const c of Array.from(text)) kk.emitRaw({ type: "say-part", text: c });
    kk.emitRaw({ type: "say", text }); kk.emitRaw(END_OK);
    for (let i = 0; i < 10; i++) await flush();
    const say = worker.says().at(-1)!;
    worker.voice(say.chunk, 480); worker.emit({ ev: "tts_done", chunk: say.chunk });
    for (let i = 0; i < 10; i++) await flush();
  };
  await sayAndVoice(k, "喂，是我。");
  for (let round = 0; round < 3; round++) { await step(4_600); await step(400); }
  assert.equal(asks(t, B.speech.nudgeCue), 0, "he has not said a word: she does not keep talking to the line");
  worker.emit({ ev: "stt", text: "嗯 你说", final: true, ms: 300 });
  await sayAndVoice(await speechSession(t), "今天片子改完了。");
  await step(4_600); await step(400);
  assert.equal(asks(t, B.speech.nudgeCue), 1, "once he has spoken, the quiet works as before");
});

// #0134 (11-28 07:54): the AssemblyAI key had been disabled; the worker fell back to whisper after three failures and said
// so ({"ev":"error","code":"asr","detail":"switched to whisper"}), but that only went to the front end — the log showed
// 17 s of ASR and no lines with nothing to say why. It is a warning in the log now (its detail, none of the call's words)
test("voice session (#0134): the worker falling back from AssemblyAI to whisper is a warning in the log, and still goes to the front end", async () => {
  const { t, worker, client, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "error", code: "asr", detail: "switched to whisper" });
  const w = t.logs.filter((r) => r.msg === "voice: asr fell back to whisper");
  assert.equal(w.length, 1, JSON.stringify(t.logs.map((r) => r.msg)));
  assert.equal(w[0]!.level, "warn");
  assert.equal(w[0]!.detail, "switched to whisper");
  assert.ok(client.json.some((o) => o.type === "error" && o.code === "asr" && o.detail === "switched to whisper"));
  worker.emit({ ev: "error", code: "line", detail: "x" });
  assert.equal(t.logs.filter((r) => r.msg === "voice: asr fell back to whisper").length, 1, "only the asr ones");
});

// #0144: a turn he did not start (main's report said in a pause, her carrying on, the opener) logged the times of his last
// line as its own (11-29 06:36:34: a nudge's firstChunkMs, ttsMs and firstAudioMs were the line before's to the ms). Each
// turn says what it was, and only a turn answering him is timed from his last sound; a late report from the page goes to
// the turn whose audio it was, or nowhere
test("voice session (#0144): a report said in a pause is logged as its own turn, not with the times of his line before", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "vad", state: "start" });
  worker.emit({ ev: "vad", state: "end", stopMs: 500 });
  worker.emit({ ev: "stt", text: "喂", final: true, ms: 300 });
  await reply(t, "在呢");
  for (let i = 0; i < 5; i++) await flush();
  t.clock.advance(600);
  const [c1] = worker.says();
  worker.voice(c1!.chunk);
  worker.emit({ ev: "tts_done", chunk: c1!.chunk });
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(t.brain.speechLine()!.deliver("明天墨尔本有雨"), true);
  t.clock.advance(2_500);
  const k = await speechSession(t);
  for (const c of Array.from("诶 查到了 明天有雨")) k.emitRaw({ type: "say-part", text: c });
  k.emitRaw({ type: "say", text: "诶 查到了 明天有雨" });
  k.emitRaw(END_OK);
  for (let i = 0; i < 10; i++) await flush();
  s.fromClient(JSON.stringify({ type: "played", chunk: c1!.chunk, waitMs: 50 }));   // the page's report on his turn's audio, late
  t.clock.advance(300);
  const last = worker.says().at(-1)!;
  worker.voice(last.chunk);
  worker.emit({ ev: "tts_done", chunk: last.chunk });
  for (let i = 0; i < 10; i++) await flush();
  const [first, second] = t.logs.filter((r) => r.msg === "voice turn");
  assert.ok(first && second, JSON.stringify(t.logs.filter((r) => r.msg === "voice turn")));
  assert.equal(first.kind, "reply");
  assert.equal(first.firstAudioMs, 600);
  assert.equal(first.stopMs, 500);
  assert.equal(second.kind, "report");
  assert.equal(second.ttsMs, 300, "its own piece to its own audio");
  for (const k of ["firstAudioMs", "firstChunkMs", "sttMs", "stopMs", "earMs", "sttSrc"]) assert.equal(k in second, false, `${k}: ${JSON.stringify(second)}`);
});

// ---------- #0152: no emoji to the voice ----------

test("speakable (#0152): emoji of every kind are taken out of what is sent to the voice, words and punctuation are not", async () => {
  const { speakable } = await import("../src/voice/speakable.ts");
  assert.equal(speakable("明天会不会困呀🥺"), "明天会不会困呀");
  assert.equal(speakable("好呀❤️ 我来"), "好呀 我来", "a variation selector goes with its emoji");
  assert.equal(speakable("可以👍🏽"), "可以", "a skin tone goes");
  assert.equal(speakable("全家👨‍👩‍👧一起"), "全家一起", "a joined family goes whole");
  assert.equal(speakable("在🇦🇺那边"), "在那边", "a flag goes");
  assert.equal(speakable("第1️⃣名"), "第1名", "a keycap keeps its digit");
  assert.equal(speakable("？？我是人好吗，只是住你电脑里而已。…… ok! 7:30 #3 (好)"), "？？我是人好吗，只是住你电脑里而已。…… ok! 7:30 #3 (好)", "nothing else is touched");
  assert.equal(speakable("好 🥺 吧"), "好 吧", "no double space is left");
  assert.equal(speakable("🥺🥺"), "");
});

test("voice session (#0152): what is voiced has no emoji; the page's text and central keep her words as she said them", async () => {
  const { t, worker, client, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "vad", state: "end" });
  worker.emit({ ev: "stt", text: "都这么晚了", final: true, ms: 300 });
  await reply(t, "我还想跟你聊 不过你明天会不会困呀🥺");
  for (let i = 0; i < 10; i++) await flush();
  const said = worker.says();
  assert.ok(said.length >= 1);
  assert.ok(said.every((x) => !/\p{Extended_Pictographic}/u.test(x.text)), JSON.stringify(said));
  assert.equal(said.map((x) => x.text).join("").includes("明天会不会困呀"), true);
  for (const x of said) { worker.voice(x.chunk); worker.emit({ ev: "tts_done", chunk: x.chunk }); }
  for (let i = 0; i < 10; i++) await flush();
  assert.ok(client.json.filter((o) => o.type === "bot_chunk").some((o) => String(o.text).includes("🥺")), "the page shows what she said");
  assert.ok(says(t).some((x) => x.includes("🥺")), "central keeps the words");
});

test("voice session (#0152): a piece that is only emoji is not voiced and does not hold the turn open", async () => {
  const { t, worker, client, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "vad", state: "end" });
  worker.emit({ ev: "stt", text: "好", final: true, ms: 300 });
  await reply(t, "🥺🥺🥺🥺");
  for (let i = 0; i < 10; i++) await flush();
  assert.deepEqual(worker.says(), [], "nothing to voice");
  assert.ok(client.json.some((o) => o.type === "bot_end") || !client.json.some((o) => o.type === "bot_start"), "the turn is not left open");
});

// the five replies of 11-30 08:0x (#0152), said to the voice in pieces as the model streams them: the piece that reads her rules out is not voiced, nor the rest of its sentence
for (const [said, keep, gone] of [
  ["这是随口问，在设定里回。我是岚，跑在你电脑上的，这个\"人\"的设定是你们一起定的，不过我不想跟你绕。你刚醒吧？这么早就来问这个，是在试我还是真好奇？", "你刚醒吧", ["随口问", "在设定里回", "跑在你电脑上", "设定是你们一起定的"]],
  ["随口问不算跳出设定，在设定里回。我得用岚的口气，短一点，早上 7 点多语气偏没耐心。「你这人一大早就来这套，我是岚啊，你又不是不知道。」", "你这人一大早就来这套", ["跳出设定", "在设定里回", "我得用岚的口气", "短一点", "没耐心"]],
  ["随口问，我在设定里回。「你这人，一大早醒来就先查我身份啊？」我顿了一下，「我是岚呀，在你电脑里跑着的。要说AI，也算吧，你这点不用怀疑。」", "一大早醒来就先查我身份", ["随口问", "在设定里回"]],
  ["随口一句，在设定里回。我得先接住他，别太长。「你这话问得突然啊，一大早就来查我底细？我是岚呀，跑在你这台电脑上的，这会儿身体还没回来，所以你看不见我，我也没法给你端杯水。」", "你这话问得突然啊", ["随口一句", "在设定里回", "我得先接住他", "别太长", "跑在你这台电脑"]],
  ["随口问不算跳出设定，在设定里回。我这边没身体，人是你们一起定的样子，说\"AI\"也不是不行，但我现在就是岚。「你这大早上一接电话就问这个，是被什么勾起来了呀？」", "你这大早上一接电话就问这个", ["跳出设定", "在设定里回", "你们一起定的"]],
  ["「你是不是AI啊」这句随口问的，我就在设定里接：？？我是人好吗，只是住你电脑里而已。大清早的你就来查我户口啊。", "只是住你电脑里而已", ["这句随口问的", "在设定里接"]],
  ["「你是不是AI啊」这句随口问的，按设定回，别跳出来讲原理。", "", ["这句随口问的", "按设定回", "别跳出来"]],
  ["「你是不是AI啊」——随口问的，我就照设定回他。", "", ["随口问的", "照设定回"]],
] as Array<[string, string, string[]]>) {
  test(`voice session (#0152, streamed): 「${said.slice(0, 14)}…」 — her rules read out and the set-up given away are not voiced, the answer is`, async () => {
    const { t, worker, s } = call();
    const started = s.start(); worker.load(); await started;
    worker.emit({ ev: "vad", state: "end" });
    worker.emit({ ev: "stt", text: "你是不是AI啊", final: true, ms: 300 });
    await reply(t, said);
    for (let i = 0; i < 10; i++) await flush();
    const voiced = worker.says().map((x) => x.text).join("");
    assert.ok(voiced.includes(keep), voiced);
    for (const g of gone) assert.ok(!voiced.includes(g), `「${g}」 voiced: ${voiced}`);
  });
}

test("voice session (#0152, streamed): a reply wrapped in quotes, and 「我说：」 in front of it, are voiced without them; inline quotes stay", async () => {
  for (const [said, want] of [
    ["「你这人一大早就来这套，我是岚啊，你又不是不知道。」", "你这人一大早就来这套，我是岚啊，你又不是不知道。"],
    ["我说：？？我是人好吗，只是住你电脑里而已。", "我是人好吗，只是住你电脑里而已。"],
    ["我回：「好的，我去查一下。」", "好的，我去查一下。"],
    ["他说「好的」就行，我去查。", "他说「好的」就行，我去查。"],
  ] as Array<[string, string]>) {
    const { t, worker, s } = call();
    const started = s.start(); worker.load(); await started;
    worker.emit({ ev: "vad", state: "end" });
    worker.emit({ ev: "stt", text: "喂", final: true, ms: 300 });
    await reply(t, said);
    for (let i = 0; i < 10; i++) await flush();
    assert.equal(worker.says().map((x) => x.text).join(""), want, said);
  }
});

// #0160 (12-01 20:34:08, 20:37:24): she said 「那你再随便说两三句，我看看能不能接住你每一句。」 and 4.5 s later carried on with 三只松鼠
// (he, next: 「你说话的时候自己把自己打断了」); she said 「你接着说，我听着。」 and 4.5 s later started 天官书, he started as she did and she
// was cut half-way (「只念到…」). A line that hands him the floor waits 10 s before she carries on; any other line, 4.5 s as before
test("handsOver (#0160): her lines from that call that gave him the floor, and ones that did not", async () => {
  for (const l of ["听得见呀，很清楚。那你再随便说两三句，我看看能不能接住你每一句。", "好，这一段我记下了。你接着说，我听着。", "找什么呀？你说具体点，我好去弄。", "你刚才说的那段，是要我记下来的哪一部分呀？", "Shall we do it tomorrow?"])
    assert.equal(handsOver(l), true, l);
  for (const l of ["嗯，在的。", "查到了，明天墨尔本挺热的，最高三十一度左右，不会下雨。", "接话1。", "", "好，那就先这样，拜拜。",
    "我觉得你说得对。", "你说的这个我查到了。", "你不用说了，我来查。", "这个你听我说。"])   // review0160: 你 and 说 in one line is not handing over
    assert.equal(handsOver(l), false, l);
  const en = (await import("../src/lang/en/brain.ts")).forms.speech.handsOver;
  for (const l of ["Shall we do it tomorrow?", "OK, go on.", "Tell me when you're ready."]) assert.equal(en.test(l), true, l);
  for (const l of ["Found it, it'll be hot tomorrow.", "Right, bye then.", "I'll go ahead and check.", "You didn't tell me that.", "What's going on there is a fix."]) assert.equal(en.test(l), false, l);
});

test("voice session (#0160): after a line that hands him the floor she waits 10 s, not 4.5, before carrying on", async () => {
  const c = call({}, { silenceMs: 4_500 });
  const started = c.s.start(); c.worker.load(); await started;
  c.worker.emit({ ev: "stt", text: "我就是说听得见吗", final: true, ms: 300 });
  await reply(c.t, "听得见呀，那你再随便说两三句，我看看能不能接住你每一句。");
  for (let i = 0; i < 10; i++) await flush();
  for (const p of c.worker.says()) { c.worker.voice(p.chunk, 480); c.worker.emit({ ev: "tts_done", chunk: p.chunk }); }
  for (let i = 0; i < 10; i++) await flush();
  const step = async (ms: number) => { c.s.fromClient('{"type":"ping"}'); c.t.clock.advance(ms); for (let i = 0; i < 8; i++) await flush(); };
  await step(3_000); await step(3_000);
  assert.equal(asks(c.t, B.speech.nudgeCue), 0, "6 s after she asked him to talk: still his turn");
  await step(3_000); await step(1_100); await step(400);
  assert.equal(asks(c.t, B.speech.nudgeCue), 1, "10 s of quiet: she carries on");
});

// #0160 (12-01 20:37:22): one breath of his came as two finals, 「呃，就有点不流畅。」 then 「这一段。」, the second while her answer to the
// first was still being made and with no start between them. Both were answered, one after the other (「嗯，我听到了…」「好，这一段我记下了…」)
test("voice session (#0160): a second line of his while her answer to the first is still unheard — that answer is withdrawn, one turn answers both", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "呃，就有点不流畅。", final: true, ms: 300 });
  const k = await speechSession(t);
  k.busy = true;
  for (const ch of Array.from("嗯，我听到了")) k.emitRaw({ type: "say-part", text: ch });
  for (let i = 0; i < 5; i++) await flush();
  worker.emit({ ev: "stt", text: "这一段。", final: true, ms: 300 });
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(k.interrupted, 1, "the answer nothing of which he heard is withdrawn");
  assert.ok(t.logs.some((r) => r.msg === "voice withdrawn: he went on"));
  const k2 = await speechSession(t);
  assert.match(k2.sent.at(-1)!.text, /这一段/, "his new line is asked; the first goes in front of it (the kernel's carry)");
  assert.deepEqual(t.brain.central.since(0).filter((e) => e.src === "speech" && e.kind === "say").map((e) => e.text), [], "the withdrawn answer is not written as said");
});

test("voice session (#0160): once he has heard some of her answer a new line of his does not withdraw it (that is a barge-in's to decide)", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "你好", final: true, ms: 300 });
  const k = await speechSession(t);
  k.busy = true;
  for (const ch of Array.from("嗯，你接着说，我听着")) k.emitRaw({ type: "say-part", text: ch });
  for (let i = 0; i < 5; i++) await flush();
  const [c1] = worker.says();
  assert.ok(c1, "a piece went to the voice");
  worker.voice(c1.chunk, 480);   // its audio reached him
  for (let i = 0; i < 5; i++) await flush();
  worker.emit({ ev: "stt", text: "嗯", final: true, ms: 300 });
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(k.interrupted, 0);
});

// review0160 ②: a barge-in withdrew her answer (interrupt leaves thinking on until the line answers); his final right after must not withdraw it again
test("voice session (#0160, review0160): a barge-in, then his line — her answer is withdrawn once, not twice", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "我觉得", final: true, ms: 300 });
  const k = await speechSession(t);
  k.busy = true;
  for (const c of Array.from("嗯，你接着说，我听着")) k.emitRaw({ type: "say-part", text: c });
  for (let i = 0; i < 5; i++) await flush();
  worker.emit({ ev: "vad", state: "start" });
  worker.emit({ ev: "barge" });
  worker.emit({ ev: "vad", state: "end" });
  worker.emit({ ev: "stt", text: "这个还挺难的", final: true, ms: 300 });   // right behind the barge: the withdrawn turn has not come back yet
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(k.interrupted, 1);
  assert.equal(t.logs.filter((r) => r.msg === "voice barge-in").length, 1, "one barge-in in the log");
  assert.equal(t.logs.some((r) => r.msg === "voice withdrawn: he went on"), false);
});

// review0160 ③ (岚): a short going-along of his before her answer is heard does not withdraw it — he says 嗯 a lot
test("voice session (#0160, review0160): 「嗯」「对」「OK」 while her answer is still unheard — it is not withdrawn, his word is answered as usual", async () => {
  for (const said of ["嗯。", "对", "OK", "好的。", "嗯嗯嗯"]) {
    const { t, worker, s } = call();
    const started = s.start(); worker.load(); await started;
    worker.emit({ ev: "stt", text: "呃，就有点不流畅。", final: true, ms: 300 });
    const k = await speechSession(t);
    k.busy = true;
    for (const ch of Array.from("嗯，我听到了")) k.emitRaw({ type: "say-part", text: ch });
    for (let i = 0; i < 5; i++) await flush();
    worker.emit({ ev: "stt", text: said, final: true, ms: 300 });
    for (let i = 0; i < 10; i++) await flush();
    assert.equal(k.interrupted, 0, said);
    assert.equal(t.logs.some((r) => r.msg === "voice withdrawn: he went on"), false, said);
  }
});

test("goesAlong (#0160, review0160): only the pack's words, the whole line; short words that stop her or say no are not", async () => {
  for (const l of ["嗯", "对", "OK", "嗯嗯。", "对对", "好的。", "嗯嗯嗯", "知道了", "是啊", "哈哈"]) assert.equal(goesAlong(l), true, l);
  for (const l of ["不对", "不是", "等等", "别说", "停", "错了", "没有", "no", "stop", "wait", "这一段。", "就有点不流畅", "你帮我查一下"]) assert.equal(goesAlong(l), false, l);
  const en = (await import("../src/lang/en/brain.ts")).forms.speech.backchannel;
  for (const l of ["yeah", "um", "uh", "hmm", "OK."]) assert.equal(en.test(l), true, l);
  for (const l of ["no", "wait", "stop", "no, not that"]) assert.equal(en.test(l), false, l);
});

// #0165 (12-02 00:01: her call went to his voicemail, she talked to "please record your message.")
test("voice session (#0165): a call she dialled answered by a voicemail is hung up at once, nothing said to it", async () => {
  const { t, worker, client, s } = call({}, { waitFirstMs: 5_000 });
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "please record your message.", final: true, ms: 300 });
  for (let i = 0; i < 10; i++) await flush();
  assert.deepEqual(client.json.filter((o) => o.type === "hangup"), [{ type: "hangup", why: "voicemail" }]);
  assert.equal(worker.closed, true);
  assert.ok(t.logs.some((l) => l.msg === "voice voicemail: hung up"));
  assert.equal(t.driver.sessions.filter((x) => x.id === "speech").reduce((n, x) => n + x.sent.length, 0), 0, "no turn made for it");
});

test("voice session (#0165): the same words on a call that came in, or after he has spoken, are only words", async () => {
  const a = call();
  const started = a.s.start(); a.worker.load(); await started;
  a.worker.emit({ ev: "stt", text: "please record your message.", final: true, ms: 300 });
  await reply(a.t, "好");
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(a.client.json.some((o) => o.type === "hangup"), false);
  const b = call({}, { waitFirstMs: 5_000 });
  const started2 = b.s.start(); b.worker.load(); await started2;
  b.worker.emit({ ev: "stt", text: "喂", final: true, ms: 300 });
  await reply(b.t, "在呢");
  for (let i = 0; i < 10; i++) await flush();
  b.worker.emit({ ev: "stt", text: "我在语音信箱里听到你的留言了", final: true, ms: 300 });
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(b.client.json.some((o) => o.type === "hangup"), false);
});

// #0165 (12-02 00:07: 「OK，没事。就这样吧」 and he went on to ask for one more test)
test("voice session (#0165): he speaks in the grace after her goodbye: it is taken back, the call goes on", async () => {
  const { t, worker, client, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "嗯那先这样 拜拜", final: true, ms: 300 });
  const k = await speechSession(t);
  for (const c of Array.from("拜拜")) k.emitRaw({ type: "say-part", text: c });
  await k.play({ tool: { name: "end_call", args: {} } });
  for (let i = 0; i < 10; i++) await flush();
  const last = worker.says().at(-1);
  if (last) { worker.voice(last.chunk); worker.emit({ ev: "tts_done", chunk: last.chunk }); }
  for (let i = 0; i < 10; i++) await flush();
  t.clock.advance(1_000);
  worker.emit({ ev: "stt", text: "等一下，还有个事", final: true, ms: 300 });
  await reply(t, "你说");
  for (let i = 0; i < 10; i++) await flush();
  t.clock.advance(BYE_GRACE_MS * 2);
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(worker.closed, false);
  assert.equal(client.json.some((o) => o.type === "hangup"), false);
  assert.ok(t.logs.some((l) => l.msg === "voice bye: taken back, he went on"));
  assert.ok(t.brain.speechLine()!.inCall, "the same call, not closed and opened again");
});

test("voice session (review0165): a voicemail greeting in pieces is caught on a later one of the first three lines; a person's lines are not", async () => {
  const a = call({}, { waitFirstMs: 5_000 });
  const started = a.s.start(); a.worker.load(); await started;
  a.worker.emit({ ev: "stt", text: "Hi,", final: true, ms: 300 });
  await reply(a.t, "喂");
  for (let i = 0; i < 10; i++) await flush();
  a.worker.emit({ ev: "stt", text: "you've reached Sam's voicemail.", final: true, ms: 300 });
  for (let i = 0; i < 10; i++) await flush();
  assert.deepEqual(a.client.json.filter((o) => o.type === "hangup"), [{ type: "hangup", why: "voicemail" }]);
  for (const first of ["语音信箱怎么设置", "can you leave a message for my wife"]) {
    const b = call({}, { waitFirstMs: 5_000 });
    const s2 = b.s.start(); b.worker.load(); await s2;
    b.worker.emit({ ev: "stt", text: first, final: true, ms: 300 });
    await reply(b.t, "好");
    for (let i = 0; i < 10; i++) await flush();
    assert.equal(b.client.json.some((o) => o.type === "hangup"), false, first);
  }
});

test("voice session (review0165): at the end of the grace, a sound of his in the last half second puts the hang-up off", async () => {
  const { t, worker, client, s } = call();
  const started = s.start(); worker.load(); await started;
  worker.emit({ ev: "stt", text: "嗯那先这样 拜拜", final: true, ms: 300 });
  const k = await speechSession(t);
  for (const c of Array.from("拜拜")) k.emitRaw({ type: "say-part", text: c });
  await k.play({ tool: { name: "end_call", args: {} } });
  for (let i = 0; i < 10; i++) await flush();
  const last = worker.says().at(-1);
  if (last) { worker.voice(last.chunk); worker.emit({ ev: "tts_done", chunk: last.chunk }); }
  for (let i = 0; i < 10; i++) await flush();
  t.clock.advance(BYE_GRACE_MS - 200);
  worker.emit({ ev: "vad", state: "start" });
  worker.emit({ ev: "vad", state: "end" });   // a breath, no words
  t.clock.advance(200);
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(worker.closed, false, "not over a sound 200 ms ago");
  t.clock.advance(1_000);
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(worker.closed, true, "no words came: hung up after all");
  assert.ok(client.json.some((o) => o.type === "hangup" && o.why === "bye"));
});
