// hh speech link --public (#0103): hhd starts one cloudflared quick tunnel to the voice server's own port and nothing else,
// and gives a link with a one-time code on the tunnel's address. It goes when the call answered on it hangs up, or when
// nobody answers in 10 minutes; a second one closes the first; hhd starting again ends the one a crash left behind
// (only if that pid is still a cloudflared tunnel to the port written down). A fake cloudflared prints a made-up address.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { makeBrain } from "./helpers.ts";
import { parse } from "../src/cli-parse.ts";
import { handle } from "../src/control.ts";
import { startVoiceServer } from "../src/voice/server.ts";
import { sweepTunnel, TUNNEL_WAIT_MS, tunnelHome, tunnelPidFile } from "../src/voice/tunnel.ts";
import type { VoiceWorker, WorkerEvent } from "../src/voice/worker.ts";
import { Logger } from "../src/log.ts";
import type { LogRecord } from "../src/log.ts";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "voice", "fake-cloudflared.mjs");
const keyFile = (() => { const f = join(mkdtempSync(join(tmpdir(), "hh-tunnel-")), "key"); writeFileSync(f, "k-test\n"); return f; })();

class ReadyWorker implements VoiceWorker {
  readonly ready = Promise.resolve({ load_ms: 5 });
  readonly gone = new Promise<void>(() => {});
  onEvent(_fn: (e: WorkerEvent) => void): void {}
  onAudio(_fn: (chunk: number, pcm: Buffer) => void): void {}
  audio(): void {}
  send(): void {}
  async close(): Promise<void> {}
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(ok: () => boolean, ms = 3_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) if (ok()) return true;
  return ok();
}
const pidOf = (url: string): number => Number(/fake-(\d+)\./.exec(url)?.[1]);

async function server(o: { stateDir?: string; startMs?: number; retryMs?: number[] } = {}) {
  const t = makeBrain({ speech: { enabled: true, keyFile } });
  const stateDir = o.stateDir ?? mkdtempSync(join(tmpdir(), "hh-tunnel-state-"));
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const logs: LogRecord[] = [];
  const log = new Logger("voice", (r) => { logs.push(r); });
  const srv = await startVoiceServer({
    port: 0, line: () => t.brain.speechLine(), makeWorker: () => new ReadyWorker(), loadTight: () => false, now: Date.now, pollMs: 60_000, log,
    tunnel: { stateDir, bin: [process.execPath, FAKE], later: (fn, ms) => { timers.push({ fn, ms }); }, ...(o.startMs ? { startMs: o.startMs } : {}), ...(o.retryMs ? { retryMs: o.retryMs } : {}) },
  });
  return { t, srv, stateDir, timers, logs, log, base: `http://127.0.0.1:${srv.port}` };
}

async function cookie(base: string, code: string): Promise<string | null> {
  const r = await fetch(`${base}/auth`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
  return r.status === 200 ? (r.headers.get("set-cookie") ?? "").split(";")[0]! : null;
}
function dial(base: string, c: string): Promise<WebSocket> {
  return new Promise((res) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/call/ws`, { headers: { cookie: c } });
    ws.once("message", () => res(ws));
    ws.on("error", () => {});
  });
}

test("hh speech link --public: parsed with or without --test, in either order; anything else stays a usage error", () => {
  assert.deepEqual(parse(["speech", "link", "--public"]), { cmd: "speech", action: "link", public: true });
  assert.deepEqual(parse(["speech", "link", "--public", "--test"]), { cmd: "speech", action: "link", test: true, public: true });
  assert.deepEqual(parse(["speech", "link", "--test", "--public"]), { cmd: "speech", action: "link", test: true, public: true });
  for (const argv of [["speech", "link", "--public", "--public"], ["speech", "link", "--public", "x"], ["speech", "link", "-public"]]) {
    assert.throws(() => parse(argv), /link/, argv.join(" "));
  }
});

test("--public: one tunnel to the voice port only, a clean environment, and a one-time link on its address; logged without the code", async () => {
  const { t, srv, stateDir, logs, base } = await server();
  try {
    const r = await handle(t.brain, { cmd: "speech", action: "link", public: true }) as string;
    const m = /(https:\/\/fake-(\d+)\.trycloudflare\.com)\/call#c=([0-9a-f]{24})/.exec(r);
    assert.ok(m, r);
    const pid = Number(m[2]);
    assert.ok(alive(pid));
    const got = JSON.parse(readFileSync(join(tunnelHome(stateDir), "args.json"), "utf8")) as { args: string[]; env: string[] };
    assert.deepEqual(got.args, ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${srv.port}`], "the voice port and nothing else");
    assert.deepEqual(got.env.filter((k) => k !== "__CF_USER_TEXT_ENCODING"), ["HOME", "PATH"], "no TUNNEL_* from outside");
    assert.ok(await cookie(base, m[3]!), "the code on the link is a real one-time code");
    assert.equal(srv.active, true, "waiting for the call counts as busy (a deploy does not restart under it)");
    const up = logs.find((l) => l.msg === "voice tunnel: up");
    assert.equal(up?.url, m[1]);
    assert.ok(!JSON.stringify(logs).includes(m[3]!), "the code is never logged");
  } finally { await srv.close(); }
});

test("--public: the call answered on it hangs up, the tunnel goes", async () => {
  const { srv, stateDir, logs, base } = await server();
  try {
    const url = await srv.openPublic();
    const pid = pidOf(url);
    const ws = await dial(base, (await cookie(base, srv.newCode()))!);
    assert.ok(alive(pid), "up through the call");
    ws.close();
    assert.ok(await until(() => !alive(pid)), "gone after the hangup");
    assert.ok(await until(() => !existsSync(tunnelPidFile(stateDir))));
    assert.equal(srv.active, false);
    assert.ok(logs.some((l) => l.msg === "voice tunnel: closed" && l.why === "hangup"), JSON.stringify(logs));
  } finally { await srv.close(); }
});

test("--public: nobody answering in 10 minutes closes it; an answered call keeps it past that", async () => {
  const { srv, timers, logs, base } = await server();
  try {
    const pid = pidOf(await srv.openPublic());
    const wait = timers.find((x) => x.ms === TUNNEL_WAIT_MS);
    assert.ok(wait, "a 10-minute timer");
    assert.equal(TUNNEL_WAIT_MS, 10 * 60_000);
    wait.fn();
    assert.ok(await until(() => !alive(pid)));
    assert.ok(logs.some((l) => l.msg === "voice tunnel: closed" && l.why === "unanswered"));
    assert.equal(srv.active, false);

    const pid2 = pidOf(await srv.openPublic());
    const ws = await dial(base, (await cookie(base, srv.newCode()))!);
    timers.at(-1)!.fn();
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(alive(pid2), "the call is on: the timer leaves it");
    ws.close();
    assert.ok(await until(() => !alive(pid2)));
  } finally { await srv.close(); }
});

test("--public twice: the first tunnel is closed, only one is left; closing the server ends the last", async () => {
  const { srv, stateDir, logs } = await server();
  let two = 0;
  try {
    const one = pidOf(await srv.openPublic());
    two = pidOf(await srv.openPublic());
    assert.notEqual(one, two);
    assert.ok(await until(() => !alive(one)), "the first is gone");
    assert.ok(alive(two));
    assert.ok(logs.some((l) => l.msg === "voice tunnel: closed" && l.why === "replaced"));
    assert.equal((JSON.parse(readFileSync(tunnelPidFile(stateDir), "utf8")) as { pid: number }).pid, two);
  } finally { await srv.close(); }
  assert.ok(await until(() => !alive(two)), "hhd stopping ends it");
});

test("hhd starting again ends the tunnel a crash left behind", async () => {
  const { srv, stateDir, log, logs } = await server();
  try {
    const pid = pidOf(await srv.openPublic());   // never closed: as if hhd died here
    sweepTunnel(stateDir, log);
    assert.ok(await until(() => !alive(pid)), "the orphan is gone");
    assert.equal(existsSync(tunnelPidFile(stateDir)), false);
    assert.ok(logs.some((l) => l.msg === "voice tunnel: closed" && l.why === "orphan"));
  } finally { await srv.close(); }
});

test("hhd starting again leaves alone a pid written down that is now something else", async () => {
  const other = spawn("sleep", ["30"], { stdio: "ignore" });
  try {
    const dir = mkdtempSync(join(tmpdir(), "hh-tunnel-state-"));
    writeFileSync(tunnelPidFile(dir), JSON.stringify({ pid: other.pid, port: 8765 }));
    sweepTunnel(dir, new Logger("voice", () => {}));
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(alive(other.pid!), "a pid that is now something else is left alone");
    assert.equal(existsSync(tunnelPidFile(dir)), false);
  } finally { other.kill("SIGKILL"); }
});

test("--public: a cloudflared that never gives an address is killed and the link says it failed", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "hh-tunnel-state-"));
  const { t, srv } = await server({ stateDir, startMs: 300 });
  try {
    mkdirSync(tunnelHome(stateDir), { recursive: true });
    writeFileSync(join(tunnelHome(stateDir), "mute"), "");
    const r = await handle(t.brain, { cmd: "speech", action: "link", public: true }) as string;
    assert.doesNotMatch(r, /call#c=/, r);
    const { pid } = JSON.parse(readFileSync(join(tunnelHome(stateDir), "args.json"), "utf8")) as { pid: number };
    assert.ok(await until(() => !alive(pid)), "the silent one is killed");
    assert.equal(existsSync(tunnelPidFile(stateDir)), false, "nothing left running");
    assert.equal(srv.active, false);
  } finally { await srv.close(); }
});

// #0164 (12-02 00:01 and 00:03: hhd's cloudflared exited 1 twice running, by hand a few seconds later it came up; the log had no word of why)
test("--public: a cloudflared that exits before its address is started again after a wait, and what it printed is in the log", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "hh-tunnel-state-"));
  const { t, srv, logs } = await server({ stateDir, retryMs: [20, 20] });
  try {
    mkdirSync(tunnelHome(stateDir), { recursive: true });
    writeFileSync(join(tunnelHome(stateDir), "fails"), "2");
    const r = await handle(t.brain, { cmd: "speech", action: "link", public: true }) as string;
    assert.match(r, /https:\/\/fake-\d+\.trycloudflare\.com\/call#c=/, "the third one came up");
    const again = logs.filter((l) => l.msg === "voice tunnel: could not start, trying again");
    assert.deepEqual(again.map((l) => [l.tries, l.waitMs]), [[1, 20], [2, 20]]);
    for (const l of again) assert.match(String(l.out), /429 Too Many Requests/, "its own words are in the line");
    assert.equal(logs.some((l) => l.msg === "voice tunnel: could not start"), false);
  } finally { await srv.close(); }
});

test("--public: three early exits running and it gives up, the last line says why", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "hh-tunnel-state-"));
  const { t, srv, logs } = await server({ stateDir, retryMs: [20, 20] });
  try {
    mkdirSync(tunnelHome(stateDir), { recursive: true });
    writeFileSync(join(tunnelHome(stateDir), "fails"), "9");
    const r = await handle(t.brain, { cmd: "speech", action: "link", public: true }) as string;
    assert.doesNotMatch(r, /call#c=/, r);
    const last = logs.filter((l) => l.msg === "voice tunnel: could not start");
    assert.equal(last.length, 1);
    assert.equal(last[0]!.tries, 3);
    assert.match(String(last[0]!.out), /429/);
    assert.equal(readFileSync(join(tunnelHome(stateDir), "fails"), "utf8"), "6", "started three times, no more");
    assert.equal(existsSync(tunnelPidFile(stateDir)), false);
  } finally { await srv.close(); }
});

test("--public: api.trycloudflare.com in a registration error is not taken for the tunnel's address", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "hh-tunnel-state-"));
  const { t, srv } = await server({ stateDir, startMs: 300 });
  try {
    mkdirSync(tunnelHome(stateDir), { recursive: true });
    writeFileSync(join(tunnelHome(stateDir), "api-error"), "");
    const r = await handle(t.brain, { cmd: "speech", action: "link", public: true }) as string;
    assert.doesNotMatch(r, /api\.trycloudflare\.com/, r);
    assert.doesNotMatch(r, /call#c=/, r);
    const { pid } = JSON.parse(readFileSync(join(tunnelHome(stateDir), "args.json"), "utf8")) as { pid: number };
    assert.ok(await until(() => !alive(pid)), "killed, no link sent");
    assert.equal(existsSync(tunnelPidFile(stateDir)), false);
  } finally { await srv.close(); }
});

// 11-28 rebased on #3af82fe6 (a browser only from its own page or voice-origins): the tunnel hhd opened itself is taken
// while it is up, without voice-origins, and refused once it is closed; its link does not tell her to register it
test("--public: a browser from the tunnel's own address gets in while it is up and not after; its link has no voice-origins hint", async () => {
  const { t, srv } = await server();
  const auth = async (origin: string, code: string) => (await fetch(`http://127.0.0.1:${srv.port}/auth`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ code }) })).status;
  try {
    const r = await handle(t.brain, { cmd: "speech", action: "link", public: true }) as string;
    const m = /(https:\/\/fake-\d+\.trycloudflare\.com)\/call#c=([0-9a-f]{24})/.exec(r);
    assert.ok(m, r);
    assert.ok(!r.includes("voice-origins"), r);
    assert.equal(await auth("https://fake-1.trycloudflare.com", srv.newCode()), 403, "another tunnel's address is still refused");
    assert.equal(await auth(m[1]!, m[2]!), 200, "its own address is taken");
    const code = srv.newCode();
    await srv.openPublic();   // replaces it: the old address is gone
    assert.equal(await auth(m[1]!, code), 403, "a closed tunnel's address is refused");
  } finally { await srv.close(); }
});

// ---- #0103b: keep mode (speech.voice.phone.alwaysOn): hhd opens the tunnel at start and keeps it up ----
import { makeTunnel } from "../src/voice/tunnel.ts";
import type { Tunnel, TunnelOpts } from "../src/voice/tunnel.ts";

function keeper(o: Partial<TunnelOpts> = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "hh-tunnel-keep-"));
  const ups: string[] = [], closes: Array<[string, string]> = [], timers: unknown[] = [], logs: LogRecord[] = [];
  const log = new Logger("voice", (r) => { logs.push(r); });
  const t: Tunnel = makeTunnel(8765, {
    stateDir, bin: [process.execPath, FAKE], later: (fn, ms) => { timers.push([fn, ms]); }, retryMs: [], backoffMs: [20, 40], healthMs: 15, openWaitMs: 1_000, keep: true,
    onUp: (u) => { ups.push(u); }, onClose: (u, why) => { closes.push([u, why]); }, ...o,
  }, log);
  return { t, stateDir, ups, closes, timers, logs };
}

test("keep mode: run() opens it on its own, it is not closed by a call ending or by 10 minutes, and it is never 'waiting' (hhd may restart)", async () => {
  const k = keeper();
  try {
    k.t.run();
    assert.ok(await until(() => k.ups.length === 1));
    assert.equal(k.t.url, k.ups[0]);
    assert.equal(k.t.waiting, false);
    assert.equal(k.timers.length, 0, "no 10 minute timer");
    const call = {};
    k.t.answered(call); k.t.ended(call);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(k.t.url, k.ups[0], "still up after a call ended");
    assert.deepEqual(k.closes, []);
    assert.equal(await k.t.open(), k.ups[0], "open() gives the one that is up, not another");
    assert.equal(k.ups.length, 1);
  } finally { await k.t.close("test"); }
  assert.deepEqual(k.closes.map((c) => c[1]), ["test"]);
  assert.equal(alive(pidOf(k.ups[0]!)), false);
});

test("keep mode: cloudflared dying is started again on a new address after the wait; onClose then onUp", async () => {
  const k = keeper();
  try {
    k.t.run();
    assert.ok(await until(() => k.ups.length === 1));
    const first = k.ups[0]!;
    process.kill(pidOf(first), "SIGKILL");
    assert.ok(await until(() => k.ups.length === 2), "a new one came up");
    assert.notEqual(k.ups[1], first);
    assert.deepEqual(k.closes[0]?.[1], "exited");
    assert.equal(k.t.url, k.ups[1]);
  } finally { await k.t.close("test"); }
});

test("keep mode: one that cloudflared will not give is tried again after growing waits, and comes up once it can", async () => {
  const k = keeper({ backoffMs: [10, 30] });
  const home = tunnelHome(k.stateDir);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "fails"), "3");   // the next three starts exit 1 (the fake takes one off each time)
  try {
    k.t.run();
    assert.ok(await until(() => k.ups.length === 1, 5_000), JSON.stringify(k.logs.map((l) => l.msg)));
    assert.equal(k.logs.filter((l) => l.msg === "voice tunnel: could not start").length, 3);
    const waits = k.logs.filter((l) => l.msg === "voice tunnel: starting again").map((l) => l.inMs);
    assert.deepEqual(waits, [10, 30, 30], "10, 30, then the last wait stays");
  } finally { await k.t.close("test"); }
});

test("keep mode: an address that does not answer from outside is not given out, the process is ended, and the next try is used", async () => {
  let n = 0;
  const seen: string[] = [];
  const k = keeper({ verify: async (u) => { seen.push(u); return ++n >= 2; } });
  try {
    k.t.run();
    assert.ok(await until(() => k.ups.length === 1));
    assert.equal(seen.length, 2);
    assert.equal(k.ups[0], seen[1], "only the verified one went to onUp");
    assert.equal(alive(pidOf(seen[0]!)), false, "the unreachable one is gone");
  } finally { await k.t.close("test"); }
});

test("keep mode: three probes in a row failing close it for a new one; two do not; none in a call", async () => {
  let fail = 0, busy = false;
  const k = keeper({ probe: async () => fail > 0 ? (fail--, false) : true, busy: () => busy, healthFails: 3 });
  try {
    k.t.run();
    assert.ok(await until(() => k.ups.length === 1));
    fail = 2;   // two misses, then answers: stays
    await until(() => fail === 0);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(k.ups.length, 1, "two misses do not restart it");
    busy = true; fail = 100;   // in a call: not probed at all
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(k.ups.length, 1);
    assert.equal(fail, 100, "not probed in a call");
    busy = false;   // the call is over: the misses count
    assert.ok(await until(() => k.ups.length === 2, 3_000), "three misses in a row restarted it");
    assert.equal(k.closes[0]?.[1], "unreachable");
  } finally { fail = 0; await k.t.close("test"); }
});

test("keep mode: after close() it is not started again, and open() before it is up waits for it", async () => {
  const k = keeper();
  k.t.run();
  assert.equal(await k.t.open(), await until(() => k.t.url !== null).then(() => k.t.url));
  await k.t.close("test");
  const pid = pidOf(k.ups[0]!);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(k.ups.length, 1);
  assert.equal(k.t.url, null);
  assert.equal(alive(pid), false);
  await assert.rejects(k.t.open(), /not up/);
});
