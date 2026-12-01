// The voice interface's server (#0099 step 2b): listens on 127.0.0.1 only; serves only the call page, the auth and the
// call socket (anything else 404); a one-time code is traded for a session cookie (used once, 10 minutes); the socket
// wants that cookie; one call at a time; a tight machine or speech off answers busy and starts no worker. A browser from
// another origin (another port of 127.0.0.1) is refused; a tunnel's origin the role registered is let in; two roles'
// session cookies have names of their own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { makeBrain } from "./helpers.ts";
import { publicOrigins, startVoiceServer, voiceOriginsFile } from "../src/voice/server.ts";
import type { VoiceWorker, WorkerEvent } from "../src/voice/worker.ts";
import { Logger } from "../src/log.ts";

const keyFile = (() => { const f = join(mkdtempSync(join(tmpdir(), "hh-voice-")), "key"); writeFileSync(f, "k-test\n"); return f; })();

class ReadyWorker implements VoiceWorker {
  closed = false;
  readonly ready = Promise.resolve({ load_ms: 5 });
  readonly gone = new Promise<void>(() => {});
  emit: (e: WorkerEvent) => void = () => {};
  onEvent(fn: (e: WorkerEvent) => void): void { this.emit = fn; }
  onAudio(_fn: (chunk: number, pcm: Buffer) => void): void {}
  audio(): void {}
  send(): void {}
  async close(): Promise<void> { this.closed = true; }
}

async function server(o: { tight?: boolean; off?: boolean; role?: string; origins?: string[]; room?: () => Promise<boolean> } = {}) {
  const t = makeBrain({ speech: { enabled: true, keyFile } });
  const workers: ReadyWorker[] = [];
  const log = new Logger("voice", (r) => { t.logs.push(r); });
  const srv = await startVoiceServer({
    port: 0, line: () => (o.off ? null : t.brain.speechLine()), makeWorker: () => { const w = new ReadyWorker(); workers.push(w); return w; },
    loadTight: () => o.tight === true, now: Date.now, pollMs: 60_000, log,
    ...(o.role ? { role: o.role } : {}), ...(o.origins ? { origins: () => o.origins! } : {}), ...(o.room ? { makeRoom: o.room } : {}),
  });
  const base = `http://127.0.0.1:${srv.port}`;
  return { t, srv, base, workers };
}

async function cookie(base: string, code: string, origin?: string): Promise<string | null> {
  const r = await fetch(`${base}/auth`, { method: "POST", headers: { "content-type": "application/json", ...(origin ? { origin } : {}) }, body: JSON.stringify({ code }) });
  if (r.status !== 200) return null;
  return (r.headers.get("set-cookie") ?? "").split(";")[0]!;
}

function dial(base: string, c: string | null, origin?: string): Promise<{ ws: WebSocket; first: Record<string, unknown> | null; code: number | null }> {
  return new Promise((res) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/call/ws`, { headers: { ...(c ? { cookie: c } : {}), ...(origin ? { origin } : {}) } });
    let done = false;
    ws.on("message", (m, bin) => { if (!bin && !done) { done = true; res({ ws, first: JSON.parse(String(m)) as Record<string, unknown>, code: null }); } });
    ws.on("unexpected-response", (_q, r) => { done = true; res({ ws, first: null, code: r.statusCode ?? 0 }); });
    ws.on("close", (code) => { if (!done) { done = true; res({ ws, first: null, code }); } });
    ws.on("error", () => {});
  });
}

test("voice server: listens on 127.0.0.1 only; anything but the page, the auth and the socket is 404", async () => {
  const { srv, base } = await server();
  try {
    assert.equal(srv.host, "127.0.0.1");
    const page = await fetch(`${base}/call`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<html/);
    for (const p of ["/", "/call/../etc", "/api/offer", "/docs", "/call.js.map"]) assert.equal((await fetch(`${base}${p}`)).status, 404, p);
  } finally { await srv.close(); }
});

test("voice server: a one-time code is good once and for 10 minutes; the socket wants the cookie it gives", async () => {
  const { srv, base, workers } = await server();
  try {
    assert.equal((await dial(base, null)).code, 401, "no cookie: no call");
    const code = srv.newCode();
    const c = await cookie(base, code);
    assert.ok(c && c.startsWith("hhv="), String(c));
    assert.equal(await cookie(base, code), null, "used once");
    assert.equal(await cookie(base, "not-a-code"), null);
    const { ws, first } = await dial(base, c);
    ws.send(JSON.stringify({ type: "hello", client: "web", audio: { in: 16000, out: 24000 } }));
    assert.deepEqual(first, { type: "ready", load_ms: 5 });
    assert.equal(workers.length, 1);
    ws.send(JSON.stringify({ type: "hangup" }));
    await new Promise((r) => ws.on("close", r));
    assert.equal(workers[0]!.closed, true, "the worker goes with the call");
  } finally { await srv.close(); }
});

test("voice server: one call at a time; a second gets busy", async () => {
  const { srv, base } = await server();
  try {
    const c = await cookie(base, srv.newCode());
    const one = await dial(base, c);
    const two = await dial(base, c);
    assert.deepEqual(two.first, { type: "busy", why: "in-call" });
    one.ws.close();
  } finally { await srv.close(); }
});

test("voice server: a tight machine or speech off answers busy and starts no worker", async () => {
  for (const [o, why] of [[{ tight: true }, "load"], [{ off: true }, "off"]] as const) {
    const { srv, base, workers } = await server(o);
    try {
      const c = await cookie(base, srv.newCode());
      const r = await dial(base, c);
      assert.deepEqual(r.first, { type: "busy", why });
      assert.equal(workers.length, 0);
    } finally { await srv.close(); }
  }
});

test("voice server: a code not used in 10 minutes is no longer good", async () => {
  const { srv, base } = await server();
  try {
    const code = srv.newCode();
    (srv as unknown as { codes: Map<string, { until: number; test: boolean }> }).codes.set(code, { until: Date.now() - 1, test: false });
    assert.equal(await cookie(base, code), null);
  } finally { await srv.close(); }
});

test("voice server: closing while the line is still answering (W6, review0099a on 2b) ends within a second, the worker closed", async () => {
  const { t, srv, base, workers } = await server();
  const c = await cookie(base, srv.newCode());
  const { ws, first } = await dial(base, c);
  assert.equal(first?.type, "ready");
  workers[0]!.emit({ ev: "stt", text: "讲个长故事", final: true, ms: 300 });
  for (let i = 0; i < 50 && !t.driver.sessions.some((x) => x.id === "speech" && x.sent.length); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(t.driver.sessions.some((x) => x.id === "speech" && x.sent.length), "the line is in a turn the kernel never answers");
  const at = Date.now();
  await srv.close();
  const took = Date.now() - at;
  assert.ok(took < 1_000, `closed in ${took} ms`);
  assert.equal(workers[0]!.closed, true);
  assert.equal(t.brain.speechLine()!.inCall, false);
  ws.terminate();
});

test("voice server: the owner closing the page mid-turn hangs up at once too (same path)", async () => {
  const { t, srv, base, workers } = await server();
  try {
    const c = await cookie(base, srv.newCode());
    const { ws } = await dial(base, c);
    workers[0]!.emit({ ev: "stt", text: "讲个长故事", final: true, ms: 300 });
    for (let i = 0; i < 50 && !t.driver.sessions.some((x) => x.id === "speech" && x.sent.length); i++) await new Promise((r) => setTimeout(r, 5));
    ws.close();
    for (let i = 0; i < 100 && !(workers[0]!.closed && !srv.active); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(workers[0]!.closed, true);
    assert.equal(srv.active, false);
    assert.equal(t.brain.speechLine()!.inCall, false);
  } finally { await srv.close(); }
});

test("voice server: a code minted as a test makes its call a test call; an ordinary code does not", async () => {
  const { t, srv, base, workers } = await server();
  try {
    for (const [test, heard] of [[true, "测试的一句"], [false, "主人的一句"]] as const) {
      const c = await cookie(base, srv.newCode(test ? { test: true } : {}));
      const { ws } = await dial(base, c);
      workers.at(-1)!.emit({ ev: "stt", text: heard, final: true, ms: 300 });
      for (let i = 0; i < 100 && !t.brain.central.since(0).some((e) => e.kind === "input" && e.text === heard); i++) await new Promise((r) => setTimeout(r, 5));
      const input = t.brain.central.since(0).find((e) => e.kind === "input" && e.text === heard)!;
      assert.equal(input.meta?.test === true, test, heard);
      ws.close();
      for (let i = 0; i < 100 && srv.active; i++) await new Promise((r) => setTimeout(r, 10));
    }
  } finally { await srv.close(); }
});

test("voice server: a browser from another port of 127.0.0.1 is refused, its code left good; the page's own origin and a registered tunnel's are let in", async () => {
  const tunnel = "https://quick-random-words.trycloudflare.com";
  const { srv, base } = await server({ origins: [tunnel] });
  try {
    const other = "http://127.0.0.1:7790";   // another local page: a console, another role's server, a dev server
    const code = srv.newCode();
    const r = await fetch(`${base}/auth`, { method: "POST", headers: { "content-type": "application/json", origin: other }, body: JSON.stringify({ code }) });
    assert.equal(r.status, 403);
    assert.deepEqual(await r.json(), { why: "origin" }, "the page says the address is not registered");
    const c = await cookie(base, code, base);
    assert.ok(c, "refused from elsewhere, the code is still good from the page's own origin");
    assert.equal((await dial(base, c, other)).code, 403, "the owner's cookie, ridden by a page on another port: refused");
    assert.equal((await dial(base, c, "null")).code, 403, "an opaque origin is a browser too");
    const own = await dial(base, c, `http://localhost:${srv.port}`);
    assert.deepEqual(own.first?.type, "ready", "the page's own origin (localhost spelling too)");
    own.ws.close();
    await new Promise((s) => own.ws.on("close", s));
    for (let i = 0; i < 100 && srv.active; i++) await new Promise((s) => setTimeout(s, 20));   // the call cleared on the server too
    const viaTunnel = await cookie(base, srv.newCode(), tunnel);
    assert.ok(viaTunnel, "the registered tunnel's origin");
    const t = await dial(base, viaTunnel, tunnel);
    assert.equal(t.first?.type, "ready");
    t.ws.close();
  } finally { await srv.close(); }
});

test("voice server: the registered origins are https tunnels only, read from voice-origins as it is now", () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-voice-origins-"));
  assert.deepEqual(publicOrigins(dir), [], "none registered: only the page's own origin");
  writeFileSync(voiceOriginsFile(dir), "# the tunnel started at 21:50\nhttps://Quick-Words.trycloudflare.com\nhttp://127.0.0.1:7790\nhttps://localhost:8765\nhttps://127.0.0.1\nhttps://evil.example/path\nnot an origin\n");
  assert.deepEqual(publicOrigins(dir), ["https://quick-words.trycloudflare.com"]);
  writeFileSync(voiceOriginsFile(dir), "https://next-tunnel.trycloudflare.com\n");
  assert.deepEqual(publicOrigins(dir), ["https://next-tunnel.trycloudflare.com"], "a new tunnel: the line replaced, read again without a restart");
});

test("voice server: two roles on one computer have cookies of their own names; one's is no key to the other", async () => {
  const a = await server({ role: "aqing" }), b = await server({ role: "mira" });
  try {
    const ca = await cookie(a.base, a.srv.newCode());
    const cb = await cookie(b.base, b.srv.newCode());
    assert.ok(ca?.startsWith("hhv_aqing=") && cb?.startsWith("hhv_mira="), `${ca} ${cb}`);
    assert.equal((await dial(b.base, ca)).code, 401, "a's session cookie, sent to b (cookies go to every port): not b's");
    const ok = await dial(b.base, `${ca}; ${cb}`);
    assert.equal(ok.first?.type, "ready", "both in the browser, side by side: b reads its own");
    ok.ws.close();
  } finally { await a.srv.close(); await b.srv.close(); }
});

// #0118: a tight machine is not refused at once. Her own heavy work is stopped first (makeRoom: the load guard's make-room);
// the page is told to wait; only when no room can be made is the call refused
test("voice server (#0118): a tight machine makes room first — the page is told to wait, then the call goes through", async () => {
  let asked = 0;
  const { srv, base, workers } = await server({ tight: true, room: async () => { asked += 1; return true; } });
  try {
    const c = await cookie(base, srv.newCode());
    const seen: Array<Record<string, unknown>> = [];
    const r = await new Promise<WebSocket>((res) => {
      const ws = new WebSocket(`${base.replace("http", "ws")}/call/ws`, { headers: { cookie: c! } });
      ws.on("message", (m, bin) => { if (!bin) { seen.push(JSON.parse(String(m)) as Record<string, unknown>); if (seen.some((x) => x.type === "ready")) res(ws); } });
    });
    assert.equal(asked, 1);
    assert.equal(seen[0]!.type, "wait", JSON.stringify(seen));
    assert.equal(workers.length, 1, "the call was answered");
    r.close();
  } finally { await srv.close(); }
});

test("voice server (#0118): no room to be made is a refusal as before, and no worker is started", async () => {
  const { srv, base, workers, t } = await server({ tight: true, room: async () => false });
  try {
    const c = await cookie(base, srv.newCode());
    const seen: Array<Record<string, unknown>> = [];
    await new Promise<void>((res) => {
      const ws = new WebSocket(`${base.replace("http", "ws")}/call/ws`, { headers: { cookie: c! } });
      ws.on("message", (m, bin) => { if (!bin) seen.push(JSON.parse(String(m)) as Record<string, unknown>); });
      ws.on("close", () => res());
      ws.on("error", () => {});
    });
    assert.deepEqual(seen, [{ type: "wait" }, { type: "busy", why: "load" }]);
    assert.equal(workers.length, 0);
    assert.ok(t.logs.some((l) => /machine is tight/.test(String(l.msg))));
  } finally { await srv.close(); }
});

test("voice server (#0118): while room is being made a second call gets in-call; hanging up meanwhile starts no worker", async () => {
  let release: (v: boolean) => void = () => {};
  const { srv, base, workers } = await server({ tight: true, room: () => new Promise<boolean>((r) => { release = r; }) });
  try {
    const c = await cookie(base, srv.newCode());
    const one = await dial(base, c);
    assert.deepEqual(one.first, { type: "wait" });
    const two = await dial(base, c);
    assert.deepEqual(two.first, { type: "busy", why: "in-call" });
    one.ws.close();
    await new Promise((r) => setTimeout(r, 50));
    release(true);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(workers.length, 0, "he hung up while waiting");
  } finally { await srv.close(); }
});
