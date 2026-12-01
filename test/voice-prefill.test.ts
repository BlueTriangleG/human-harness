// #0137: the opener lines with no voice kept yet are voiced once after hhd starts (not by the first call she makes, live, where
// he can speak over a slow first sound), and a call that comes stops that at once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBrain } from "./helpers.ts";
import { startVoiceServer } from "../src/voice/server.ts";
import { prefillGreetings } from "../src/voice/prefill.ts";
import type { VoiceWorker, WorkerEvent } from "../src/voice/worker.ts";
import { Logger } from "../src/log.ts";

const keyFile = (() => { const f = join(mkdtempSync(join(tmpdir(), "hh-voice-")), "key"); writeFileSync(f, "k-test\n"); return f; })();
const silent = { info: () => {}, warn: () => {} };
const tick = () => new Promise((r) => setTimeout(r, 5));

/** a worker that voices what it is told: say → `ms` of audio for that chunk, then tts_done (or an error for the lines in `fail`) */
class Voicing implements VoiceWorker {
  closed = false;
  readonly said: string[] = [];
  /** shared with the test: "<name>:closing", "<name>:closed" in the order they happened */
  order: string[] = [];
  name = "w";
  readonly ready: Promise<{ load_ms: number }>;
  readonly gone = new Promise<void>(() => {});
  private ev: (e: WorkerEvent) => void = () => {};
  private au: (chunk: number, pcm: Buffer) => void = () => {};
  private readonly o: { ms?: number; fail?: string[]; never?: boolean };
  constructor(o: { ms?: number; fail?: string[]; never?: boolean } = {}) { this.o = o; this.ready = Promise.resolve({ load_ms: 5 }); }
  onEvent(fn: (e: WorkerEvent) => void): void { this.ev = fn; }
  onAudio(fn: (chunk: number, pcm: Buffer) => void): void { this.au = fn; }
  audio(): void {}
  send(op: Record<string, unknown>): void {
    if (op.op !== "say") return;
    const text = String(op.text), chunk = Number(op.chunk);
    this.said.push(text);
    if (this.o.never) return;
    setImmediate(() => {
      if (this.o.fail?.includes(text)) { this.ev({ ev: "error", code: "tts", detail: "nothing voiced" } as WorkerEvent); return; }
      this.au(chunk, Buffer.alloc((this.o.ms ?? 600) * 48, 3));
      this.ev({ ev: "tts_done", chunk } as WorkerEvent);
    });
  }
  async close(): Promise<void> {
    this.order.push(`${this.name}:closing`);
    await new Promise((r) => setTimeout(r, 40));   // a worker takes a moment to go
    this.closed = true;
    this.order.push(`${this.name}:closed`);
  }
}

class Cache {
  readonly saved = new Map<string, Buffer>();
  readonly lines: string[];
  constructor(lines: string[]) { this.lines = lines; }
  missing(): string[] { return this.lines.filter((l) => !this.saved.has(l)); }
  save(text: string, pcm: Buffer): void { this.saved.set(text, pcm); }
  next(): { text: string; pcm: Buffer | null } { return { text: this.lines[0]!, pcm: this.saved.get(this.lines[0]!) ?? null }; }
  readonly failed = new Set<string>();
  failedToday(t: string): boolean { return this.failed.has(t); }
  markFailed(t: string): void { this.failed.add(t); }
}

test("voice prefill (#0137): every line with no voice kept is voiced in turn by one worker, kept, and the worker is closed", async () => {
  const cache = new Cache(["喂 是我", "喂 在吗"]);
  const w = new Voicing();
  const p = prefillGreetings({ cache, makeWorker: () => w, log: silent })!;
  await p.done;
  assert.deepEqual(w.said, ["喂 是我", "喂 在吗"]);
  assert.deepEqual([...cache.saved.keys()], ["喂 是我", "喂 在吗"]);
  assert.equal(cache.saved.get("喂 是我")!.length, 600 * 48);
  assert.ok(w.closed);
});

test("voice prefill (#0137): nothing missing = no worker at all; a voice too short for its words is not kept; a failed line leaves the rest to a call", async () => {
  let made = 0;
  assert.equal(prefillGreetings({ cache: new Cache([]), makeWorker: () => { made++; return new Voicing(); }, log: silent }), null);
  assert.equal(made, 0);
  const short = new Cache(["喂 是我"]);
  await prefillGreetings({ cache: short, makeWorker: () => new Voicing({ ms: 100 }), log: silent })!.done;   // 4 chars need 240 ms
  assert.equal(short.saved.size, 0);
  const bad = new Cache(["喂 是我", "喂 在吗", "喂 我呀"]);
  const w = new Voicing({ fail: ["喂 在吗"] });
  await prefillGreetings({ cache: bad, makeWorker: () => w, log: silent })!.done;
  assert.deepEqual([...bad.saved.keys()], ["喂 是我"], "the one before the failure is kept, nothing after it is tried");
  assert.deepEqual(w.said, ["喂 是我", "喂 在吗"]);
});

test("voice prefill (#0137): stop() ends it at once, keeps nothing half-voiced, and closes the worker", async () => {
  const cache = new Cache(["喂 是我"]);
  const w = new Voicing({ never: true });
  const p = prefillGreetings({ cache, makeWorker: () => w, log: silent })!;
  await tick();
  await p.stop();
  await p.done;
  assert.ok(w.closed);
  assert.equal(cache.saved.size, 0);
});

async function server(o: { tight?: boolean; lines?: string[]; tightWhilePrefill?: boolean } = {}) {
  const t = makeBrain({ speech: { enabled: true, keyFile } });
  const workers: Voicing[] = [];
  const later: Array<{ fn: () => void; ms: number }> = [];
  const cache = new Cache(o.lines ?? ["喂 是我"]);
  const log = new Logger("voice", (r) => { t.logs.push(r); });
  const order: string[] = [];
  const srv = await startVoiceServer({
    port: 0, line: () => t.brain.speechLine(), makeWorker: () => { const w = new Voicing({ never: workers.length === 0 }); w.order = order; w.name = workers.length === 0 ? "prefill" : "call"; order.push(`${w.name}:made`); workers.push(w); return w; },
    // the prefill worker itself is what makes the machine tight, until it is closed
    loadTight: () => o.tight === true || (o.tightWhilePrefill === true && workers.length > 0 && !workers[0]!.closed), now: Date.now, pollMs: 60_000, log, greet: true, greetCache: cache,
    later: (fn, ms) => { later.push({ fn, ms }); }, prefillMs: 777,
  });
  return { srv, workers, later, cache, t, order };
}

test("voice server (#0137): after boot, on a quiet machine, the lines with no voice are voiced; a tight machine voices none", async () => {
  const a = await server();
  try {
    assert.equal(a.later.find((x) => x.ms === 777) !== undefined, true, "scheduled after prefillMs");
    a.later.find((x) => x.ms === 777)!.fn();
    assert.equal(a.workers.length, 1);
  } finally { await a.srv.close(); }
  const b = await server({ tight: true });
  try {
    b.later.find((x) => x.ms === 777)!.fn();
    assert.equal(b.workers.length, 0, "no worker while the machine is tight");
  } finally { await b.srv.close(); }
  const c = await server({ lines: [] });
  try {
    c.later.find((x) => x.ms === 777)!.fn();
    assert.equal(c.workers.length, 0, "all kept: nothing to do");
  } finally { await c.srv.close(); }
});

test("voice server (#0137): a call that comes while the lines are being voiced closes that worker first, and only then loads its own", async () => {
  const s = await server();
  try {
    s.later.find((x) => x.ms === 777)!.fn();
    assert.equal(s.workers.length, 1);
    const code = s.srv.newCode();
    const r = await fetch(`http://127.0.0.1:${s.srv.port}/auth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
    const ck = (r.headers.get("set-cookie") ?? "").split(";")[0]!;
    const WebSocket = (await import("ws")).default;
    const ws = new WebSocket(`ws://127.0.0.1:${s.srv.port}/call/ws`, { headers: { cookie: ck } });
    await new Promise<void>((res) => { ws.on("message", () => res()); ws.on("error", () => res()); });
    assert.equal(s.workers.length, 2, "the call has its own worker");
    assert.ok(s.workers[0]!.closed, "the prefill worker was closed");
    assert.deepEqual(s.order.slice(0, 4), ["prefill:made", "prefill:closing", "prefill:closed", "call:made"], "closed first (it takes a moment), only then the call's own is made");
    ws.close();
  } finally { await s.srv.close(); }
});

test("voice server (#0137, review0137 A): the prefill worker is what makes the machine tight — a call that comes then is still answered, after the prefill worker is stopped and the gate is asked again", async () => {
  const s = await server({ tightWhilePrefill: true });
  try {
    s.later.find((x) => x.ms === 777)!.fn();
    assert.equal(s.workers.length, 1);
    const code = s.srv.newCode();
    const r = await fetch(`http://127.0.0.1:${s.srv.port}/auth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
    const ck = (r.headers.get("set-cookie") ?? "").split(";")[0]!;
    const WebSocket = (await import("ws")).default;
    const ws = new WebSocket(`ws://127.0.0.1:${s.srv.port}/call/ws`, { headers: { cookie: ck } });
    // the kept opener's audio (a binary frame) can come first: wait for the text frame
    const first = await new Promise<Record<string, unknown>>((res) => { ws.on("message", (m, isBinary) => { if (!isBinary) res(JSON.parse(String(m)) as Record<string, unknown>); }); });
    assert.notEqual(first.type, "busy", JSON.stringify(first));
    assert.equal(s.workers.length, 2, "the call has its own worker");
    ws.close();
  } finally { await s.srv.close(); }
});

test("voice server (#0137, review0137 B): close() stops a running prefill first, and a prefill timer that fires after close starts nothing", async () => {
  const s = await server();
  s.later.find((x) => x.ms === 777)!.fn();
  assert.equal(s.workers.length, 1);
  await s.srv.close();
  assert.ok(s.workers[0]!.closed, "closed before close() returned");
  const again = await server({ lines: ["喂 在吗"] });
  const timer = again.later.find((x) => x.ms === 777)!;
  await again.srv.close();
  timer.fn();
  assert.equal(again.workers.length, 0, "no worker after the server was closed");
});

test("voice prefill (#0137, review0137 D): the audio that comes after stop() keeps nothing — the cache is still empty", async () => {
  const cache = new Cache(["喂 是我"]);
  let au: (chunk: number, pcm: Buffer) => void = () => {};
  let ev: (e: WorkerEvent) => void = () => {};
  const w: VoiceWorker = {
    ready: Promise.resolve({ load_ms: 1 }), gone: new Promise<void>(() => {}),
    onEvent: (fn) => { ev = fn; }, onAudio: (fn) => { au = fn; }, audio: () => {}, send: () => {}, close: async () => {},
  };
  const p = prefillGreetings({ cache, makeWorker: () => w, log: silent })!;
  await tick(); await tick();
  await p.stop();
  au(900_000, Buffer.alloc(600 * 48, 3));
  ev({ ev: "tts_done", chunk: 900_000 } as WorkerEvent);
  await p.done;
  assert.equal(cache.saved.size, 0, "nothing was kept");
});

test("voice prefill (#0137, review0137 C): a line that failed, or got too short a voice, is marked and not tried again today", async () => {
  const cache = new Cache(["喂 是我", "喂 在吗"]);
  await prefillGreetings({ cache, makeWorker: () => new Voicing({ fail: ["喂 是我"] }), log: silent })!.done;
  assert.deepEqual([...cache.failed], ["喂 是我"]);
  const w2 = new Voicing();
  await prefillGreetings({ cache, makeWorker: () => w2, log: silent })!.done;
  assert.deepEqual(w2.said, ["喂 在吗"], "the marked one is skipped");
  const short = new Cache(["喂 是我"]);
  await prefillGreetings({ cache: short, makeWorker: () => new Voicing({ ms: 100 }), log: silent })!.done;
  assert.deepEqual([...short.failed], ["喂 是我"]);
  assert.equal(prefillGreetings({ cache: short, makeWorker: () => new Voicing(), log: silent }), null, "all marked: no worker at all");
});
