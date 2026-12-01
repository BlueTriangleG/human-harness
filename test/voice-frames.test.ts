// hhd and the voice worker talk over the worker's stdin/stdout in frames: 4 bytes of payload length, 1 byte of type
// (0 JSON, 1 audio up, 2 audio down), the payload. Audio down starts with the 4-byte number of the piece it voices.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FRAME, FrameReader, encodeAudioDown, encodeAudioUp, encodeJson, decodeAudioDown } from "../src/voice/frames.ts";

test("voice frames: JSON and audio round-trip, however the bytes are split on the way", () => {
  const pcm = Buffer.from([1, 2, 3, 4, 5, 6]);
  const all = Buffer.concat([encodeJson({ ev: "ready", load_ms: 12 }), encodeAudioUp(pcm), encodeAudioDown(7, pcm), encodeJson({ ev: "vad", state: "end" })]);
  for (const step of [1, 3, 7, all.length]) {
    const r = new FrameReader();
    const got: Array<{ type: number; payload: Buffer }> = [];
    for (let i = 0; i < all.length; i += step) got.push(...r.push(all.subarray(i, i + step)));
    assert.deepEqual(got.map((f) => f.type), [FRAME.json, FRAME.audioUp, FRAME.audioDown, FRAME.json], `step ${step}`);
    assert.deepEqual(JSON.parse(got[0]!.payload.toString()), { ev: "ready", load_ms: 12 });
    assert.deepEqual(got[1]!.payload, pcm);
    assert.deepEqual(decodeAudioDown(got[2]!.payload), { chunk: 7, pcm });
  }
});

test("voice frames: a frame that claims more than 16 MB is refused (a broken stream does not eat the memory)", () => {
  const r = new FrameReader();
  const bad = Buffer.alloc(5);
  bad.writeUInt32BE(17 * 1024 * 1024, 0);
  assert.throws(() => r.push(bad), /too large/);
});

test("voice worker: a worker that dies at once fails ready, and writing to it afterwards does not bring the process down", async () => {
  const { spawnWorker } = await import("../src/voice/worker.ts");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "hh-voice-"));
  const script = join(dir, "dies.py");
  // like the first E2E run: its end of the pipe is gone while the process is still there, then it exits
  writeFileSync(script, "import os, sys, time\nos.close(0)\ntime.sleep(0.5)\nsys.exit(3)\n");
  const logs: string[] = [];
  const log = { info: (m: string) => { logs.push(m); }, warn: (m: string) => { logs.push(m); } };
  const w = spawnWorker({ python: "python3", script, config: {}, log: log as never });
  await new Promise((r) => setTimeout(r, 200));
  for (let i = 0; i < 200; i++) w.audio(Buffer.alloc(640));
  await new Promise((r) => setTimeout(r, 50));
  await assert.rejects(w.ready, /exited/);
  await w.gone;
  await w.close();
  assert.ok(logs.includes("voice worker exited"));
});

// 11-25: the worker's stderr can carry a few of the call's words (its own lines quote the end of a line); in the log only
// its kinds and length, unless speech.logWords is on
test("voice worker: its stderr is logged by kind and length; with logWords, as it is", async () => {
  const { spawnWorker } = await import("../src/voice/worker.ts");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const script = join(mkdtempSync(join(tmpdir(), "hh-voice-")), "says.py");
  writeFileSync(script, "import sys\nsys.stderr.write('voice_worker: turn: reads unfinished (…青柠七号)\\nTraceback (most recent call last):\\n')\nsys.stderr.flush()\nsys.exit(1)\n");
  for (const logWords of [false, true]) {
    const said: Array<Record<string, unknown>> = [];
    const log = { info: (m: string, f: Record<string, unknown>) => { if (m === "voice worker says") said.push(f); }, warn: () => {} };
    const w = spawnWorker({ python: "python3", script, config: {}, log: log as never, logWords });
    await w.ready.catch(() => {});
    await w.gone;
    await w.close();
    const all = JSON.stringify(said);
    assert.equal(all.includes("青柠七号"), logWords, all);
    if (!logWords) assert.deepEqual(said.flatMap((f) => f.kinds as string[]), ["turn", "Traceback"]);
  }
});
