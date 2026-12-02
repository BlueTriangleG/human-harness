// #0157 (11-30 real call): a short sound of his over her opening threw the whole opening away and made a new one (~4 s).
// The opening turn is held and said again when he has said nothing real; a real line still withdraws it.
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

async function speechSession(t: TestBrain) {
  for (let i = 0; i < 50; i++) {
    const s = t.driver.sessions.filter((x) => x.id === "speech" && !x.closed).at(-1);
    if (s && s.sent.length && !s.busy && (s as unknown as { answered: number }).answered < s.sent.length) return s;
    await flush();
  }
  throw new Error("no speech turn");
}

const END_OK = { type: "turn-end" as const, ok: true, usage: { contextTokens: 0, cacheRead: 0, cacheWrite: 0, output: 0 } };


function call() {
  const t = makeBrain({ speech: { enabled: true, keyFile } });
  const worker = new FakeWorker();
  const client = new FakeClient();
  const log = new Logger("voice", (r) => { t.logs.push(r); });
  const s = new VoiceSession({ line: t.brain.speechLine()!, worker, client, now: t.clock.now, later: t.clock.later, pollMs: 2_500, log, greet: true });
  return { t, worker, client, s };
}

/** her opening turn is made by the kernel and handed to the voice, none of it played yet */
async function openingMade(t: TestBrain, worker: FakeWorker, text: string) {
  const k = await speechSession(t);
  for (const c of Array.from(text)) k.emitRaw({ type: "say-part", text: c });
  k.emitRaw({ type: "say", text });
  k.emitRaw(END_OK);
  for (let i = 0; i < 10; i++) await flush();
  assert.deepEqual(worker.says().map((x) => x.text), [text], "handed to the voice");
  return k;
}
const sayCount = (w: FakeWorker) => w.says().length;

// #0157 (11-30 real call: her opening was made and handed to the voice, he said 「喂」, the worker hushed it, hhd threw the whole
// opening away and made a new one: ~4 s more). Now the hushed pieces are held and handed again once he has said nothing real.
test("voice session (#0157): he says 喂 over her opening before any of it played — it is not withdrawn; it is said (again) once he is done, and 喂 is not answered on its own", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  const k = await openingMade(t, worker, "喂，我在呢。");
  k.busy = true;
  worker.emit({ ev: "vad", state: "start" });
  worker.emit({ ev: "barge", hushMs: 80 });   // the worker hushed the pieces it had
  worker.emit({ ev: "vad", state: "end" });
  worker.emit({ ev: "stt", text: "喂", final: true, ms: 300 });
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(k.interrupted, 0, "the opening is not interrupted");
  assert.equal(worker.sent.filter((o) => o.op === "clear").length, 1, "the worker is cleared (its interrupt is finished first: Fish reconnects, ~700 ms)");
  assert.equal(sayCount(worker), 1, "the pieces are not handed again at the same moment as the clear");
  t.clock.advance(799);
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(sayCount(worker), 1, "still waiting 799 ms after the clear");
  t.clock.advance(1);
  for (let i = 0; i < 10; i++) await flush();
  const ops = worker.sent.map((o) => o.op);
  assert.equal(sayCount(worker), 2, "after 800 ms the pieces go to the voice again");
  assert.ok(ops.lastIndexOf("clear") > ops.indexOf("say") && ops.lastIndexOf("clear") < ops.lastIndexOf("say"), "clear, then (the wait), then say: " + JSON.stringify(ops));
  assert.equal(worker.says().at(-1)!.text, "喂，我在呢。");
  assert.equal(k.sent.length, 1, "no second turn is asked: the 喂 is not answered on its own");
});

test("voice session (#0157): a barge over her opening with no words after it — the opening is said once he is quiet, not made again", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  const k = await openingMade(t, worker, "喂，我在呢。");
  k.busy = true;
  worker.emit({ ev: "vad", state: "start" });
  worker.emit({ ev: "barge" });
  worker.emit({ ev: "vad", state: "end" });
  t.clock.advance(800);   // no words: the hold lets go — clear first
  for (let i = 0; i < 10; i++) await flush();
  t.clock.advance(800);   // the voice's interrupt is done: the opening goes again
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(k.interrupted, 0);
  assert.equal(sayCount(worker), 2);
  assert.equal(k.sent.length, 1, "no new turn");
});

test("voice session (#0157): he says something real over her opening — it is withdrawn as before and his line is answered", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  const k = await openingMade(t, worker, "喂，我在呢。");
  k.busy = true;
  worker.emit({ ev: "vad", state: "start" });
  worker.emit({ ev: "barge" });
  worker.emit({ ev: "vad", state: "end" });
  worker.emit({ ev: "stt", text: "我是想问你昨天那件事", final: true, ms: 300 });
  for (let i = 0; i < 10; i++) await flush();
  assert.ok(worker.sent.some((o) => o.op === "clear"), "withdrawn: the voice is cleared");
  k.busy = false;
  const k2 = await speechSession(t);
  assert.match(k2.sent.at(-1)!.text, /昨天那件事/);
  assert.equal(sayCount(worker), 1, "the opening is not handed again");
});

// #0157 (review): a reply cut by the token cap ends with the unfinished sentence dropped, not voiced
test("voice session (#0157): a reply cut by the cap (turn-end truncated) is voiced up to the last whole clause (full stop or comma)", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  const k = await speechSession(t);
  const text = "喂，我在呢。刚才在想你说的那件事然后";
  for (const c of Array.from(text)) k.emitRaw({ type: "say-part", text: c });
  k.emitRaw({ type: "say", text });
  k.emitRaw({ ...END_OK, error: "truncated" });
  for (let i = 0; i < 10; i++) await flush();
  assert.deepEqual(worker.says().map((x) => x.text), ["喂，我在呢。"]);
});

test("voice session (#0157): a cut reply with a comma in it is voiced up to the last whole clause: 「好的。」「我先说到这里，」, not the cut-off 「然后」", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  const k = await speechSession(t);
  const text = "好的。我先说到这里，然后";
  for (const c of Array.from(text)) k.emitRaw({ type: "say-part", text: c });
  k.emitRaw({ type: "say", text });
  k.emitRaw({ ...END_OK, error: "truncated" });
  for (let i = 0; i < 10; i++) await flush();
  assert.deepEqual(worker.says().map((x) => x.text), ["好的。", "我先说到这里，"]);
});

// #0157 (review 3): release() called again while the worker is settling after the clear must not hand the pieces early
test("voice session (#0157): a hello comes while the worker is settling after the clear — the opening still waits the full 800 ms", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  const k = await openingMade(t, worker, "喂，我在呢。");
  k.busy = true;
  worker.emit({ ev: "vad", state: "start" });
  worker.emit({ ev: "barge" });
  worker.emit({ ev: "vad", state: "end" });
  t.clock.advance(800);   // no words: the hold lets go, clear goes first
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(worker.sent.filter((o) => o.op === "clear").length, 1);
  t.clock.advance(300);
  worker.emit({ ev: "stt", text: "喂", final: true, ms: 300 });   // release() again, 300 ms into the wait
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(sayCount(worker), 1, "not handed again at once");
  t.clock.advance(499);
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(sayCount(worker), 1, "799 ms after the clear: still waiting");
  t.clock.advance(1);
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(sayCount(worker), 2, "800 ms after the clear: handed again");
  assert.equal(worker.sent.filter((o) => o.op === "clear").length, 1, "one clear only");
});

test("voice session (#0157): a second VAD end's timer fires while the worker is settling — the opening still waits the full 800 ms", async () => {
  const { t, worker, s } = call();
  const started = s.start(); worker.load(); await started;
  const k = await openingMade(t, worker, "喂，我在呢。");
  k.busy = true;
  worker.emit({ ev: "vad", state: "start" });
  worker.emit({ ev: "barge" });
  worker.emit({ ev: "vad", state: "end" });   // timer A at 800
  t.clock.advance(500);
  worker.emit({ ev: "vad", state: "end" });   // timer B at 1300
  t.clock.advance(300);                        // A: clear at 800, settled at 1600
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(worker.sent.filter((o) => o.op === "clear").length, 1);
  t.clock.advance(500);                        // 1300: B fires inside the wait
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(sayCount(worker), 1, "B did not hand the opening early");
  t.clock.advance(299);
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(sayCount(worker), 1, "799 ms after the clear");
  t.clock.advance(1);
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(sayCount(worker), 2, "800 ms after the clear");
  assert.equal(worker.sent.filter((o) => o.op === "clear").length, 1);
});
