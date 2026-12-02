// Ordinary phone calls through Twilio (#0133): the same call session as the web page, behind two more doors of the voice
// server. POST /twilio/voice wants Twilio's signature over the address hhd itself put on the number (the tunnel's), takes an
// inbound call only from a number on the allow list to our number and an outbound one only if it is the call just dialled,
// and answers with a <Connect><Stream> to a one-time socket path; anything else is rejected. The socket turns Twilio's
// μ-law messages into the session's frames and back: 20 ms packets, a mark before each piece (its echo is "played"),
// clear on a barge-in with the marks cleared by it not taken as played, and a hang-up that waits for the last mark.
// hh speech call opens the tunnel, points the number at it, dials and watches the call's status: not answered (no-answer,
// busy, failed, canceled, or completed with nothing answered) closes the tunnel it opened there and then, not after 10
// minutes, and the number goes back to the fallback. Nothing here calls Twilio: the API is a fake, and so is cloudflared.
// The phone numbers are made up and ten digits at most (see no-role-trace).
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { makeBrain } from "./helpers.ts";
import { speechCfg } from "../src/config.ts";
import { parse } from "../src/cli-parse.ts";
import { handle } from "../src/control.ts";
import { B } from "../src/lang/index.ts";
import { Logger } from "../src/log.ts";
import type { LogRecord } from "../src/log.ts";
import { PRELOAD_KEEP_MS, PRELOAD_MAX_MS, startVoiceServer, workerConfigFor } from "../src/voice/server.ts";
import { Phone, TwilioStream, maskNumber, reachByAuthority, signatureOk, twilioSignature } from "../src/voice/twilio.ts";
import type { TunnelCtl } from "../src/voice/twilio.ts";
import { readCreds, twilioApi, DEFAULT_API_BASE } from "../src/voice/twilio_rest.ts";
import type { CallStatus, TwilioApi } from "../src/voice/twilio_rest.ts";
import type { VoiceSession } from "../src/voice/session.ts";
import type { VoiceWorker, WorkerEvent } from "../src/voice/worker.ts";
import { linearToMulaw, mulawToLinear } from "../src/voice/mulaw.ts";
import { request } from "node:http";
import { phoneFrom } from "../src/voice/twilio.ts";

const FAKE_CLOUDFLARED = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "voice", "fake-cloudflared.mjs");
const keyFile = (() => { const f = join(mkdtempSync(join(tmpdir(), "hh-twilio-")), "key"); writeFileSync(f, "k-test\n"); return f; })();
const OWNER = "+6140000001", OURS = "+6130000002", STRANGER = "+6149999999";
const ACC = `AC${"0".repeat(32)}`, TOKEN = "fake-auth-token", FALLBACK = "https://fallback.example/twiml";
const CALL_OUT = `CA${"b".repeat(32)}`;

function fakeApi(o: { statuses?: Array<CallStatus | Error>; bought?: boolean } = {}) {
  const calls: Array<{ what: string; args: unknown[] }> = [];
  const statuses = [...(o.statuses ?? [])];
  const api: TwilioApi = {
    creds: () => ({ accountSid: ACC, authToken: TOKEN, number: OURS, fallbackUrl: FALLBACK }),
    numberSid: async () => (o.bought === false ? null : `PN${"a".repeat(32)}`),
    setVoiceUrl: async (...args) => { calls.push({ what: "url", args }); },
    dial: async (...args) => { calls.push({ what: "dial", args }); return CALL_OUT; },
    status: async () => { const s = statuses.length > 1 ? statuses.shift()! : statuses[0] ?? "ringing"; if (s instanceof Error) throw s; return s; },   // the last one stays
    redirect: async (...args) => { calls.push({ what: "redirect", args }); },
  };
  return { api, calls };
}
function logs() { const out: LogRecord[] = []; return { out, log: new Logger("voice", (r) => { out.push(r); }) }; }
const phone = (api: TwilioApi, o: { now?: () => number; log?: Logger; sleep?: (ms: number) => Promise<void>; reach?: (url: string) => Promise<boolean> } = {}) =>
  new Phone({ api, allow: [OWNER], fallbackUrl: FALLBACK, now: o.now ?? Date.now, log: o.log ?? logs().log, sleep: o.sleep ?? (async () => {}), reach: o.reach ?? (async () => true) });
/** a sleep that lets the watch poll n times, then holds it there */
const pollsThen = (n: number) => { let i = 0; return async () => { if (i++ >= n) await new Promise(() => {}); }; };

function signed(base: string, path: string, fields: Record<string, string>, token = TOKEN) {
  const params = new URLSearchParams({ AccountSid: ACC, ...fields });
  return { params, signature: twilioSignature(token, base + path, params) };
}
const ask = (base: string | null, fields: Record<string, string>, o: { inCall?: boolean; lineOn?: boolean; tight?: boolean; token?: string; sign?: string } = {}) => {
  const s = signed(o.sign ?? base ?? "https://x.trycloudflare.com", "/twilio/voice", fields, o.token);
  return { base, path: "/twilio/voice", params: s.params, signature: s.signature, inCall: o.inCall ?? false, lineOn: o.lineOn ?? true, tight: o.tight ?? false };
};
const BASE = "https://fake-1.trycloudflare.com";
const inbound = (from = OWNER, to = OURS) => ({ CallSid: `CA${"c".repeat(32)}`, Direction: "inbound", From: from, To: to });

test("twilio signature: Twilio's own documented example, and a changed parameter, address or token does not pass", () => {
  // the example of Twilio's webhook security page (its numbers are joined from parts here: no-role-trace keeps long numbers out)
  const caller = "+1234" + "9013030";
  const params = new URLSearchParams({ CallSid: "CA1234567890ABCDE", Caller: caller, Digits: "1234", From: caller, To: "+1800" + "5551212" });
  const url = "https://mycompany.com/myapp.php?foo=1&bar=2";
  assert.equal(twilioSignature("12345", url, params), "0/KCTR6DLpKmkAf8muzZqo1nDgQ=");
  assert.ok(signatureOk("12345", url, params, "0/KCTR6DLpKmkAf8muzZqo1nDgQ="));
  const changed = new URLSearchParams(params); changed.set("Digits", "1235");
  assert.ok(!signatureOk("12345", url, changed, "0/KCTR6DLpKmkAf8muzZqo1nDgQ="));
  assert.ok(!signatureOk("12345", "https://mycompany.com/myapp.php?foo=1&bar=3", params, "0/KCTR6DLpKmkAf8muzZqo1nDgQ="));
  assert.ok(!signatureOk("54321", url, params, "0/KCTR6DLpKmkAf8muzZqo1nDgQ="));
  assert.ok(!signatureOk("12345", url, params, undefined));
  assert.ok(!signatureOk("12345", url, params, "short"));
});

test("twilio /voice: the owner calling our number is answered with a stream to a one-time socket path on the tunnel", () => {
  const { api } = fakeApi();
  const p = phone(api);
  const r = p.voice(ask(BASE, inbound()));
  assert.equal(r.status, 200);
  const m = /<Connect><Stream url="wss:\/\/fake-1\.trycloudflare\.com\/twilio\/ws\/([0-9a-f]{32})"\/><\/Connect><\/Response>$/.exec(r.xml);
  assert.ok(m, r.xml);
  assert.ok(!r.xml.includes("<Say"), "no wait line when the machine is not tight");
  assert.deepEqual(p.takeToken(m[1]!), { callSid: inbound().CallSid, peer: inbound().From }, "#0165: with the number that rang, to tell who it is");
  assert.equal(p.takeToken(m[1]!), null, "a token is good once");
  assert.match(p.voice(ask(BASE, inbound(), { tight: true })).xml, /<Say voice="[^"]+" language="[^"]+">[^<]+<\/Say><Connect>/);
});

test("twilio /voice: no tunnel 503, a bad signature or another account 403, a stranger or another number rejected, busy rejected as busy", () => {
  const { out, log } = logs();
  const p = phone(fakeApi().api, { log });
  assert.equal(p.voice(ask(null, inbound())).status, 503);
  assert.equal(p.voice(ask(BASE, inbound(), { token: "not-the-token" })).status, 403);
  assert.equal(p.voice(ask(BASE, inbound(), { sign: "https://other.trycloudflare.com" })).status, 403, "signed for another address");
  const other = signed(BASE, "/twilio/voice", inbound()); other.params.set("AccountSid", `AC${"9".repeat(32)}`);
  assert.equal(p.voice({ ...ask(BASE, inbound()), params: other.params, signature: twilioSignature(TOKEN, `${BASE}/twilio/voice`, other.params) }).status, 403);
  for (const f of [inbound(STRANGER), inbound(OWNER, STRANGER)]) {
    const r = p.voice(ask(BASE, f));
    assert.equal(r.status, 200);
    assert.match(r.xml, /<Response><Reject\/><\/Response>/);
  }
  assert.match(p.voice(ask(BASE, inbound(), { inCall: true })).xml, /<Reject reason="busy"\/>/);
  assert.match(p.voice(ask(BASE, inbound(), { lineOn: false })).xml, /<Reject reason="busy"\/>/);
  const refused = out.find((r) => r.msg === "voice twilio: call refused");
  assert.equal(refused?.from, maskNumber(STRANGER));
  assert.ok(!JSON.stringify(out).includes(STRANGER) && !JSON.stringify(out).includes(OWNER), "numbers are logged by their last three digits only");
});

test("twilio /voice: an outbound call is taken only if it is the one just dialled, to that number, within two minutes", async () => {
  let now = 1_000_000;
  const { api } = fakeApi({ statuses: ["in-progress"] });
  const p = phone(api, { now: () => now, sleep: pollsThen(1) });
  const out = { CallSid: CALL_OUT, Direction: "outbound-api", From: OURS, To: OWNER };
  assert.match(p.voice(ask(BASE, out)).xml, /<Response><Hangup\/><\/Response>/, "not dialled by us");
  const t: TunnelCtl = { url: BASE, waiting: false, open: async () => BASE, close: async () => {} };
  assert.deepEqual(await p.dial(t, { busy: false, lineOn: true }), { ok: true, sid: CALL_OUT, status: "in-progress", closed: false });
  assert.match(p.voice(ask(BASE, { ...out, To: STRANGER })).xml, /<Hangup\/>/, "to another number");
  now += 3 * 60_000;
  assert.match(p.voice(ask(BASE, out)).xml, /<Hangup\/>/, "too late");
  now -= 3 * 60_000;
  assert.match(p.voice(ask(BASE, out)).xml, /<Connect><Stream/);
  assert.match(p.voice(ask(BASE, out)).xml, /<Hangup\/>/, "taken once");
});

function fakeTunnel(url: string | null = null) {
  const t = {
    url, waiting: true, opened: 0, closed: [] as string[],
    open: async () => { t.opened += 1; t.url = BASE; return BASE; },
    close: async (why: string) => { t.closed.push(why); t.url = null; },
  };
  return t;
}

test("hh speech call: opens the tunnel, points the number at it with the fallback, dials the first allowed number with an 18 s ring", async () => {
  const { api, calls } = fakeApi({ statuses: ["queued", "ringing", "in-progress"] });
  const t = fakeTunnel();
  const p = phone(api);
  const orig = api.status;
  api.status = async (sid) => { const s = await orig(sid); if (s === "in-progress") p.streamStarted(sid); return s; };   // answered, and its stream came
  const r = await p.dial(t, { busy: false, lineOn: true });
  assert.deepEqual(r, { ok: true, sid: CALL_OUT, status: "in-progress", closed: false });
  assert.equal(t.opened, 1);
  assert.deepEqual(calls[0], { what: "url", args: [`${BASE}/twilio/voice`, FALLBACK] });
  assert.deepEqual(calls[1], { what: "dial", args: [{ to: OWNER, url: `${BASE}/twilio/voice`, fallback: FALLBACK, timeout: 18, timeLimit: 3_600 }] });
  await new Promise((res) => setTimeout(res, 10));
  assert.deepEqual(t.closed, [], "answered: the tunnel stays, and closes when the call hangs up");
  assert.equal(calls.filter((c) => c.what === "redirect").length, 0, "not hung up");
});

test("hh speech call: not answered (no-answer, busy, failed, canceled, or completed with nothing answered) closes the tunnel it opened there and then", async () => {
  for (const s of ["no-answer", "busy", "failed", "canceled", "completed"] as const) {
    const { out, log } = logs();
    const t = fakeTunnel();
    const r = await phone(fakeApi({ statuses: ["ringing", s] }).api, { log }).dial(t, { busy: false, lineOn: true });
    assert.deepEqual(r, { ok: true, sid: CALL_OUT, status: s, closed: true });
    assert.deepEqual(t.closed, [s], s);
    const line = out.find((x) => x.msg === "voice twilio: call not answered");
    assert.equal(line?.status, s);
    assert.equal(line?.to, maskNumber(OWNER));
    assert.equal(line?.tunnel, "closed");
  }
});

test("hh speech call: a tunnel that was already up is left up; one a call was answered on meanwhile is left up", async () => {
  const before = fakeTunnel(BASE);
  const r = await phone(fakeApi({ statuses: ["no-answer"] }).api).dial(before, { busy: false, lineOn: true });
  assert.deepEqual(r, { ok: true, sid: CALL_OUT, status: "no-answer", closed: false }, "the command does not say the tunnel was closed");
  assert.equal(before.opened, 0, "reused");
  assert.deepEqual(before.closed, []);
  const t = fakeTunnel();
  const { api } = fakeApi({ statuses: ["ringing", "no-answer"] });
  const orig = api.status;
  api.status = async (sid) => { const s = await orig(sid); if (s === "no-answer") t.waiting = false; return s; };   // he rang in and was answered
  await phone(api).dial(t, { busy: false, lineOn: true });
  assert.deepEqual(t.closed, []);
});

test("hh speech call: the command has its answer after 20 polls of ringing; status errors stop the watch after 45, the tunnel left to its own timer", async () => {
  const t = fakeTunnel();
  const { api } = fakeApi({ statuses: Array.from({ length: 45 }, () => new Error("twilio GET /Calls: 500")) });
  let polls = 0;
  const orig = api.status;
  api.status = async (sid) => { polls += 1; return orig(sid); };
  const { out, log } = logs();
  const r = await phone(api, { log }).dial(t, { busy: false, lineOn: true });
  assert.deepEqual(r, { ok: true, sid: CALL_OUT, status: "ringing", closed: false });
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(polls, 45);
  assert.deepEqual(t.closed, []);
  assert.equal(out.filter((x) => x.msg === "voice twilio: could not read the call's status").length, 1, "said once");
  assert.ok(out.some((x) => x.msg === "voice twilio: stopped watching the call; the tunnel is left to its own timer"));
});

test("hh speech call: refused for a number not allowed, during a call, a fourth time in an hour, or a number not on the account", async () => {
  const p = phone(fakeApi({ statuses: ["no-answer", "no-answer", "no-answer"] }).api);
  assert.deepEqual(await p.dial(fakeTunnel(), { to: STRANGER, busy: false, lineOn: true }), { ok: false, why: "not-allowed" });
  assert.deepEqual(await p.dial(fakeTunnel(), { busy: true, lineOn: true }), { ok: false, why: "in-call" });
  for (let i = 0; i < 3; i++) assert.equal((await p.dial(fakeTunnel(), { to: OWNER, busy: false, lineOn: true })).ok, true);
  assert.deepEqual(await p.dial(fakeTunnel(), { busy: false, lineOn: true }), { ok: false, why: "too-many" });
  const t = fakeTunnel();
  assert.deepEqual(await phone(fakeApi({ bought: false }).api).dial(t, { busy: false, lineOn: true }), { ok: false, why: "not-bought" });
  assert.equal(t.opened, 0, "no tunnel for a number not bought");
});

test("twilio REST: Basic auth, the number's SID looked up by the env file's number (and kept), the forms for the url, the call, the status and the redirect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-twilio-env-"));
  const env = join(dir, "twilio.env");
  writeFileSync(env, `email=x@example.com\naccount_sid=${ACC}\nauth_token=${TOKEN}\npicked_number=${OURS}\nfallback_url=${FALLBACK}\n`);
  assert.deepEqual(readCreds(env), { accountSid: ACC, authToken: TOKEN, number: OURS, fallbackUrl: FALLBACK });
  const sent: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
  const replies: Array<[number, unknown]> = [
    [200, { incoming_phone_numbers: [{ sid: "PNx1", phone_number: OURS }] }], [200, {}],
    [201, { sid: CALL_OUT }], [200, { status: "no-answer" }], [200, {}], [404, { message: "nope" }],
  ];
  const api = twilioApi(env, { base: "https://api.example", fetch: async (url, init) => { sent.push({ url, ...init }); const [status, body] = replies.shift()!; return { status, text: async () => JSON.stringify(body) }; } });
  await api.setVoiceUrl(`${BASE}/twilio/voice`, FALLBACK);
  assert.equal(await api.dial({ to: OWNER, url: `${BASE}/twilio/voice`, fallback: FALLBACK, timeout: 18, timeLimit: 3_600 }), CALL_OUT);
  assert.equal(await api.status(CALL_OUT), "no-answer");
  await api.redirect(CALL_OUT, "<Response><Hangup/></Response>");
  await assert.rejects(api.status("CAgone"), /404/);
  const root = `https://api.example/2010-04-01/Accounts/${ACC}`;
  assert.equal(sent[0]!.url, `${root}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(OURS)}`);
  assert.equal(sent[0]!.headers.authorization, `Basic ${Buffer.from(`${ACC}:${TOKEN}`).toString("base64")}`);
  assert.equal(sent[1]!.url, `${root}/IncomingPhoneNumbers/PNx1.json`);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(sent[1]!.body)), { VoiceUrl: `${BASE}/twilio/voice`, VoiceMethod: "POST", VoiceFallbackUrl: FALLBACK, VoiceFallbackMethod: "POST" });
  assert.equal(sent[2]!.url, `${root}/Calls.json`);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(sent[2]!.body)), { To: OWNER, From: OURS, Url: `${BASE}/twilio/voice`, Method: "POST", FallbackUrl: FALLBACK, FallbackMethod: "POST", Timeout: "18", TimeLimit: "3600" });
  assert.equal(sent[3]!.method, "GET");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(sent[4]!.body)), { Twiml: "<Response><Hangup/></Response>" });
  await api.setVoiceUrl(FALLBACK, FALLBACK).catch(() => {});
  assert.equal(sent.filter((s) => s.url.includes("PhoneNumber=")).length, 1, "the SID is looked up once");
  writeFileSync(env, "account_sid=x\n");
  assert.throws(() => readCreds(env), /picked_number/);
});

class FakeWs extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  send(s: string): void { this.sent.push(JSON.parse(s) as Record<string, unknown>); }
  close(): void { if (this.readyState !== 1) return; this.readyState = 3; this.emit("close"); }
  twilio(o: Record<string, unknown>): void { this.emit("message", Buffer.from(JSON.stringify(o)), false); }
}
const START = (callSid: string) => ({ event: "start", streamSid: "MZ1", start: { streamSid: "MZ1", callSid, accountSid: ACC, tracks: ["inbound"], customParameters: {}, mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } } });

function stream(o: { now?: () => number } = {}) {
  const ws = new FakeWs();
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const got: Array<Buffer | string> = [];
  const session = { fromClient: (x: Buffer | string) => { got.push(x); } } as unknown as VoiceSession;
  const { api, calls } = fakeApi();
  let started = 0;
  const s = new TwilioStream(ws as unknown as WebSocket, "CA1", { api, log: logs().log, now: o.now ?? Date.now, later: (fn, ms) => { timers.push({ fn, ms }); }, started: () => { started += 1; } });
  return { ws, s, timers, got, session, calls, started: () => started };
}
const tone24 = (hz: number, ms: number, amp: number) => { const n = ms * 24, b = Buffer.alloc(n * 2); for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * hz * i) / 24_000)), i * 2); return b; };
const pcm24 = (ms: number, amp = 6_000) => { const n = ms * 24, b = Buffer.alloc(n * 2); for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(amp * Math.sin(i / 5)), i * 2); return b; };

test("twilio stream: a start for another call, or not μ-law 8 kHz, is closed; no start in 5 s is closed", () => {
  const a = stream();
  a.ws.twilio(START("CA2"));
  assert.equal(a.ws.readyState, 3);
  const b = stream();
  b.ws.twilio({ ...START("CA1"), start: { ...START("CA1").start, mediaFormat: { encoding: "audio/l16", sampleRate: 16000 } } });
  assert.equal(b.ws.readyState, 3);
  const c = stream();
  assert.equal(c.timers[0]!.ms, 5_000);
  c.timers[0]!.fn();
  assert.equal(c.ws.readyState, 3);
  const d = stream();
  d.ws.twilio(START("CA1"));
  assert.equal(d.started(), 1);
  d.timers[0]!.fn();
  assert.equal(d.ws.readyState, 1, "started in time");
});

test("twilio stream: his 20 ms of μ-law reach the session as 640 bytes of 16 kHz PCM, with a ping once a second", () => {
  let now = 0;
  const t = stream({ now: () => now });
  t.ws.twilio(START("CA1"));
  t.ws.twilio({ event: "media", media: { payload: Buffer.alloc(160, linearToMulaw(1_000)).toString("base64") } });   // before the session: dropped
  t.s.attach(t.session, () => {});
  for (let i = 0; i < 3; i++) { t.ws.twilio({ event: "media", media: { track: "inbound", payload: Buffer.alloc(160, linearToMulaw(1_000)).toString("base64") } }); now += 400; }
  const audio = t.got.filter((x) => typeof x !== "string") as Buffer[];
  assert.deepEqual(audio.map((b) => b.length), [640, 640, 640]);
  assert.deepEqual(t.got.filter((x) => typeof x === "string"), [JSON.stringify({ type: "ping" })], "one ping in 1.2 s");
});

test("twilio stream: her audio goes out in 160-byte packets with the stream's sid, a mark before each piece, the mark's echo is played", () => {
  const t = stream();
  t.ws.twilio(START("CA1"));
  t.s.attach(t.session, () => {});
  t.s.client.sendJson({ type: "bot_start" });
  t.s.client.sendJson({ type: "bot_chunk", chunk: 3, text: "喂" });
  t.s.client.sendAudio(pcm24(50));   // 50 ms: two whole packets, 10 ms left over
  t.s.client.sendJson({ type: "bot_chunk", chunk: 4, text: "在呢" });   // the left-over goes out padded before the next mark
  t.s.client.sendAudio(pcm24(40));
  const kinds = t.ws.sent.map((m) => (m.event === "mark" ? `mark:${(m.mark as { name: string }).name}` : String(m.event)));
  assert.deepEqual(kinds, ["mark:c3", "media", "media", "media", "mark:c4", "media", "media"]);
  for (const m of t.ws.sent.filter((x) => x.event === "media")) {
    assert.equal(m.streamSid, "MZ1");
    assert.equal(Buffer.from((m.media as { payload: string }).payload, "base64").length, 160);
  }
  t.ws.twilio({ event: "mark", streamSid: "MZ1", mark: { name: "c3" } });
  assert.deepEqual(t.got.map((x) => { const o = JSON.parse(String(x)) as { type: string; chunk: number; waitMs: unknown }; return [o.type, o.chunk, typeof o.waitMs]; }), [["played", 3, "number"]]);
});

test("twilio stream: a barge-in's clear is sent on, and the marks Twilio echoes for what it cleared are not taken as played", () => {
  const t = stream();
  t.ws.twilio(START("CA1"));
  t.s.attach(t.session, () => {});
  t.s.client.sendJson({ type: "bot_chunk", chunk: 7, text: "一" });
  t.s.client.sendAudio(pcm24(30));
  t.s.client.sendJson({ type: "bot_chunk", chunk: 8, text: "二" });
  t.s.client.sendAudio(pcm24(30));
  t.ws.twilio({ event: "mark", mark: { name: "c7" } });
  t.s.client.sendJson({ type: "clear" });
  assert.deepEqual(t.ws.sent.at(-1), { event: "clear", streamSid: "MZ1" });
  t.ws.twilio({ event: "mark", mark: { name: "c8" } });   // echoed by the clear: never played
  t.ws.twilio({ event: "mark", mark: { name: "c99" } });   // never sent
  assert.deepEqual(t.got.map((x) => (JSON.parse(String(x)) as { chunk: number }).chunk), [7]);
});

test("twilio stream: hanging up waits for the last of her audio (its mark) up to 2 s; Twilio's stop closes; a busy says so through the API and closes", async () => {
  const t = stream();
  t.ws.twilio(START("CA1"));
  let ended = 0;
  t.s.attach(t.session, () => { ended += 1; });
  t.s.client.sendJson({ type: "bot_chunk", chunk: 1, text: "拜拜" });
  t.s.client.sendAudio(pcm24(30));
  t.s.client.close(1000);
  assert.equal(t.ws.readyState, 1, "still open: the last words are playing");
  assert.equal((t.ws.sent.at(-1)!.mark as { name: string }).name, "end");
  t.ws.twilio({ event: "mark", mark: { name: "end" } });
  assert.equal(t.ws.readyState, 3);
  assert.equal(ended, 1);
  const u = stream();
  u.ws.twilio(START("CA1"));
  u.s.attach(u.session, () => {});
  u.s.client.close(1000);
  u.timers.find((x) => x.ms === 2_000)!.fn();
  assert.equal(u.ws.readyState, 3, "no echo: closed after 2 s");
  const v = stream();
  v.ws.twilio(START("CA1"));
  v.ws.twilio({ event: "stop" });
  assert.equal(v.ws.readyState, 3);
  const w = stream();
  w.ws.twilio(START("CA1"));
  w.s.busy("load");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(w.calls[0]!.what, "redirect");
  assert.equal(w.calls[0]!.args[0], "CA1");
  assert.match(String(w.calls[0]!.args[1]), /<Say [^>]+>[^<]+<\/Say><Hangup\/><\/Response>$/);
  assert.equal(w.ws.readyState, 3);
});

class Worker implements VoiceWorker {
  closed = false;
  heard: Buffer[] = [];
  readonly ready = Promise.resolve({ load_ms: 5 });
  readonly gone = new Promise<void>(() => {});
  au: (chunk: number, pcm: Buffer) => void = () => {};
  onEvent(_fn: (e: WorkerEvent) => void): void {}
  onAudio(fn: (chunk: number, pcm: Buffer) => void): void { this.au = fn; }
  audio(pcm: Buffer): void { this.heard.push(pcm); }
  readonly sent: Array<Record<string, unknown>> = [];
  send(op: Record<string, unknown>): void { this.sent.push(op); }
  async close(): Promise<void> { this.closed = true; }
}
async function until(ok: () => boolean, ms = 3_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end && !ok(); await new Promise((r) => setTimeout(r, 10)));
  assert.ok(ok(), "timed out");
}

async function phoneServer(o: { keep?: boolean; alwaysOnNoWho?: boolean; anyone?: boolean; statuses?: Array<CallStatus | Error>; phone?: boolean; greet?: boolean; greetCache?: { next(): { text: string; pcm: Buffer | null }; save(text: string, pcm: Buffer): void }; sleep?: () => Promise<void> } = {}) {
  const t = makeBrain({ speech: { enabled: true, keyFile } });
  const workers: Worker[] = [];
  const made: unknown[] = [];
  const { api, calls } = fakeApi(o.statuses ? { statuses: o.statuses } : {});
  const { out, log } = logs();
  const srv = await startVoiceServer({
    port: 0, line: () => t.brain.speechLine(), makeWorker: (m) => { made.push(m); const w = new Worker(); workers.push(w); return w; }, loadTight: () => false, now: Date.now, pollMs: 60_000, log,
    tunnel: { stateDir: mkdtempSync(join(tmpdir(), "hh-twilio-state-")), bin: [process.execPath, FAKE_CLOUDFLARED], later: () => {}, ...(o.keep ? { backoffMs: [50], healthMs: 60_000 } : {}) },
    ...(o.keep ? { alwaysOn: true, whoIs: () => ({ name: "stranger", owner: false }) } : {}),
    ...(o.alwaysOnNoWho ? { alwaysOn: true } : {}),
    ...(o.greet ? { greet: true } : {}), ...(o.greetCache ? { greetCache: o.greetCache } : {}),
    ...(o.phone === false ? {} : { phone: new Phone({ api, allow: [OWNER], fallbackUrl: FALLBACK, ...(o.keep || o.anyone ? { anyone: true } : {}), now: Date.now, log, sleep: o.sleep ?? (async () => {}), reach: async () => true }) }),
  });
  return { t, srv, workers, calls, out, made, local: `http://127.0.0.1:${srv.port}` };
}

test("twilio through the voice server: a signed call from the owner, its stream into the same session and worker, her audio back as μ-law, his hang-up ends it all and the number goes back to the fallback", async () => {
  const { srv, workers, calls, out, local } = await phoneServer();
  try {
    const url = await srv.openPublic();
    await until(() => calls.some((c) => c.what === "url" && c.args[0] === `${url}/twilio/voice`));
    const { params, signature } = signed(url, "/twilio/voice", inbound());
    const r = await fetch(`${local}/twilio/voice`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature }, body: params.toString() });
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type") ?? "", /text\/xml/);
    const token = /\/twilio\/ws\/([0-9a-f]{32})"/.exec(await r.text())![1]!;
    const bad = await new Promise<number>((res) => { const w = new WebSocket(`${local.replace("http", "ws")}/twilio/ws/${"0".repeat(32)}`); w.on("unexpected-response", (_q, x) => res(x.statusCode ?? 0)); w.on("error", () => {}); });
    assert.equal(bad, 401);
    const forged = await new Promise<number>((res) => { const w = new WebSocket(`${local.replace("http", "ws")}/twilio/ws/${token}`, { headers: { "x-twilio-signature": "Zm9yZ2Vk" } }); w.on("unexpected-response", (_q, x) => res(x.statusCode ?? 0)); w.on("error", () => {}); });
    assert.equal(forged, 403, "a bad signature on the socket is refused…");
    const ws = new WebSocket(`${local.replace("http", "ws")}/twilio/ws/${token}`);   // …and has not used the token up
    const got: Array<Record<string, unknown>> = [];
    ws.on("message", (m) => got.push(JSON.parse(String(m)) as Record<string, unknown>));
    await new Promise((res) => ws.on("open", res));
    ws.send(JSON.stringify({ event: "connected", protocol: "Call", version: "1.0.0" }));
    ws.send(JSON.stringify(START(inbound().CallSid)));
    // the worker is made when the number rings (#0177): the call is up when it is answered, which is when the session has taken it
    await until(() => workers.length === 1 && srv.active && out.some((x) => x.msg === "voice call answered"));
    ws.send(JSON.stringify({ event: "media", media: { track: "inbound", payload: Buffer.alloc(160, 0xff).toString("base64") } }));
    await until(() => workers[0]!.heard.length === 1);
    assert.equal(workers[0]!.heard[0]!.length, 640);
    workers[0]!.au(5, tone24(1_000, 40, 8_000));
    await until(() => got.filter((m) => m.event === "media").length === 2);
    assert.deepEqual(got.map((m) => m.event), ["mark", "media", "media"]);
    assert.deepEqual(got[0]!.mark, { name: "c5" });
    // checked against the tone itself, not against the converter: 40 ms of 1 kHz at 8 kHz is 320 samples at the same level
    const heard = [...Buffer.concat(got.slice(1).map((m) => Buffer.from((m.media as { payload: string }).payload, "base64")))].map(mulawToLinear);
    assert.equal(heard.length, 320);
    const steady = heard.slice(40);   // past the filter's delay
    const level = 20 * Math.log10(Math.sqrt(steady.reduce((a, x) => a + x * x, 0) / steady.length) / (8_000 / Math.SQRT2));
    assert.ok(Math.abs(level + 6) < 1.5, `level ${level.toFixed(2)} dB: 6 dB down on the phone (#0135: gavin, "声音偏大"; less of her comes back from his speaker)`);
    const crossings = steady.slice(1).filter((x, i) => (x >= 0) !== (steady[i]! >= 0)).length;
    assert.ok(Math.abs(crossings - 70) <= 3, `${crossings} zero crossings in 35 ms (1 kHz: 70)`);
    assert.ok(out.some((x) => x.msg === "voice call answered" && x.via === "phone"));
    ws.send(JSON.stringify({ event: "stop" }));
    await until(() => workers[0]!.closed && !srv.active);
    await until(() => calls.some((c) => c.what === "url" && c.args[0] === FALLBACK));
    assert.deepEqual(calls.at(-1), { what: "url", args: [FALLBACK, FALLBACK] });
  } finally { await srv.close(); }
});

test("twilio through the voice server: no phone set up, no /twilio; hh speech call says so", async () => {
  const { t, srv, local } = await phoneServer({ phone: false });
  try {
    assert.equal((await fetch(`${local}/twilio/voice`, { method: "POST", body: "" })).status, 404);
    assert.equal(await handle(t.brain, { cmd: "speech", action: "call" }), B.speech.phone.off);
  } finally { await srv.close(); }
});

test("hh speech call through hhd: not answered, the tunnel is closed at once (nothing waits 10 minutes) and the number is back on the fallback", async () => {
  const { t, srv, calls } = await phoneServer({ statuses: ["ringing", "no-answer"] });
  try {
    const r = await handle(t.brain, { cmd: "speech", action: "call" });
    assert.equal(r, B.speech.phone.notAnswered(B.speech.phone.ended("no-answer"), true));
    assert.equal(srv.active, false, "the tunnel is not left waiting");
    await until(() => calls.at(-1)?.what === "url" && calls.at(-1)?.args[0] === FALLBACK);
    assert.equal(calls.filter((c) => c.what === "dial").length, 1);
  } finally { await srv.close(); }
});

test("hh speech call: parsed with no number or one + number; anything else is a usage error, not a line said to the phone", () => {
  assert.deepEqual(parse(["speech", "call"]), { cmd: "speech", action: "call" });
  assert.deepEqual(parse(["speech", "call", OWNER]), { cmd: "speech", action: "call", to: OWNER });
  for (const argv of [["speech", "call", "someone"], ["speech", "call", OWNER, OWNER], ["speech", "call", "6140000001"]]) {
    assert.throws(() => parse(argv), /call/, argv.join(" "));
  }
});

// --- review0133: what breaks in operation ---

test("twilio at hhd's start: the number is put back on the fallback whatever the last run left it on (①)", async () => {
  const { srv, calls } = await phoneServer();
  try {
    await until(() => calls.length > 0);
    assert.deepEqual(calls[0], { what: "url", args: [FALLBACK, FALLBACK] });
  } finally { await srv.close(); }
});

test("twilio phone from the config: no https fallback (config or env) or an unreadable env file leaves the phone off and says so (②)", () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-twilio-cfg-"));
  const env = join(dir, "twilio.env");
  writeFileSync(env, `account_sid=${ACC}\nauth_token=${TOKEN}\npicked_number=${OURS}\n`);
  const { out, log } = logs();
  assert.equal(phoneFrom({ envFile: env, allow: [OWNER] }, log), null);
  assert.ok(out.some((r) => r.msg.startsWith("voice twilio: phone off, no https fallback")));
  assert.ok(phoneFrom({ envFile: env, allow: [OWNER], fallbackUrl: FALLBACK }, log) instanceof Phone, "the config's fallback");
  writeFileSync(env, `account_sid=${ACC}\nauth_token=${TOKEN}\npicked_number=${OURS}\nfallback_url=${FALLBACK}\n`);
  assert.ok(phoneFrom({ envFile: env, allow: [OWNER] }, log) instanceof Phone, "the env file's fallback");
  assert.equal(phoneFrom({ envFile: join(dir, "missing.env"), allow: [OWNER], fallbackUrl: FALLBACK }, log), null);
  assert.ok(out.some((r) => r.msg === "voice twilio: phone off, the env file is unreadable"));
});

test("twilio REST: a call that hangs is cut after its timeout, and numbers in Twilio's error text keep their last three digits only (③ ⑩)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-twilio-env-"));
  const env = join(dir, "twilio.env");
  writeFileSync(env, `account_sid=${ACC}\nauth_token=${TOKEN}\npicked_number=${OURS}\n`);
  const hangs = twilioApi(env, { timeoutMs: 30, fetch: (_u, init) => new Promise((_res, rej) => { init.signal.addEventListener("abort", () => rej(init.signal.reason)); }) });
  const t0 = Date.now();
  await assert.rejects(hangs.status(CALL_OUT), /twilio GET/);
  assert.ok(Date.now() - t0 < 2_000);
  const says = twilioApi(env, { fetch: async () => ({ status: 400, text: async () => JSON.stringify({ code: 21211, message: `The 'To' number ${OWNER} is not a valid phone number.` }) }) });
  const e = await says.dial({ to: OWNER, url: `${BASE}/twilio/voice`, fallback: FALLBACK, timeout: 18, timeLimit: 3_600 }).catch((x: unknown) => String(x));
  assert.ok(!e.includes(OWNER) && e.includes("+…001"), e);
});

test("twilio: hhd stopping waits for the number's url at most its cap, even when Twilio hangs (③)", async () => {
  const { api } = fakeApi();
  api.setVoiceUrl = () => new Promise(() => {});
  const p = phone(api);
  void p.unpoint();
  const t0 = Date.now();
  await p.settle(30);
  assert.ok(Date.now() - t0 < 1_000);
});

test("hh speech call: answered but no stream comes (a bad signature, a socket never opened) — hung up and the tunnel closed within five polls (④)", async () => {
  const { api, calls } = fakeApi({ statuses: ["ringing", "in-progress"] });
  const t = fakeTunnel();
  const { out, log } = logs();
  const r = await phone(api, { log }).dial(t, { busy: false, lineOn: true });
  assert.equal(r.ok && r.status, "in-progress", "the command hears it was picked up");
  await until(() => t.closed.length > 0);
  assert.deepEqual(t.closed, ["no-stream"]);
  const hang = calls.find((c) => c.what === "redirect");
  assert.equal(hang?.args[0], CALL_OUT);
  assert.match(String(hang?.args[1]), /<Hangup\/>/);
  assert.ok(out.some((x) => x.msg === "voice twilio: answered but no stream came, hung up" && x.tunnel === "closed"));
});

test("hh speech call: a second dial while one is ringing is refused as in a call, and the hour's count is held before any wait (⑤)", async () => {
  const { api } = fakeApi({ statuses: ["ringing", "no-answer"] });
  const p = phone(api);
  const one = p.dial(fakeTunnel(), { busy: false, lineOn: true });
  const two = await p.dial(fakeTunnel(), { busy: false, lineOn: true });
  assert.deepEqual(two, { ok: false, why: "in-call" });
  assert.equal((await one).ok, true);
  assert.equal((await p.dial(fakeTunnel(), { busy: false, lineOn: true })).ok, true, "free again once the first is over");
  const q = phone(fakeApi({ bought: false }).api);
  for (let i = 0; i < 4; i++) assert.deepEqual(await q.dial(fakeTunnel(), { busy: false, lineOn: true }), { ok: false, why: "not-bought" }, "a dial that never went out gives its place back");
});

test("hh speech call: closing the tunnel failing still answers the command (⑥); the line off is refused before anything (⑨)", async () => {
  const t = fakeTunnel();
  t.close = async () => { throw new Error("cloudflared would not die"); };
  const r = await phone(fakeApi({ statuses: ["no-answer"] }).api).dial(t, { busy: false, lineOn: true });
  assert.deepEqual(r, { ok: true, sid: CALL_OUT, status: "no-answer", closed: false });
  const u = fakeTunnel();
  const { api, calls } = fakeApi();
  assert.deepEqual(await phone(api).dial(u, { busy: false, lineOn: false }), { ok: false, why: "off" });
  assert.equal(u.opened, 0);
  assert.equal(calls.length, 0);
});

test("twilio stream: nobody heard in the first 20 s after it connects hangs up (voicemail done, a silent pickup); his voice keeps it; an hour is the limit (⑬)", () => {
  const a = stream();
  a.ws.twilio(START("CA1"));
  a.s.attach(a.session, () => {});
  a.timers.find((x) => x.ms === 20_000)!.fn();
  assert.equal(a.ws.readyState, 3);
  const b = stream();
  b.ws.twilio(START("CA1"));
  b.s.attach(b.session, () => {});
  b.s.client.sendJson({ type: "user_speaking" });
  b.timers.find((x) => x.ms === 20_000)!.fn();
  assert.equal(b.ws.readyState, 1);
  b.timers.find((x) => x.ms === 60 * 60_000)!.fn();
  assert.equal(b.ws.readyState, 3);
});

test("twilio signature: the address with or without :443 both pass (⑭)", () => {
  const params = new URLSearchParams({ CallSid: "CA1", AccountSid: ACC });
  const sig = twilioSignature(TOKEN, "https://fake-1.trycloudflare.com:443/twilio/voice", params);
  assert.ok(signatureOk(TOKEN, "https://fake-1.trycloudflare.com/twilio/voice", params, sig));
  const plain = twilioSignature(TOKEN, "https://fake-1.trycloudflare.com/twilio/voice", params);
  assert.ok(signatureOk(TOKEN, "https://fake-1.trycloudflare.com:443/twilio/voice", params, plain));
  assert.ok(!signatureOk(TOKEN, "https://fake-1.trycloudflare.com:8443/twilio/voice", params, plain));
});

test("twilio /voice: a body with a Chinese name split across two packets is read whole, so its signature holds (⑫)", async () => {
  const { srv, local } = await phoneServer();
  try {
    const url = await srv.openPublic();
    const { params, signature } = signed(url, "/twilio/voice", { ...inbound(), CallerName: "张三" });
    // send the form with the name as raw UTF-8 (Twilio's own encoding is percent-escapes; raw bytes are the case that splits a character)
    const form = [...params.entries()].map(([k, v]) => `${encodeURIComponent(k)}=${k === "CallerName" ? v : encodeURIComponent(v)}`).join("&");
    const bytes = Buffer.from(form, "utf8");
    const cut = bytes.indexOf(Buffer.from("张", "utf8")) + 1;   // in the middle of 张
    const status = await new Promise<number>((res, rej) => {
      const q = request(`${local}/twilio/voice`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature, "content-length": String(bytes.length) } }, (r) => { r.resume(); res(r.statusCode ?? 0); });
      q.on("error", rej);
      q.write(bytes.subarray(0, cut));
      setTimeout(() => { q.end(bytes.subarray(cut)); }, 20);
    });
    assert.equal(status, 200);
  } finally { await srv.close(); }
});

// #0134 (11-28 07:52:47): hh speech call dialled 0.4 s after cloudflared gave the tunnel's address; Twilio's request for the
// call's TwiML got a 502 (alert 11200), the call fell to the fallback and he heard a garbled line. The second call, with the
// tunnel opened by hand and /call answering 200 first, went through. A tunnel opened for the call is now reached from
// outside first (GET /call answering 200, about once a second for up to 20 s); not reached, it is closed and nothing dialled
test("hh speech call (#0134): a tunnel it opened is reached from outside (GET /call 200) before the number is pointed at it and dialled", async () => {
  const { api, calls } = fakeApi({ statuses: ["no-answer"] });
  const t = fakeTunnel();
  const asked: string[] = [], slept: number[] = [];
  let n = 0;
  const p = phone(api, {
    sleep: async (ms) => { slept.push(ms); },
    reach: async (u) => { asked.push(u); assert.equal(calls.length, 0, "nothing pointed or dialled before it is reached"); return ++n >= 3; },
  });
  const r = await p.dial(t, { busy: false, lineOn: true });
  assert.equal(r.ok, true);
  assert.deepEqual(asked, [`${BASE}/call`, `${BASE}/call`, `${BASE}/call`, `${BASE}/call`], "two 200s in a row (#0135)");
  assert.deepEqual(slept.slice(0, 2), [1_000, 1_000], "about a second between tries");
  assert.deepEqual(calls.slice(0, 2).map((c) => c.what), ["url", "dial"]);
});

test("hh speech call (#0134): a tunnel it opened that is not reached in about 20 s is closed, nothing is dialled, and the hour's place is given back", async () => {
  const { api, calls } = fakeApi({ statuses: ["no-answer"] });
  const { out, log } = logs();
  let up = false, tries = 0;
  const p = phone(api, { log, reach: async () => { tries += 1; return up; } });
  for (let i = 0; i < 3; i++) {
    const t = fakeTunnel();
    tries = 0;
    const r = await p.dial(t, { busy: false, lineOn: true });
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.why, "tunnel");
    assert.ok(r.ok === false && r.detail, "says why");
    assert.equal(tries, 20, "about 20 s at a try a second");
    assert.deepEqual(t.closed, ["unreachable"]);
  }
  assert.equal(calls.length, 0, "the number not pointed, nothing dialled");
  assert.ok(out.some((x) => x.level === "warn" && /not reachable/.test(x.msg)), JSON.stringify(out.map((x) => x.msg)));
  up = true;
  assert.equal((await p.dial(fakeTunnel(), { busy: false, lineOn: true })).ok, true, "not counted as dials, nor left in a call");
});

test("hh speech call (#0134): a tunnel already up (hh speech link --public) is not probed again", async () => {
  const { api, calls } = fakeApi({ statuses: ["no-answer"] });
  let tries = 0;
  const r = await phone(api, { reach: async () => { tries += 1; return false; } }).dial(fakeTunnel(BASE), { busy: false, lineOn: true });
  assert.equal(r.ok, true);
  assert.equal(tries, 0);
  assert.equal(calls.filter((c) => c.what === "dial").length, 1);
});

// #0134 ②: the session is told the call is one she made (Direction outbound-api on /twilio/voice), all the way from the
// token to the session — on it nothing is played at connect; a call to her still opens with the kept line at once
async function connected(srv: { openPublic(): Promise<string> }, calls: Array<{ what: string; args: unknown[] }>, local: string, fields: Record<string, string>, dial?: () => void) {
  const url = await srv.openPublic();
  await until(() => calls.some((c) => c.what === "url" && c.args[0] === `${url}/twilio/voice`));
  if (dial) { dial(); await until(() => calls.some((c) => c.what === "dial")); }
  const { params, signature } = signed(url, "/twilio/voice", fields);
  const r = await fetch(`${local}/twilio/voice`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature }, body: params.toString() });
  const token = /\/twilio\/ws\/([0-9a-f]{32})"/.exec(await r.text())![1]!;
  const ws = new WebSocket(`${local.replace("http", "ws")}/twilio/ws/${token}`);
  const got: Array<Record<string, unknown>> = [];
  ws.on("message", (m) => got.push(JSON.parse(String(m)) as Record<string, unknown>));
  await new Promise((res) => ws.on("open", res));
  ws.send(JSON.stringify(START(fields.CallSid!)));
  return { ws, got };
}
test("twilio through the voice server (#0135): a call she made opens with the kept outbound line the moment it connects, its worker guards against her echo; a call to her opens with the usual line", async () => {
  const asked: unknown[] = [];
  const greetCache = { next: (o?: { out?: boolean }) => { asked.push(o); return { text: o?.out ? "喂 是我" : "喂 我在呢", pcm: Buffer.alloc(4_800, 1) }; }, save: () => {} };
  const a = await phoneServer({ greet: true, greetCache });
  try {
    const { got } = await connected(a.srv, a.calls, a.local, inbound());
    await until(() => got.some((m) => m.event === "media"));
  } finally { await a.srv.close(); }
  const b = await phoneServer({ greet: true, greetCache, statuses: ["ringing"], sleep: pollsThen(0) });
  try {
    const { got } = await connected(b.srv, b.calls, b.local, { CallSid: CALL_OUT, Direction: "outbound-api", From: OURS, To: OWNER }, () => { void b.srv.call(); });
    await until(() => b.workers.length === 1 && b.out.some((x) => x.msg === "voice call answered"));
    await until(() => got.some((m) => m.event === "media"));
    assert.ok(b.out.some((x) => x.msg === "voice opener" && x.kept === true), JSON.stringify(b.out.map((x) => x.msg)));
    assert.deepEqual(asked, [undefined, { out: true }], "the call to her the usual set, the one she made the outbound set");
    assert.deepEqual(b.made, [{ phone: true }], "a phone call's worker is made with the echo guard");
    assert.ok(b.workers[0]!.sent.some((o) => o.op === "echo_ref"), "and told where the kept line went out");
  } finally { await b.srv.close(); }
});

// #0135 (11-28 19:38): hh speech call opened a tunnel and probed it at once, about a second after cloudflared gave the address:
// the record was not there yet, the machine's resolver (223.6.6.6) cached the "no such name" for its 60 s, and every probe in
// the next 20 s hit that cache (curl on the same address: 000). Lab 11-28 19:46–19:52: the machine's resolver stayed NX
// to +78 s, trycloudflare.com's own name server answered at +2 s, and a request to that address (by IP, the name as SNI)
// reached Cloudflare at once. The probe now asks the zone's own name server and goes to the address it gives; the
// machine's resolver is never asked for the new name, so nothing is cached against it (Twilio's resolver neither)
test("hh speech call (#0135): the probe asks the tunnel zone's own name server and requests /call at that address, with the name; no address yet is not reached", async () => {
  const askedNs: string[] = [], got: Array<[string, string, string]> = [];
  let answers = 0;
  const io = {
    authority: async (host: string) => { askedNs.push(host); return ++answers >= 2 ? ["104.16.230.132"] : []; },
    get: async (ip: string, host: string, path: string) => { got.push([ip, host, path]); return 200; },
  };
  const url = "https://visits-facing-pci-table.trycloudflare.com/call";
  assert.equal(await reachByAuthority(url, io), false, "no record at the name server yet");
  assert.equal(got.length, 0, "nothing requested without an address");
  assert.equal(await reachByAuthority(url, io), true);
  assert.deepEqual(askedNs, ["visits-facing-pci-table.trycloudflare.com", "visits-facing-pci-table.trycloudflare.com"]);
  assert.deepEqual(got, [["104.16.230.132", "visits-facing-pci-table.trycloudflare.com", "/call"]]);
  const bad = { authority: async () => ["104.16.230.132"], get: async () => 502 };
  assert.equal(await reachByAuthority(url, bad), false, "only 200 is reached");
  const down = { authority: async () => { throw new Error("ETIMEOUT"); }, get: async () => 200 };
  assert.equal(await reachByAuthority(url, down), false, "an error is not reached");
});

test("hh speech call (#0135): it dials only after two 200s in a row — one answer then a miss starts the count again", async () => {
  const { api, calls } = fakeApi({ statuses: ["no-answer"] });
  const seq = [false, true, false, true, true];
  let i = 0;
  const p = phone(api, { reach: async () => { assert.equal(calls.filter((c) => c.what === "dial").length, 0); return seq[i++] ?? true; } });
  const r = await p.dial(fakeTunnel(), { busy: false, lineOn: true });
  assert.equal(r.ok, true);
  assert.equal(i, 5);
});

test("twilio stream (#0135): a mark coming back says how long Twilio took to play up to it (waitMs) — the phone's earMs in the turn log", () => {
  let now = 1_000;
  const t = stream({ now: () => now });
  t.ws.twilio(START("CA1"));
  t.s.attach(t.session, () => {});
  t.s.client.sendJson({ type: "bot_chunk", chunk: 3, text: "喂" });
  t.s.client.sendAudio(pcm24(40));
  now += 180;
  t.ws.twilio({ event: "mark", streamSid: "MZ1", mark: { name: "c3" } });
  assert.deepEqual(t.got, [JSON.stringify({ type: "played", chunk: 3, waitMs: 180 })]);
});

test("voice worker config (#0135): the echo guard is on for a phone call's worker only — a call on the page is as before", () => {
  const vc = speechCfg({} as never).voice;
  assert.equal(workerConfigFor(vc, "/state", true).echoGuard, true);
  assert.equal("echoGuard" in workerConfigFor(vc, "/state", false), false);
  assert.equal(workerConfigFor(vc, "/state", false).diagDir, join("/state", "voice-diag"));
});

// review0135 ①: the name-server way failing (UDP 53 blocked, the NS lookup erroring, the request erroring) must not make a
// call she makes worse than before — it falls back to the plain fetch probe. No record yet is not a failure: no fallback
// then (a fetch through the machine's resolver at that moment is what cached the "no such name")
test("hh speech call (review0135): the name-server probe erroring falls back to the plain fetch probe; no record yet does not", async () => {
  const url = "https://visits-facing-pci-table.trycloudflare.com/call";
  const plain: string[] = [];
  const fallback = async (u: string) => { plain.push(u); return true; };
  const nsDown = { authority: async () => { throw Object.assign(new Error("queryNs ECONNREFUSED"), { code: "ECONNREFUSED" }); }, get: async () => 200 };
  assert.equal(await reachByAuthority(url, nsDown, fallback), true, "the fallback's answer");
  const getDown = { authority: async () => ["104.16.230.132"], get: async () => { throw new Error("connect ETIMEDOUT"); } };
  assert.equal(await reachByAuthority(url, getDown, fallback), true);
  assert.deepEqual(plain, [url, url]);
  const notYet = { authority: async () => [] as string[], get: async () => 200 };
  assert.equal(await reachByAuthority(url, notYet, fallback), false);
  const notOk = { authority: async () => ["104.16.230.132"], get: async () => 502 };
  assert.equal(await reachByAuthority(url, notOk, fallback), false);
  assert.equal(plain.length, 2, "no record yet / a 502 do not fall back");
  const both = { authority: async () => { throw new Error("x"); }, get: async () => 200 };
  assert.equal(await reachByAuthority(url, both, async () => false), false, "the fallback says no: not reached");
});

test("twilio REST (#0147): without api_base in the env file requests go to api.twilio.com, with it to the regional host", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-twilio-base-"));
  const hit = async (extra: string): Promise<string> => {
    const env = join(dir, "t.env");
    writeFileSync(env, `account_sid=${ACC}\nauth_token=${TOKEN}\npicked_number=${OURS}\n${extra}`);
    let url = "";
    await twilioApi(env, { fetch: async (u) => { url = u; return { status: 200, text: async () => JSON.stringify({ status: "completed" }) }; } }).status(CALL_OUT);
    return url;
  };
  assert.equal(DEFAULT_API_BASE, "https://api.twilio.com");
  assert.ok((await hit("")).startsWith("https://api.twilio.com/2010-04-01/Accounts/"));
  assert.ok((await hit("api_base=https://api.sydney.au1.twilio.com\n")).startsWith("https://api.sydney.au1.twilio.com/2010-04-01/Accounts/"));
  assert.ok((await hit("api_base=https://api.sydney.au1.twilio.com/\n")).startsWith("https://api.sydney.au1.twilio.com/2010-04-01/"), "a trailing slash is dropped");
  assert.ok((await hit("api_base=\n")).startsWith("https://api.twilio.com/"), "an empty value is the default");
});

test("twilio REST (#0147): Basic uses api_key_sid:api_key_secret when both are in the env file, else account_sid:auth_token; the URL keeps account_sid and auth_token stays for signatures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-twilio-key-"));
  const run = async (extra: string) => {
    const env = join(dir, "k.env");
    writeFileSync(env, `account_sid=${ACC}\nauth_token=${TOKEN}\npicked_number=${OURS}\n${extra}`);
    let seen = { url: "", auth: "" };
    const api = twilioApi(env, { fetch: async (u, init) => { seen = { url: u, auth: init.headers.authorization ?? "" }; return { status: 200, text: async () => JSON.stringify({ status: "completed" }) }; } });
    await api.status(CALL_OUT);
    return { seen, creds: readCreds(env), api };
  };
  const basic = (a: string, b: string) => `Basic ${Buffer.from(`${a}:${b}`).toString("base64")}`;
  const withKey = await run("api_key_sid=SKfake1\napi_key_secret=fake-secret\n");
  assert.equal(withKey.seen.auth, basic("SKfake1", "fake-secret"));
  assert.ok(withKey.seen.url.includes(`/Accounts/${ACC}/`), "the URL keeps account_sid");
  assert.equal(withKey.creds.authToken, TOKEN, "the token is still there for signatures");
  assert.equal(withKey.api.creds().apiKeySid, "SKfake1");
  const none = await run("");
  assert.equal(none.seen.auth, basic(ACC, TOKEN));
  assert.deepEqual(none.creds, { accountSid: ACC, authToken: TOKEN, number: OURS, fallbackUrl: "" }, "an old env file reads exactly as before");
  assert.equal((await run("api_key_sid=SKfake1\n")).seen.auth, basic(ACC, TOKEN), "half a key is no key");
  assert.equal((await run(`api_key_sid=\napi_key_secret=\n`)).seen.auth, basic(ACC, TOKEN), "empty values are no key");
  // a signature is still checked against auth_token, not the key secret
  const sig = twilioSignature(TOKEN, "https://x.example/a", new URLSearchParams({ A: "1" }));
  assert.ok(signatureOk(TOKEN, "https://x.example/a", new URLSearchParams({ A: "1" }), sig));
  assert.ok(!signatureOk("fake-secret", "https://x.example/a", new URLSearchParams({ A: "1" }), sig));
});

// ---- #0103b: the door stays open (speech.voice.phone.alwaysOn) ----
const phoneAny = (api: TwilioApi, o: { anyone?: boolean; sleep?: (ms: number) => Promise<void>; reach?: (u: string) => Promise<boolean> } = {}) =>
  new Phone({ api, allow: [OWNER], fallbackUrl: FALLBACK, ...(o.anyone ? { anyone: true } : {}), now: Date.now, log: logs().log, sleep: o.sleep ?? (async () => {}), reach: o.reach ?? (async () => true) });

test("#0103b: with the door open a number that is not on allow is answered, and its number goes with the token as who rang; with it closed it is still turned away", async () => {
  const open = phoneAny(fakeApi().api, { anyone: true });
  const r = open.voice(ask(BASE, inbound(STRANGER)));
  assert.match(r.xml, /<Connect><Stream/);
  const tok = /\/twilio\/ws\/([0-9a-f]{32})"/.exec(r.xml)![1]!;
  assert.equal(open.takeToken(tok)?.peer, STRANGER);
  assert.match(phoneAny(fakeApi().api).voice(ask(BASE, inbound(STRANGER))).xml, /<Reject\/>/, "door closed: as before");
  // the rest of the checks stay: a bad signature, someone else's account, a call to another number
  assert.equal(open.voice(ask(BASE, inbound(STRANGER), { token: "wrong" })).status, 403);
  assert.match(open.voice(ask(BASE, inbound(STRANGER, "+6199999999"))).xml, /<Reject\/>/, "not our number");
  assert.match(open.voice(ask(BASE, inbound(STRANGER), { lineOn: false })).xml, /<Reject reason="busy"\/>/);
  // a call that she made is still only the one she dialled
  assert.match(open.voice(ask(BASE, { CallSid: CALL_OUT, Direction: "outbound-api", From: OURS, To: STRANGER })).xml, /<Hangup\/>/);
});

test("#0103b: publish() points the number at a new address only once it is known to answer; Twilio failing is tried again until it works; it stops when the tunnel has moved on", async () => {
  const { api, calls } = fakeApi();
  let fail = 2;
  const real = api.setVoiceUrl;
  api.setVoiceUrl = async (...a) => { if (fail-- > 0) throw new Error("twilio POST: 503"); await real(...a); };
  const slept: number[] = [];
  const p = phoneAny(api, { sleep: async (ms) => { slept.push(ms); } });
  await p.publish(BASE, () => true);
  assert.deepEqual(slept, [30_000, 60_000], "waits grow");
  assert.deepEqual(calls.filter((c) => c.what === "url").map((c) => c.args[0]), [`${BASE}/twilio/voice`]);
  // the tunnel moved on while it kept failing: no more tries at the old address
  const { api: api2, calls: calls2 } = fakeApi();
  api2.setVoiceUrl = async () => { throw new Error("twilio POST: 503"); };
  let live = true, tries = 0;
  await phoneAny(api2, { sleep: async () => { if (++tries >= 2) live = false; } }).publish(BASE, () => live);
  assert.equal(tries, 2);
  assert.equal(calls2.length, 0);
});

test("#0103b: reachable() asks for two good answers in a row, probe() asks once", async () => {
  const seen: string[] = [];
  const p = phoneAny(fakeApi().api, { reach: async (u) => { seen.push(u); return true; } });
  assert.equal(await p.reachable(BASE), true);
  assert.deepEqual(seen, [`${BASE}/call`, `${BASE}/call`]);
  seen.length = 0;
  assert.equal(await p.probe(BASE), true);
  assert.deepEqual(seen, [`${BASE}/call`]);
});

function keptServer(o: { statuses?: Array<CallStatus | Error>; sleep?: () => Promise<void> } = {}) {
  return phoneServer({ ...o, keep: true });
}

test("#0103b through the voice server: alwaysOn opens the tunnel at start and points the number at it, a stranger's call is answered, its hang-up leaves the tunnel and the number as they were, hhd is free to restart while idle", async () => {
  const { srv, calls, out, workers, local } = await keptServer();
  try {
    await until(() => calls.some((c) => c.what === "url" && /^https:\/\/fake-\d+\.trycloudflare\.com\/twilio\/voice$/.test(String(c.args[0]))));
    const url = String(calls.filter((c) => c.what === "url").at(-1)!.args[0]).replace("/twilio/voice", "");
    assert.equal(srv.active, false, "idle: hhd may restart");
    assert.equal(await srv.openPublic(), url, "--public and the call use the same tunnel");
    const { params, signature } = signed(url, "/twilio/voice", inbound(STRANGER));
    const r = await fetch(`${local}/twilio/voice`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature }, body: params.toString() });
    const token = /\/twilio\/ws\/([0-9a-f]{32})"/.exec(await r.text())![1]!;
    const ws = new WebSocket(`${local.replace("http", "ws")}/twilio/ws/${token}`);
    await new Promise((res) => ws.on("open", res));
    ws.send(JSON.stringify(START(inbound(STRANGER).CallSid)));
    await until(() => workers.length === 1 && out.some((x) => x.msg === "voice call answered"));
    assert.equal(srv.active, true, "in a call");
    ws.close();
    await until(() => srv.active === false);
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(await srv.openPublic(), url, "the same tunnel after the hang-up");
    assert.equal(calls.filter((c) => c.what === "url").length, 2, "boot back-to-fallback, then the tunnel's; nothing after the call");
    assert.equal(calls.filter((c) => c.what === "url").at(-1)!.args[0], `${url}/twilio/voice`);
  } finally { await srv.close(); }
  assert.equal(calls.filter((c) => c.what === "url").at(-1)!.args[0], FALLBACK, "hhd closing puts the number back on the fallback");
});

test("#0103b through the voice server: hh speech call uses the kept tunnel, it does not open another", async () => {
  const { srv, calls } = await keptServer({ statuses: ["ringing"], sleep: pollsThen(1) });
  try {
    await until(() => calls.some((c) => c.what === "url" && String(c.args[0]).includes("trycloudflare")));
    const url = await srv.openPublic();
    void srv.call();
    await until(() => calls.some((c) => c.what === "dial"));
    assert.equal((calls.find((c) => c.what === "dial")!.args[0] as { url: string }).url, `${url}/twilio/voice`);
    assert.equal(await srv.openPublic(), url);
  } finally { await srv.close(); }
});

async function ringsIn(local: string, base: string, from: string): Promise<string> {
  const { params, signature } = signed(base, "/twilio/voice", inbound(from));
  const r = await fetch(`${local}/twilio/voice`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature }, body: params.toString() });
  return r.text();
}

test("#0103b (review0103b): alwaysOn without anything to tell who rings: the door stays shut (warned), no tunnel at start, a stranger is turned away", async () => {
  const { srv, calls, out, local } = await phoneServer({ alwaysOnNoWho: true, anyone: true });
  try {
    assert.ok(out.some((x) => x.level === "warn" && /alwaysOn/.test(String(x.msg))), JSON.stringify(out.map((x) => x.msg)));
    await new Promise((res) => setTimeout(res, 150));
    assert.equal(calls.filter((c) => c.what === "url").length, 1, "only the back-to-fallback at start; no tunnel was opened");
    const url = await srv.openPublic();   // a tunnel by hand (hh speech link --public) is the old on-demand one
    await until(() => calls.filter((c) => c.what === "url").length === 2);
    assert.match(await ringsIn(local, url, STRANGER), /<Reject\/>/);
    assert.match(await ringsIn(local, url, OWNER), /<Connect><Stream/, "a number on allow still rings in");
  } finally { await srv.close(); }
});

test("#0103b (review0103b): alwaysOn false: no tunnel at start, the tunnel is the on-demand one (it counts as busy until answered), a stranger is turned away", async () => {
  const { srv, calls, local } = await phoneServer({ anyone: true });   // a Phone built open, a server not told alwaysOn: it is shut
  try {
    await new Promise((res) => setTimeout(res, 150));
    assert.equal(calls.filter((c) => c.what === "url").length, 1, "nothing opened at start");
    assert.equal(srv.active, false);
    const url = await srv.openPublic();
    assert.equal(srv.active, true, "up and not answered: busy, as before");
    await until(() => calls.filter((c) => c.what === "url").length === 2);
    assert.match(await ringsIn(local, url, STRANGER), /<Reject\/>/);
  } finally { await srv.close(); }
});

test("#0103b: what hh speech link --public and a ringing call say follows the switch: kept = the door stays open, not kept = the old closing words", async () => {
  const kept = await phoneServer({ keep: true });
  try {
    const r = await handle(kept.t.brain, { cmd: "speech", action: "link", public: true }) as string;
    assert.match(r, /一直开着|stays open/);
    assert.doesNotMatch(r, /10 分钟没人接|unanswered/);
    assert.equal(kept.srv.kept, true);
  } finally { await kept.srv.close(); }
  const old = await phoneServer({});
  try {
    const r = await handle(old.t.brain, { cmd: "speech", action: "link", public: true }) as string;
    assert.match(r, /10 分钟没人接|unanswered/);
    assert.doesNotMatch(r, /一直开着|stays open/);
    assert.equal(old.srv.kept, false);
  } finally { await old.srv.close(); }
  assert.match(B.speech.phone.ringingKept, /一直开着|stays open/);
  assert.match(B.speech.phone.ringing, /自己关隧道|closes the tunnel/);
});


// ---- #0177 (12-02 19:2x: the first seven or eight seconds of a call he could not be heard): the call is made ready before it is answered or dialled ----

/** a worker whose model load is done when the test says so */
class LateWorker extends Worker {
  open: (v: { load_ms: number }) => void = () => {};
  override readonly ready: Promise<{ load_ms: number }> = new Promise((res) => { this.open = res; });
}

/** a phone server whose workers load late; `shrink` makes the two preload waits short (the test's own clock for them) */
async function lateServer(o: { shrink?: boolean; statuses?: Array<CallStatus | Error> } = {}) {
  const t = makeBrain({ speech: { enabled: true, keyFile } });
  const workers: LateWorker[] = [];
  const { api, calls } = fakeApi(o.statuses ? { statuses: o.statuses } : {});
  const { out, log } = logs();
  const srv = await startVoiceServer({
    port: 0, line: () => t.brain.speechLine(), makeWorker: () => { const w = new LateWorker(); workers.push(w); return w; }, loadTight: () => false, now: Date.now, pollMs: 60_000, log,
    later: (fn, ms) => { setTimeout(fn, o.shrink && (ms === PRELOAD_MAX_MS || ms === PRELOAD_MAX_MS + PRELOAD_KEEP_MS) ? 150 : ms).unref(); },
    tunnel: { stateDir: mkdtempSync(join(tmpdir(), "hh-twilio-state-")), bin: [process.execPath, FAKE_CLOUDFLARED], later: () => {} },
    phone: new Phone({ api, allow: [OWNER], fallbackUrl: FALLBACK, now: Date.now, log, sleep: async () => {}, reach: async () => true }),
  });
  return { t, srv, workers, calls, out, local: `http://127.0.0.1:${srv.port}` };
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function ring(local: string, url: string, fields: Record<string, string>): Promise<Response> {
  const { params, signature } = signed(url, "/twilio/voice", fields);
  return fetch(`${local}/twilio/voice`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": signature }, body: params.toString() });
}

test("#0177: a call ringing in is answered only once its worker is loaded; the stream that comes takes that same worker", async () => {
  const { srv, workers, calls, out, local } = await lateServer();
  try {
    const url = await srv.openPublic();
    await until(() => calls.some((c) => c.what === "url" && c.args[0] === `${url}/twilio/voice`));
    const asked = ring(local, url, inbound());
    await until(() => workers.length === 1);   // the worker starts when the number rings, not when it is answered
    assert.equal(await Promise.race([asked.then(() => "answered"), sleep(200).then(() => "still ringing")]), "still ringing", "no TwiML while the worker loads");
    workers[0]!.open({ load_ms: 4_000 });
    const r = await asked;
    const token = /\/twilio\/ws\/([0-9a-f]{32})"/.exec(await r.text())![1]!;
    const pre = out.find((x) => x.msg === "voice preload");
    assert.ok(pre && pre.late === false && pre.outbound === false && typeof pre.ms === "number", JSON.stringify(pre));
    assert.equal(out.some((x) => x.msg === "voice call answered"), false, "ready is not yet answered");
    const ws = new WebSocket(`${local.replace("http", "ws")}/twilio/ws/${token}`);
    await new Promise((res) => ws.on("open", res));
    ws.send(JSON.stringify(START(inbound().CallSid)));
    await until(() => out.some((x) => x.msg === "voice call ready"));
    assert.equal(workers.length, 1, "the answered call took the worker made ready, not a second one");
    assert.ok(out.some((x) => x.msg === "voice call answered" && x.via === "phone"));
    ws.send(JSON.stringify({ event: "stop" }));
    await until(() => workers[0]!.closed && !srv.active);
  } finally { await srv.close(); }
});

test("#0177: a worker not loaded in the wait is not waited for any longer: the call is answered as before and the late one is logged", async () => {
  const { srv, workers, calls, out, local } = await lateServer({ shrink: true });
  try {
    const url = await srv.openPublic();
    await until(() => calls.some((c) => c.what === "url" && c.args[0] === `${url}/twilio/voice`));
    const r = await ring(local, url, inbound());   // the worker never comes ready
    assert.equal(r.status, 200);
    assert.match(await r.text(), /<Connect><Stream /);
    const pre = out.find((x) => x.msg === "voice preload");
    assert.ok(pre && pre.late === true, JSON.stringify(pre));
  } finally { await srv.close(); }
});

test("#0177: while one call is made ready a second ring is turned away busy, and a call made ready that no stream comes to is let go (worker closed, line free)", async () => {
  const { srv, workers, calls, out, local } = await lateServer({ shrink: true });
  try {
    const url = await srv.openPublic();
    await until(() => calls.some((c) => c.what === "url" && c.args[0] === `${url}/twilio/voice`));
    const first = ring(local, url, inbound());
    await until(() => workers.length === 1);
    const second = await ring(local, url, { ...inbound(), CallSid: `CA${"d".repeat(32)}` });
    assert.match(await second.text(), /<Reject reason="busy"\/>/);
    assert.equal(workers.length, 1, "the second ring started no worker");
    await first;
    await until(() => workers[0]!.closed);   // the caller hung up while it rang: nobody takes it
    assert.ok(out.some((x) => x.msg === "voice preload: let go" && x.why === "unclaimed"));
    const again = await ring(local, url, inbound());   // the door is free again: not busy
    assert.match(await again.text(), /<Connect><Stream /);
    assert.equal(workers.length, 2);
  } finally { await srv.close(); }
});

test("hh speech call (#0177): the number is dialled only after the call's worker is loaded; one not picked up lets what was made ready go", async () => {
  const { t, srv, workers, calls, out } = await lateServer({ statuses: ["ringing", "no-answer"] });
  try {
    const done = handle(t.brain, { cmd: "speech", action: "call" });
    await until(() => workers.length === 1);   // started with the tunnel, before dialling
    await until(() => calls.some((c) => c.what === "url"));   // the tunnel is up and the number pointed at it…
    await sleep(200);
    assert.equal(calls.filter((c) => c.what === "dial").length, 0, "…and still not dialled: the worker is loading");
    workers[0]!.open({ load_ms: 4_000 });
    assert.equal(await done, B.speech.phone.notAnswered(B.speech.phone.ended("no-answer"), true));
    assert.equal(calls.filter((c) => c.what === "dial").length, 1);
    const pre = out.find((x) => x.msg === "voice preload");
    assert.ok(pre && pre.outbound === true && pre.late === false, JSON.stringify(pre));
    await until(() => workers[0]!.closed && !srv.active);
    assert.ok(out.some((x) => x.msg === "voice preload: let go" && x.why === "not-dialled"));
  } finally { await srv.close(); }
});
