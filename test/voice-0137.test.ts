// #0137 (11-28 21:55, the first outbound call after #0135: connected, he heard nothing): the worker's own lines about who hushed her,
// audio that came and was not passed on, and a turn nothing of which was voiced now reach hhd's log (chunk numbers only, never words),
// so the next such call can be read instead of guessed. Plus a guard: the opener hushed before its first sound does not take the
// model's line with it (tried with the Fish-like fake in many timings: it does not).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnWorker, workerConfig } from "../src/voice/worker.ts";
import type { WorkerEvent } from "../src/voice/worker.ts";
import { speechCfg } from "../src/config.ts";

const PY = join(homedir(), ".openclaw/workspace/projects/voice-pipeline/.venv/bin/python");
const skip = existsSync(PY) ? false : "the voice python is not installed here";
const FIX = join(import.meta.dirname, "fixtures/voice");
const F = 640;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function pcmOf(file: string): Buffer { const b = readFileSync(file); for (let off = 12; off < b.length;) { const id = b.toString("ascii", off, off + 4), n = b.readUInt32LE(off + 4); if (id === "data") return b.subarray(off + 8, off + 8 + n); off += 8 + n; } throw new Error("no data chunk"); }

function call(fake: Record<string, unknown>, extra: Record<string, unknown> = { echoGuard: true }) {
  const events: Array<WorkerEvent & { at: number }> = [];
  const lines: Array<{ msg: string; f: Record<string, unknown> }> = [];
  const audio: number[] = [];
  const log = { info: (msg: string, f?: Record<string, unknown>) => { lines.push({ msg, f: f ?? {} }); }, warn: () => {} };
  // logWords off, as in production: only what hhd reads out of the worker's lines shows
  const w = spawnWorker({ python: PY, config: { ...workerConfig(speechCfg({} as never).voice), fake, ...extra }, log, readyMs: 60_000, logWords: false });
  w.onEvent((e) => events.push({ ...e, at: Date.now() }));
  w.onAudio((chunk) => audio.push(chunk));
  const queue: Buffer[] = [];
  let on = true;
  const mic = (async () => { const t0 = Date.now(); for (let n = 1; on; n++) { w.audio(queue.shift() ?? Buffer.alloc(F)); const due = t0 + n * 20 - Date.now(); if (due > 0) await sleep(due); } })();
  const speak = () => { const p = pcmOf(join(FIX, "hello-zh.wav")); for (let o = 0; o + F <= p.length; o += F) queue.push(p.subarray(o, o + F)); };
  const until = async (ok: () => boolean, ms: number) => { for (const end = Date.now() + ms; Date.now() < end && !ok();) await sleep(20); return ok(); };
  const stop = async () => { on = false; await mic; await w.close(); };
  return { w, events, lines, audio, speak, until, stop };
}

test("voice worker (#0137): he speaks while the opener is on its way — hhd's log says who hushed her and with which pieces in hand", { skip, timeout: 60_000 }, async () => {
  const c = call({ stt: [{ interim: "喂喂", final: "喂喂" }], ttsMs: 1_000, ttsDelayMs: 4_000 });   // the opener's first sound 4 s out: under a parallel run the VAD took more than the 1.2 s that 1.5 s left (bot=yes)
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 7, text: "喂 是我" }); c.w.send({ op: "say_end" });
    await sleep(300);
    c.speak();
    assert.ok(await c.until(() => c.lines.some((l) => l.msg === "voice worker hush"), 8_000), JSON.stringify(c.lines.map((l) => l.msg)));
    assert.deepEqual(c.lines.find((l) => l.msg === "voice worker hush")!.f, { busy: "yes", bot: "no", pieces: "7", chunk: "7", quiet: "no" });
  } finally { await c.stop(); }
});

test("voice worker (#0137): a turn the voice fails on is in hhd's log with its chunk and pieces", { skip, timeout: 60_000 }, async () => {
  const c = call({ ttsFail: 1 });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 4, text: "你好呀" }); c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.lines.some((l) => l.msg === "voice tts lost"), 8_000), JSON.stringify(c.lines.map((l) => l.msg)));
    const lost = c.lines.find((l) => l.msg === "voice tts lost")!;
    assert.equal(lost.f.pieces, "4");
    assert.equal(lost.f.quiet, "no");
  } finally { await c.stop(); }
});

test("voice worker (#0137, guard): the opener hushed before its first sound does not take the model's line with it (Fish-like fake)", { skip, timeout: 60_000 }, async () => {
  const c = call({ stt: [{ interim: "喂喂", final: "喂喂" }], fishBuffer: true, ttfbMs: 1_800, msPerChar: 200, fishRate: 5, stopMs: 1_000 });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "喂 是我" }); c.w.send({ op: "say_end" });
    await sleep(600);
    c.speak();
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "stt"), 10_000), "his line came");
    c.w.send({ op: "say", chunk: 2, text: "嗯，在的，你说。" }); c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.audio.includes(2), 8_000), `the model's line came out: ${JSON.stringify(c.lines.map((l) => [l.msg, l.f]))}`);
  } finally { await c.stop(); }
});

test("voice worker (#0137, review0137 D): the worker's three stderr lines become hhd log lines — chunk numbers only, whatever speech.logWords says", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-fakeworker-"));
  const script = join(dir, "w.py");
  writeFileSync(script, [
    "import sys, time",
    "w = sys.stderr.write",
    "w('voice_worker: barge: busy=yes bot=no pieces=[7,8] chunk=7 quiet=no\\n')",
    "w('voice_worker: tts: dropped nochunk=3 quiet=2 chunk=7 pieces=[8]\\n')",
    "w('voice_worker: tts: nothing voiced chunk=None pieces=[8] quiet=no\\n')",
    "sys.stderr.flush(); time.sleep(1.5)",
  ].join("\n"));
  const lines: Array<{ msg: string; f: Record<string, unknown> }> = [];
  const log = { info: (msg: string, f?: Record<string, unknown>) => { lines.push({ msg, f: f ?? {} }); }, warn: () => {} };
  for (const logWords of [false, true]) {
    lines.length = 0;
    const w = spawnWorker({ python: "python3", script, config: {}, log, readyMs: 60_000, logWords });
    w.ready.catch(() => {});
    for (let i = 0; i < 100 && !lines.some((l) => l.msg === "voice tts lost"); i++) await sleep(30);
    await w.close();
    const by = (m: string) => lines.find((l) => l.msg === m)?.f;
    assert.deepEqual(by("voice worker hush"), { busy: "yes", bot: "no", pieces: "7,8", chunk: "7", quiet: "no" }, `logWords=${logWords}`);
    assert.deepEqual(by("voice tts dropped"), { noChunk: 3, quiet: 2, chunk: "7", pieces: "8" }, `logWords=${logWords}`);
    assert.deepEqual(by("voice tts lost"), { chunk: "None", pieces: "8", quiet: "no" }, `logWords=${logWords}`);
  }
});
