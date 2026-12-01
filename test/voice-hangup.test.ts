// #0136: hh speech --hangup on a call that is up hangs up the call itself (the session: its worker, its front end), not only the
// phone line's books. It used to close the line and leave the call up: the next thing the other side said opened a new one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { makeBrain } from "./helpers.ts";
import { handle } from "../src/control.ts";
import { Logger } from "../src/log.ts";
import { startVoiceServer } from "../src/voice/server.ts";
import type { VoiceWorker, WorkerEvent } from "../src/voice/worker.ts";

const keyFile = (() => { const f = join(mkdtempSync(join(tmpdir(), "hh-hangup-")), "key"); writeFileSync(f, "k-test\n"); return f; })();

class Worker implements VoiceWorker {
  closed = false;
  readonly ready = Promise.resolve({ load_ms: 5 });
  readonly gone = new Promise<void>(() => {});
  onEvent(_fn: (e: WorkerEvent) => void): void {}
  onAudio(_fn: (chunk: number, pcm: Buffer) => void): void {}
  audio(): void {}
  send(): void {}
  async close(): Promise<void> { this.closed = true; }
}

test("hh speech --hangup on a call that is up: the worker is closed, the front end's socket is closed, the line is not in a call", async () => {
  const t = makeBrain({ speech: { enabled: true, keyFile } });
  const workers: Worker[] = [];
  const srv = await startVoiceServer({ port: 0, line: () => t.brain.speechLine(), makeWorker: () => { const w = new Worker(); workers.push(w); return w; }, loadTight: () => false, now: Date.now, pollMs: 60_000, log: new Logger("voice", () => {}) });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const auth = await fetch(`${base}/auth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: srv.newCode() }) });
    const ws = new WebSocket(`${base.replace("http", "ws")}/call/ws`, { headers: { cookie: (auth.headers.get("set-cookie") ?? "").split(";")[0]! } });
    const closed = new Promise<void>((res) => ws.on("close", () => res()));
    await new Promise((res) => ws.on("message", res));
    assert.equal(workers.length, 1);
    await t.brain.speechLine()!.prepare();
    assert.equal(t.brain.speechLine()!.inCall, true);
    await handle(t.brain, { cmd: "speech", action: "hangup" });
    const end = Date.now() + 1_500;
    while (Date.now() < end && !workers[0]!.closed) await new Promise((r) => setTimeout(r, 10));
    assert.equal(workers[0]!.closed, true, "the call's worker is closed with the hang-up");
    await Promise.race([closed, new Promise<void>((_r, rej) => setTimeout(() => rej(new Error("the socket stayed open")), 1_500))]);
    assert.equal(t.brain.speechLine()!.inCall, false);
  } finally { await srv.close(); }
});
