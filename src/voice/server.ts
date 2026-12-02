// 说话接口的服务端（#0099 第 2 步，计划 §3）：hhd 里一个只听 127.0.0.1 的 HTTP + WebSocket。外面要连走隧道（不在 HH 里）。
// - 只放三样：GET /call（通话页）、POST /auth（一次性码换会话 cookie）、WS /call/ws（通话）；别的一律 404
// - 一次性码用一次就作废，10 分钟没用也作废（hh speech link 生成）；会话 cookie 12 小时
// - 一次只接一通；电脑紧、电话没开：回 busy，不起工作进程
// - 浏览器来的（带 Origin）只认本页的源：http://127.0.0.1:<端口>、http://localhost:<端口>，和角色登记过的公网源（隧道，见
//   voiceOriginsFile）；别的一律 403。本机 cookie 不分端口，不查的话本机任何别的端口上的网页都能拿主人浏览器里的会话
//   cookie 连上通话。没有 Origin 的（不是网页：浏览器在每个 WebSocket 握手和每个 POST 上都带）照旧要码或 cookie
// - 会话 cookie 叫 hhv_<角色 id>：同一台电脑上两个角色的通话各用各的，不互相覆盖
// - 配了 speech.voice.phone（#0133）：多两样，POST /twilio/voice 和 WS /twilio/ws/<令牌>（普通电话，src/voice/twilio.ts），
//   跟网页电话同一个会话、同一个「一次只接一通」
import { speechCfg } from "../config.ts";
import type { Config, VoiceCfg } from "../config.ts";
import { spawnWorker, workerConfig } from "./worker.ts";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import type { Logger } from "../log.ts";
import type { SpeechLine, Who } from "../speech/line.ts";
import { B } from "../lang/index.ts";
import { GreetCache } from "./greet.ts";
import { prefillGreetings } from "./prefill.ts";
import type { Prefill } from "./prefill.ts";
import { VoiceSession } from "./session.ts";
import type { SessionDeps } from "./session.ts";
import { makeTunnel, sweepTunnel } from "./tunnel.ts";
import type { TunnelOpts } from "./tunnel.ts";
import { phoneFrom, TwilioStream } from "./twilio.ts";
import type { CallPort, DialResult, Phone } from "./twilio.ts";
import type { VoiceWorker } from "./worker.ts";

export interface VoiceServerDeps {
  /** 角色 id：会话 cookie 叫 hhv_<id>（不给 = hhv） */
  role?: string;
  /** 角色登记过的公网源（每个请求现读）；不给 = 只认本机 */
  origins?: () => readonly string[];
  /** 接通、都准备好了、他还没开口：她先说（#0099 第 11 步）。hhd 开着；不给 = 不开场 */
  greet?: boolean;
  port: number;
  line: () => SpeechLine | null;
  /** #0136: a call she made is a runner's if one is armed for it: its own line (taken once), without her opener or her silence nudges */
  runner?: () => SpeechLine | null;
  /** phone: a call through Twilio (#0135: its worker guards against her own echo) */
  makeWorker: (o?: { phone?: boolean }) => VoiceWorker;
  /** 负载闸：true 就不接 */
  loadTight: () => boolean;
  /**
   * 来电时负载闸说紧：先给页面发 wait，再叫它腾（停自己的重活，真腾不出来才拒；#0118）。true = 腾出来了，接；不给 = 紧就直接拒
   */
  makeRoom?: () => Promise<boolean>;
  /** 接通先放的招呼（#0119），和沉默多久她自己接着说（毫秒）。线上给；不给 = 没有 */
  greetCache?: SessionDeps["greetCache"];
  silenceMs?: number;
  now: () => number;
  pollMs: number;
  log: Pick<Logger, "info" | "warn">;
  later?: (fn: () => void, ms: number) => void;
  /** after boot this long the opener lines with no voice kept are voiced once (#0137); not given = 45 s */
  prefillMs?: number;
  /** hh speech link --public (#0103): where its pid and HOME go; not given = no public link */
  tunnel?: TunnelOpts;
  /** 普通电话（#0133）；不给 = 没有 /twilio */
  phone?: Phone;
  /** #0103b: with a phone, keep the tunnel up from start (the number follows it) and take any number ringing in; not given = open it when a call needs it, only allow rings in */
  alwaysOn?: boolean;
  /** #0165: who a phone number is (her list); not given = every call is the owner's, as before */
  whoIs?: (number: string) => Who;
}

export interface VoiceServer {
  readonly host: string;
  readonly port: number;
  /** 一个新的一次性码 */
  newCode(o?: { test?: boolean }): string;
  /** 起一条到这个端口的外网隧道（旧的先关），回它的地址（#0103） */
  openPublic(): Promise<string>;
  /** hh speech call（#0133）：打给 allow 里的号（不给 = 第一个） */
  call(to?: string): Promise<DialResult | null>;
  /** hh speech --hangup (#0136): the call that is up (page or phone) is hung up, not only the line's books */
  hangup(why: string): Promise<void>;
  /** 正在通话，或外网链接发出去了、还没人接（最多 10 分钟）：hhd 这时不重启 */
  readonly active: boolean;
  /** #0103b: the tunnel is kept up (alwaysOn): nothing closes it after a call or 10 minutes */
  readonly kept: boolean;
  close(): Promise<void>;
}

const HOST = "127.0.0.1";
/** #0177: a dialled call that ended in one of these was not picked up */
const NO_CALL = new Set<string>(["no-answer", "busy", "failed", "canceled", "completed"]);
/** 一个码、一个会话：到什么时候作废；是不是测试电话（hh speech link --test 发的码，换来的会话也是） */
interface Entry { until: number; test: boolean }
const CODE_MS = 10 * 60_000;
const SESSION_MS = 12 * 3_600_000;
const COOKIE = "hhv";
/**
 * 角色登记的公网源（走隧道打电话时浏览器的 Origin）：状态目录里的 voice-origins，一行一个 https://主机[:端口]，# 开头的行
 * 不算。快速隧道每次起都是新域名：起了隧道就把它写进去（换隧道就整行换掉），不用重启 hhd，下一个请求就认。
 * 只认 https，不认 127.0.0.1 / localhost（本机的源上面已经认了，登记进来的只能是隧道）
 */
export const voiceOriginsFile = (stateDir: string): string => join(stateDir, "voice-origins");
const PUBLIC = /^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/;
export function publicOrigins(stateDir: string): string[] {
  try {
    return readFileSync(voiceOriginsFile(stateDir), "utf8").split("\n").map((l) => l.trim().toLowerCase())
      .filter((l) => PUBLIC.test(l) && !/^https:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(l));
  } catch { return []; }
}
const PAGE = join(dirname(fileURLToPath(import.meta.url)), "web", "call.html");

/** hhd 开机时：speech.voice.enabled 才起；端口占着、起不来只记一笔，hhd 照常 */
/** 超长音频的存档（第 7 步）：只存本机，工作进程只留最近 20 个 */
export const voiceDiagDir = (stateDir: string): string => join(stateDir, "voice-diag");

/** 沉默这么久（她的音频放完以后），她自己接着往下说（#0119） */
const SILENCE_MS = 4_500;
/**
 * 她打出去的电话：接通就放外拨那句招呼（#0135，主人 11-28 19:42：#0134 改成等他先开口以后中间空了约 5 秒，要接通就有声音），
 * 招呼放完他这么久没出声，电话线再开场（没有招呼可放时从接通算）
 */
export const OUTBOUND_WAIT_FIRST_MS = 2_000;

/**
 * #0177 (12-02 19:2x: the first seven or eight seconds of a call he could not be heard; "get it all ready, then take the call"): a call is made ready
 * (worker loaded, speech-to-text connected, line opened and warmed) before it is answered or dialled. This long at most is waited for it: Twilio
 * gives up on a webhook at 15 s, so a call not ready by now is taken as it was before
 */
export const PRELOAD_MAX_MS = 10_000;
/** #0177: a call made ready that nobody takes (the caller hung up while it rang, the stream never came) is let go this long after the wait for it ended */
export const PRELOAD_KEEP_MS = 20_000;
/** #0177: ... for a call to be dialled, it is the number ringing as well (RING_S 18 s) */
export const PRELOAD_KEEP_OUT_MS = 45_000;

/** hhd 开机后这么久（机器不紧、没有电话），把还没配过声音的招呼配好存下（#0137）；一通电话来了就停 */
export const PREFILL_DELAY_MS = 45_000;

/** 工作进程第一帧的配置：电话上（Twilio）多开回声那一格（#0135），网页电话照旧 */
export function workerConfigFor(vc: VoiceCfg, stateDir: string, phone: boolean, keyterms: readonly string[] = vc.asrKeyterms): Record<string, unknown> {
  return { ...workerConfig(vc), asrKeyterms: [...keyterms], diagDir: voiceDiagDir(stateDir), ...(phone ? { echoGuard: true } : {}) };
}

/** #0165: what hhd knows of people for the voice: who a number is, and the names the speech-to-text is to listen for (the config's words added) */
export interface VoicePeople { whoIs: (number: string) => Who; keyterms: (base: readonly string[]) => string[] }

export async function startVoiceFor(cfg: Pick<Config, "speech" | "stateDir" | "id">, line: () => SpeechLine | null, loadTight: () => boolean, log: Logger, makeRoom?: () => Promise<boolean>, runner?: () => SpeechLine | null, people?: VoicePeople): Promise<VoiceServer | null> {
  const sc = speechCfg(cfg), vc = sc.voice;
  if (!sc.enabled || !vc.enabled) return null;
  if (!vc.python || !vc.fishKeyFile || !vc.fishVoice) { log.warn("voice: speech.voice needs python, fishKeyFile and fishVoice; not started"); return null; }
  sweepTunnel(cfg.stateDir, log);   // 上一回崩了留下的隧道（#0103）
  const phone = vc.phone?.envFile ? phoneFrom(vc.phone, log) : null;   // #0133；没有兜底地址就不起，记一笔
  try {
    const srv = await startVoiceServer({
      port: vc.port, line, loadTight, now: Date.now, pollMs: vc.pollMs, log, greet: true, tunnel: { stateDir: cfg.stateDir },   // 接通、都准备好了她先开口（第 11 步）
      ...(phone ? { phone, alwaysOn: vc.phone?.alwaysOn !== false } : {}),
      role: cfg.id, origins: () => publicOrigins(cfg.stateDir), silenceMs: SILENCE_MS, ...(makeRoom ? { makeRoom } : {}), ...(runner ? { runner } : {}), ...(people ? { whoIs: people.whoIs } : {}),
      greetCache: new GreetCache(join(cfg.stateDir, "voice-greet"), `${vc.fishVoice}|${vc.fishModel}`, B.speech.greetLines, log, B.speech.greetLinesOut),
      makeWorker: (o) => spawnWorker({ python: vc.python, ...(vc.worker ? { script: vc.worker } : {}), config: workerConfigFor(vc, cfg.stateDir, o?.phone === true, people ? people.keyterms(vc.asrKeyterms) : vc.asrKeyterms), log, logWords: sc.logWords }),
    });
    log.info("voice: listening", { host: srv.host, port: srv.port });
    return srv;
  } catch (e) {
    log.warn("voice: could not start", { error: String(e).slice(0, 200) });
    return null;
  }
}

/** hhd 里起的那一个（hh speech link 要用它生成码） */
let current: VoiceServer | null = null;
export const voiceServer = (): VoiceServer | null => current;

export async function startVoiceServer(d: VoiceServerDeps): Promise<VoiceServer> {
  const codes = new Map<string, Entry>();      // 码 → 作废的时刻、是不是测试电话的码
  const sessions = new Map<string, Entry>();   // cookie → 同上
  let call: VoiceSession | null = null;
  /** 在腾地方等着接（#0118）：这时再来的电话算在通话中 */
  let waiting = false;
  const later = d.later ?? ((fn: () => void, ms: number) => { setTimeout(fn, ms).unref(); });
  const name = d.role ? `${COOKIE}_${d.role.replace(/[^\w-]/g, "_")}` : COOKIE;
  /** 浏览器来的只认本页的源和登记过的公网源；没有 Origin 的不是网页，照旧往下（还要码或 cookie） */
  const fromHere = (req: IncomingMessage): boolean => {
    const o = req.headers.origin;
    if (o === undefined) return true;
    const ok = o === `http://${HOST}:${port}` || o === `http://localhost:${port}` || (d.origins?.() ?? []).includes(o.toLowerCase())
      || (tunnel?.url != null && o.toLowerCase() === tunnel.url);   // hhd 自己开的隧道（#0103）：开着就认，关了就不认
    if (!ok) d.log.warn("voice: refused a browser from another origin (a tunnel's address goes into voice-origins)", { origin: o.slice(0, 100) });
    return ok;
  };

  const cookieOf = (req: IncomingMessage): string | null => {
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const [k, v] = part.trim().split("=");
      if (k === name && v) return v;
    }
    return null;
  };
  const sessionOf = (req: IncomingMessage): Entry | null => {
    const c = cookieOf(req);
    const e = c ? sessions.get(c) : undefined;
    return e && e.until > d.now() ? e : null;
  };

  const http = createServer((req, res) => { void route(req, res); });
  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "").split("?")[0];
    if (req.method === "GET" && path === "/call") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(readFileSync(PAGE));
      return;
    }
    if (req.method === "POST" && path === "/auth") {
      // 别的源来的：码不动（还能从对的地方再用），页面说这个地址没登记
      if (!fromHere(req)) { req.resume(); res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ why: "origin" })); return; }
      let body = "";
      for await (const c of req) { body += String(c); if (body.length > 1_000) break; }
      let code = "";
      try { code = String((JSON.parse(body) as { code?: unknown }).code ?? ""); } catch { /* 不是 JSON：当没给码 */ }
      const got = codes.get(code);
      codes.delete(code);   // 对不对都作废：一个码只能试一次
      if (got === undefined || got.until <= d.now()) { res.writeHead(403).end(); return; }
      const token = randomBytes(24).toString("hex");
      sessions.set(token, { until: d.now() + SESSION_MS, test: got.test });
      res.writeHead(200, { "content-type": "application/json", "set-cookie": `${name}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/call; Max-Age=${SESSION_MS / 1000}` });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && path === "/twilio/voice" && d.phone) {
      // 字节拼起来再按 UTF-8 解（一个中文字被切在两块之间也不乱码，不然签名对不上，review0133 ⑫）
      const parts: Buffer[] = [];
      let size = 0;
      for await (const c of req) { parts.push(c as Buffer); size += (c as Buffer).length; if (size > 8_000) { res.writeHead(413).end(); return; } }
      const body = Buffer.concat(parts).toString("utf8");
      const sig = req.headers["x-twilio-signature"];
      const params = new URLSearchParams(body);
      const r = d.phone.voice({
        base: tunnel?.url ?? null, path: req.url ?? "", params, signature: typeof sig === "string" ? sig : undefined,
        // a call made ready (#0177) is no one else's to ring in on, but its own dialled call comes back through here
        inCall: call !== null || waiting || (preloaded !== null && !(preloaded.outbound && (params.get("Direction") ?? "").startsWith("outbound"))), lineOn: d.line() !== null, tight: d.loadTight(),
      });
      // #0177: the number rings (the caller hears it ring) until the call is ready, at most PRELOAD_MAX_MS: then the answer goes back
      if (r.accepted && !preloaded && !r.accepted.out) { const b = preload(false, r.accepted.peer); if (b) await b.ready; }
      res.writeHead(r.status, r.xml ? { "content-type": "text/xml; charset=utf-8" } : {}).end(r.xml);
      return;
    }
    res.writeHead(404).end();
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  http.on("upgrade", (req, socket, head) => {
    const upPath = (req.url ?? "").split("?")[0]!;
    const phone = d.phone;
    if (phone && upPath.startsWith("/twilio/ws/")) {
      // 先验签再用令牌：签名不对的不会把真连接的令牌用掉（review0133 ⑦；没带签名的照旧只靠令牌，等第一通看 Twilio 带不带）
      const sig = req.headers["x-twilio-signature"];
      if (typeof sig === "string" && !phone.wsSignatureOk(tunnel?.url ?? null, req.url ?? "", sig)) {
        d.log.warn("voice twilio: refused a stream with a bad signature");
        socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const got = phone.takeToken(upPath.slice("/twilio/ws/".length));
      if (!got) { socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n"); return; }
      wss.handleUpgrade(req, socket, head, (ws) => {
        new TwilioStream(ws, got.callSid, { api: phone.api, log: d.log, now: d.now, later, started: (port) => { phone.streamStarted(got.callSid); void answer(port, false, true, got.outbound === true, got.peer); } });
      });
      return;
    }
    if (upPath !== "/call/ws") { socket.end("HTTP/1.1 404 Not Found\r\n\r\n"); return; }
    if (!fromHere(req)) { socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
    const who = sessionOf(req);
    if (!who) { socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n"); return; }
    wss.handleUpgrade(req, socket, head, (ws) => { void answer(webPort(ws), who.test); });
  });

  /** 网页电话那一头 */
  const webPort = (ws: WebSocket): CallPort => ({
    busy: (why) => { ws.send(JSON.stringify({ type: "busy", why })); ws.close(4409); },
    wait: () => { ws.send(JSON.stringify({ type: "wait" })); },
    open: () => ws.readyState === ws.OPEN,
    client: {
      sendJson: (o) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(o)); },
      sendAudio: (b) => { if (ws.readyState === ws.OPEN) ws.send(b, { binary: true }); },
      close: (code) => { if (ws.readyState === ws.OPEN) ws.close(code); },
    },
    attach: (session, ended) => {
      ws.on("message", (m, binary) => session.fromClient(binary ? (m as Buffer) : String(m)));
      ws.on("close", ended);
      ws.on("error", () => {});
    },
  });

  /** 开机预配招呼（#0137）：有的话，来电先停它 */
  let prefill: Prefill | null = null;
  let closed = false;
  const startPrefill = (): void => {
    const g = d.greetCache;
    if (closed || !d.greet || !g?.missing || prefill || call || waiting || d.loadTight()) return;
    const p = prefillGreetings({ cache: { missing: () => g.missing!(), save: (t, pcm) => g.save(t, pcm), ...(g.failedToday ? { failedToday: (t: string) => g.failedToday!(t) } : {}), ...(g.markFailed ? { markFailed: (t: string) => g.markFailed!(t) } : {}) }, makeWorker: () => d.makeWorker(), log: d.log });
    if (!p) return;
    prefill = p;
    void p.done.finally(() => { if (prefill === p) prefill = null; });
  };

  /** #0177: the one call made ready and waiting to be answered (one call at a time) */
  interface Preloaded { worker: VoiceWorker; line: SpeechLine; runner: SpeechLine | null; outbound: boolean; peer: string | undefined; prepared: Promise<void>; ready: Promise<void>; drop: (why: string) => Promise<void> }
  let preloaded: Preloaded | null = null;

  /**
   * #0177: make a phone call ready before it is answered (it rings, or is about to be dialled): the worker (model loaded, speech-to-text
   * connected) and the line (opened, cache warmed) start together; `ready` is done when both are, or after PRELOAD_MAX_MS. Null = not made
   * ready (line off, a call already up, the machine tight: answer() goes the way it did before)
   */
  function preload(outbound: boolean, peer?: string): Preloaded | null {
    const line = d.line();
    if (!line || call || waiting || preloaded || prefill || d.loadTight()) return null;
    const t0 = d.now();
    const worker = d.makeWorker({ phone: true });
    const runner = outbound ? d.runner?.() ?? null : null;   // #0136
    if (!runner) line.expect(peer && d.whoIs ? d.whoIs(peer) : null);
    const prepared = (runner ?? line).prepare({ phone: true }).catch((e: unknown) => { d.log.warn("voice: prepare failed", { error: String(e).slice(0, 200) }); });
    let workerMs: number | null = null, lineMs: number | null = null;
    const both = Promise.all([
      worker.ready.then((r) => { workerMs = d.now() - t0; return r.load_ms; }, () => null),
      prepared.then(() => { lineMs = d.now() - t0; }),
    ]);
    const timedOut = new Promise<true>((res) => { later(() => res(true), PRELOAD_MAX_MS); });
    const ready = Promise.race([both.then(() => false as const), timedOut]).then((late) => {
      d.log.info("voice preload", { outbound, ms: d.now() - t0, workerMs, lineMs, late });
    });
    let gone = false;
    const b: Preloaded = {
      worker, line, runner, outbound, peer, prepared, ready,
      drop: async (why) => {
        if (gone) return;
        gone = true;
        if (preloaded === b) preloaded = null;
        d.log.info("voice preload: let go", { why, outbound });
        await Promise.all([worker.close().catch(() => {}), (runner ?? line).hangup(why).catch(() => {})]);
      },
    };
    preloaded = b;
    later(() => { if (preloaded === b) void b.drop("unclaimed"); }, (outbound ? PRELOAD_KEEP_OUT_MS : PRELOAD_KEEP_MS) + PRELOAD_MAX_MS);
    return b;
  }

  /** outbound：她打出去的电话（#0134），会话等他先开口 */
  async function answer(port: CallPort, test: boolean, phone = false, outbound = false, peer?: string): Promise<void> {
    const busy = (why: string) => port.busy(why);
    // #0177: the call was made ready when it rang or before it was dialled: take that one (the same kind of call), else it is let go and this one goes the old way
    if (preloaded && !phone) return busy("in-call");   // a phone call is made ready and waiting: the page is the second one
    const pre = preloaded;
    preloaded = null;
    const mine = pre && pre.outbound === outbound ? pre : null;
    if (pre && !mine) void pre.drop("other-call");
    if (mine) await mine.ready;   // normally done long ago: the answer went back only after it
    const line = mine?.line ?? d.line();
    if (!line) return busy("off");
    if (call || waiting) { void mine?.drop("in-call"); return busy("in-call"); }
    // 开机预配招呼的工作进程还在：先让它退，再判负载闸（它自己占着内存，不能让它把来电挡成「机器紧」；一通电话一个工作进程）。退的这一下别的来电算在通话中（review0137 A）
    if (!mine && prefill) { const p = prefill; prefill = null; waiting = true; try { await p.stop(); } finally { waiting = false; } if (!port.open()) return; }
    if (!mine && d.loadTight()) {
      if (!d.makeRoom) { d.log.warn("voice: call refused, the machine is tight"); return busy("load"); }
      // 先腾（停自己的重活）再接，不直接拒；他在页面上看到「等一下」。腾期间他挂了就不起工作进程
      port.wait();
      d.log.info("voice: the machine is tight, making room for the call");
      waiting = true;
      let room = false;
      try { room = await d.makeRoom(); } catch (e) { d.log.warn("voice: making room failed", { error: String(e).slice(0, 200) }); } finally { waiting = false; }
      if (!port.open()) return;
      if (!room) { d.log.warn("voice: call refused, the machine is tight"); return busy("load"); }
    }
    const worker = mine?.worker ?? d.makeWorker(phone ? { phone: true } : undefined);
    const runner = mine ? mine.runner : outbound ? d.runner?.() ?? null : null;   // #0136
    // #0165 (12-02 00:17: a call to someone on her list went as if to the owner, her line marked his): the number tells who it is
    if (!mine && !runner) line.expect(peer && d.whoIs ? d.whoIs(peer) : null);
    const session = new VoiceSession({
      line: runner ?? line, worker, now: d.now, later, pollMs: d.pollMs, log: d.log, test, ...(d.greet ? { greet: true } : {}), ...(phone ? { phone: true } : {}),
      ...(outbound ? { waitFirstMs: OUTBOUND_WAIT_FIRST_MS } : {}),
      ...(d.greetCache && !runner ? { greetCache: d.greetCache } : {}), ...(d.silenceMs && !runner ? { silenceMs: d.silenceMs } : {}),   // a runner says nothing of hers: no "喂 是我", no carrying on by itself
      client: port.client,
      ...(mine ? { prepared: mine.prepared } : {}),
    });
    if (runner) runner.onForce = (why) => { void session.hangup(why); };
    call = session;
    tunnel?.answered(session);
    port.attach(session, () => { void session.hangup("far-end").finally(() => { if (call === session) call = null; tunnel?.ended(session); }); });
    d.log.info("voice call answered", phone ? { via: "phone" } : {});
    await session.start();
  }

  await new Promise<void>((res) => http.listen(d.port, HOST, res));
  later(startPrefill, d.prefillMs ?? PREFILL_DELAY_MS);
  const port = (http.address() as AddressInfo).port;
  d.log.info("voice server listening", { host: HOST, port });
  const ph = d.phone;
  // 开机：上一回可能崩在隧道开着的时候，号码还指着死地址——不管有没有，先改回兜底（review0133 ①）
  if (ph) void ph.unpoint();
  // #0103b: the door is open only where hhd can tell who rings (whoIs): without it every stranger would be taken as the owner, so it stays shut
  if (ph && d.alwaysOn && !d.whoIs) d.log.warn("voice: alwaysOn is set but nothing tells who a number is (no whoIs); the door stays shut, only phone.allow rings in");
  const kept = !!(d.tunnel && ph && d.alwaysOn && d.whoIs);
  if (ph && !kept) ph.restrict();
  const tunnel = d.tunnel ? makeTunnel(port, !ph ? d.tunnel : kept
    ? { ...d.tunnel, keep: true, verify: (u) => ph.reachable(u), probe: (u) => ph.probe(u), busy: () => call !== null || waiting, onUp: (u) => { void ph.publish(u, () => tunnel?.url === u); }, onClose: () => { void ph.unpoint(); } }
    : { ...d.tunnel, onUp: (u) => { void ph.point(u).catch(() => {}); }, onClose: () => { void ph.unpoint(); } }, d.log) : null;
  tunnel?.run();
  const srv: VoiceServer & { codes: Map<string, Entry> } = {
    host: HOST, port, codes,
    get active() { return call !== null || preloaded !== null || tunnel?.waiting === true; },
    kept,
    newCode: (o = {}) => {
      const code = randomBytes(12).toString("hex");
      codes.set(code, { until: d.now() + CODE_MS, test: o.test === true });
      return code;
    },
    openPublic: () => (tunnel ? tunnel.open() : Promise.reject(new Error("no tunnel here"))),
    hangup: async (why) => { await call?.hangup(why); },
    call: async (to) => {
      if (!ph || !tunnel) return null;
      let r: DialResult | null = null;
      try {
        r = await ph.dial(tunnel, {
          ...(to ? { to } : {}), busy: call !== null || waiting || preloaded !== null, lineOn: d.line() !== null,
          // #0177: ready first (worker, speech-to-text, line), made while the tunnel comes up; the number is dialled after
          preload: async (num) => { const b = preload(true, num); if (b) await b.ready; },
        });
        return r;
      } finally {
        // not dialled, or dialled and not picked up: what was made ready goes (a call that came through took it already)
        if (preloaded?.outbound && (!r || !r.ok || r.closed || NO_CALL.has(r.status))) void preloaded.drop("not-dialled");
      }
    },
    close: async () => {
      closed = true;   // 关了以后预配的定时不再起工作进程（review0137 B）
      if (preloaded) await preloaded.drop("shutdown");
      if (prefill) { const p = prefill; prefill = null; await p.stop(); }
      await tunnel?.close("shutdown");
      await ph?.settle();
      if (call) await call.hangup("shutdown");
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((res) => http.close(() => res()));
      if (current === srv) current = null;
    },
  };
  current = srv;
  return srv;
}
