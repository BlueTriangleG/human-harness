// 普通电话（#0133）：Twilio 号码打进来、或者她打出去，走跟网页电话同一个 VoiceSession（同一个快脑、记忆、插嘴、先开口、腾内存）。
// - POST /twilio/voice：Twilio 来要 TwiML。验 X-Twilio-Signature（签的网址用 hhd 自己知道的隧道地址拼，不信请求头）；
//   打进来的只接 allow 里的号，打出去的只接自己刚拨出去的那通；别的 <Reject/>（打出去的 <Hangup/>）。
//   接：发一个一次性令牌（60 秒，绑这通的 CallSid），回 <Connect><Stream url="wss://<隧道>/twilio/ws/<令牌>"/></Connect>，
//   后面不放别的动词：WS 一关电话就挂
// - WS /twilio/ws/<令牌>：Media Streams（8 kHz μ-law base64 的 JSON）⇄ 会话的前端合约（16k 进、24k 出的 PCM、ping、played、clear）。
//   每一段音频前面发一个 mark，Twilio 播到那里回过来 = 那一段开始播（插嘴截电话线靠它）；clear 时 Twilio 会把没播的 mark
//   全回过来，只认「发了还没回」的那些
// - 隧道（#0103）开着时号码的 VoiceUrl 指它；#0103b 起默认常开（alwaysOn），谁打进来都接，按名单认人（#0165），关掉就只接 allow、隧道按需开，关了改回兜底（fallbackUrl：Twilio 那边托管的一段 TwiML）
// - 打出去（hh speech call）：开隧道、改 VoiceUrl、拨、每 2 秒查一次状态；没接（no-answer、busy、failed、canceled，或者
//   completed 了却一通都没接起来）当场关这通自己开的隧道，不等 10 分钟；接起来 10 秒流还没连上，挂掉这通、关隧道。
//   一次只拨一通；线没开不拨；Twilio 的每个调用最多等 8 秒（twilio_rest.ts）
// - hhd 开机先把号码改回兜底（上回可能崩在隧道开着时）；没有兜底地址就不起电话
// - 接通以后 20 秒一直没听到他出声就挂（没人接起来、语音信箱），一通最长一小时
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import type { WebSocket } from "ws";
import type { Logger } from "../log.ts";
import { B } from "../lang/index.ts";
import { MULAW_SILENCE, MulawDown, MulawUp } from "./mulaw.ts";
import type { VoiceClient, VoiceSession } from "./session.ts";
import { twilioApi } from "./twilio_rest.ts";
import type { CallStatus, TwilioApi } from "./twilio_rest.ts";

/** 角色配置里 speech.voice.phone */
export interface PhoneCfg {
  /** account_sid、auth_token、picked_number（可选 fallback_url）的 env 文件 */
  envFile: string;
  /** 能打进来、能打给的号：写 E.164，带 +（#0103b：认主人按整号相等，不写 + 的本地写法只靠规范化碰运气）。hh speech call 不给号就打第一个。现在这些号都当主人（第二步再分人） */
  allow: string[];
  /** 隧道关着时号码的 VoiceUrl 和 VoiceFallbackUrl：Twilio 那边托管的 TwiML（说一句再挂）。不给 = env 文件里的 fallback_url */
  fallbackUrl?: string;
  /** 一小时最多拨几次（防循环拨号）；不给 = 3 */
  callsPerHour?: number;
  /** #0103b: the door stays open: hhd keeps the tunnel up from start and anyone may ring in (known numbers as who they are, the rest as strangers). Default on; false = the tunnel opens when a call needs it and only allow rings in */
  alwaysOn?: boolean;
}

/** 网页、电话各一种：会话的前端那一头 */
export interface CallPort {
  /** 接不了：告诉对面，挂掉 */
  busy(why: string): void;
  /** 在腾内存（#0118），等一下 */
  wait(): void;
  open(): boolean;
  client: VoiceClient;
  /** 会话起了：前端来的交给它；前端没了叫 ended */
  attach(session: VoiceSession, ended: () => void): void;
}

const TOKEN_MS = 60_000;
const OUTBOUND_MS = 2 * 60_000;
const START_MS = 5_000;
const PACKET = 160;   // 20 ms 的 μ-law
const PING_MS = 1_000;
const END_WAIT_MS = 2_000;
const POLL_MS = 2_000;
/** 命令等多久（次数 × 2 秒）；hhd 里接着盯到多久 */
const REPLY_POLLS = 20;
const WATCH_POLLS = 45;
const RING_S = 18;
const TIME_LIMIT_S = 3_600;
const NOT_ANSWERED = new Set<string>(["no-answer", "busy", "failed", "canceled"]);
/** 接起来以后流最多等几次（× 2 秒）还没连上就挂 */
const START_POLLS = 5;
/** hhd 停的时候等改 VoiceUrl 最多多久 */
const SETTLE_MS = 15_000;
/** 一通电话最长多久（来电、外拨都算），和接通以后多久一直没听到他出声就挂（review0133 ⑬） */
const CALL_LIMIT_MS = 60 * 60_000;
const QUIET_MS = 20_000;
/**
 * 自己新开的隧道：从外面真连得通（GET /call 连着两次回 200）才改 VoiceUrl、拨号。大约 1 秒一次、最多 20 次（约 20 秒）
 * （#0134：11-28 07:52 cloudflared 报了地址 0.4 秒就拨，Twilio 来要 TwiML 得了 502，转了兜底，他听到一串乱码）
 */
/** #0103b: the waits before pointing the number again after Twilio refused or did not answer (the last one stays) */
const POINT_RETRY_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000];
const REACH_EVERY_MS = 1_000;
const REACH_TRIES = 20;
const REACH_WAIT_MS = 5_000;
/** 原来的探测（#0134）：真去 fetch 一次（本机解析器），200 才算。权威那条路出错时退回这个（review0135 ①） */
export async function reachByFetch(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(REACH_WAIT_MS), redirect: "manual" });
    await r.body?.cancel().catch(() => {});
    return r.status === 200;
  } catch { return false; }
}

/** 连着这么多次 200 才拨（#0135：权威那几台刚有记录时各台未必一样，一次 200 后下一次可能还没有） */
const REACH_IN_ROW = 2;

/** 探测怎么问地址、怎么连（测试换假的） */
export interface ReachIo {
  /** 这个名字的地址，问它所在域自己的权威服务器（不问本机的解析器）；还没有记录是 [] */
  authority(host: string): Promise<string[]>;
  /** 到 ip 上 GET path，SNI 和 Host 是 host：回状态码 */
  get(ip: string, host: string, path: string): Promise<number>;
}

/** 域的权威服务器的地址（按域记住）：问本机解析器的只有 trycloudflare.com 的 NS 这种早就有的名字，新隧道的名字一次也不问 */
const zoneServers = new Map<string, Promise<string[]>>();
function serversOf(zone: string): Promise<string[]> {
  let p = zoneServers.get(zone);
  if (!p) {
    p = (async () => {
      const r = new Resolver({ timeout: 3_000, tries: 1 });
      const names = await r.resolveNs(zone);
      return (await Promise.all(names.map((n) => r.resolve4(n).catch(() => [] as string[])))).flat();
    })();
    zoneServers.set(zone, p);
    p.then((ips) => { if (!ips.length) zoneServers.delete(zone); }, () => { zoneServers.delete(zone); });
  }
  return p;
}

const authorityIo: ReachIo = {
  authority: async (host) => {
    const servers = await serversOf(host.split(".").slice(-2).join("."));
    if (!servers.length) return [];
    const r = new Resolver({ timeout: 2_000, tries: 1 });
    r.setServers(servers);
    try { return await r.resolve4(host); } catch (e) {
      if ((e as { code?: string }).code === "ENOTFOUND" || (e as { code?: string }).code === "ENODATA") return [];
      throw e;
    }
  },
  get: (ip, host, path) => new Promise<number>((res, rej) => {
    const q = httpsRequest({ host: ip, servername: host, headers: { host }, path, method: "GET", timeout: REACH_WAIT_MS }, (r) => { r.resume(); res(r.statusCode ?? 0); });
    q.on("timeout", () => q.destroy(new Error("timeout")));
    q.on("error", rej);
    q.end();
  }),
};

/**
 * 默认的探测（#0135）：问隧道所在域自己的权威服务器要地址，到那个地址上（SNI、Host 是隧道的名字）GET 一次，200 才算。
 * 11-28 19:38 用本机解析器探：cloudflared 报了地址约 1 秒就问，记录还没有，本机的解析器（223.6.6.6）把「没有这个名字」
 * 记了 60 秒，后面 20 秒的探测全打在这份记着的「没有」上（同一个地址 curl 也是 000）。实测（19:46–19:52）：本机解析器
 * 到 +78 s 才有，权威服务器 +2 s 就有，按它给的地址连当场到了 Cloudflare。新名字一次也不问本机解析器，就记不下「没有」，
 * Twilio 那边的解析器头一回问时记录也已经有了
 */
export async function reachByAuthority(url: string, io: ReachIo = authorityIo, fallback: (url: string) => Promise<boolean> = reachByFetch): Promise<boolean> {
  let ips: string[], status: number;
  try {
    const u = new URL(url);
    ips = await io.authority(u.hostname);
    if (!ips.length) return false;   // 还没有记录：不退回（这时用本机解析器问，正是把「没有」记下来的那一下）
    status = await io.get(ips[0]!, u.hostname, u.pathname + u.search);
  } catch {
    // 这条路本身走不通（UDP 53 不通、问 NS 出错、按地址连出错）：退回原来的 fetch，外拨不比以前差（review0135 ①）
    return fallback(url);
  }
  return status === 200;
}

/** 电话上她的声音乘这么多：-6 dB（#0135） */
const PHONE_GAIN = 10 ** (-6 / 20);

/** 日志里号码只留后三位 */
export const maskNumber = (n: string): string => (n.length > 3 ? `…${n.slice(-3)}` : "…");
const normNumber = (n: string): string => n.replace(/[\s()-]/g, "");

/** X-Twilio-Signature：base64(HMAC-SHA1(auth token, 网址 + 按键名排好的 键值 串)) */
export function twilioSignature(token: string, url: string, params: URLSearchParams): string {
  const pairs = [...params.entries()].sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0));
  return createHmac("sha1", token).update(url + pairs.map(([k, v]) => k + v).join("")).digest("base64");
}

/** 同一个网址带 :443 和不带的两种写法（Twilio 自己的库两种都试，review0133 ⑭） */
function urlForms(url: string): string[] {
  const m = /^((?:https|wss):\/\/[^/:?#]+)(:443)?(.*)$/.exec(url);
  return m ? [url, m[2] ? m[1]! + m[3]! : `${m[1]!}:443${m[3]!}`] : [url];
}

export function signatureOk(token: string, url: string, params: URLSearchParams, given: string | undefined): boolean {
  if (!given) return false;
  const got = Buffer.from(given);
  return urlForms(url).some((u) => { const want = Buffer.from(twilioSignature(token, u, params)); return want.length === got.length && timingSafeEqual(want, got); });
}

const xmlAttr = (s: string): string => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const xmlText = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const twiml = (inner: string): string => `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`;
const say = (text: string): string => `<Say voice="${xmlAttr(B.speech.phone.sayVoice)}" language="${xmlAttr(B.speech.phone.sayLanguage)}">${xmlText(text)}</Say>`;
export const busyTwiml = (): string => twiml(`${say(B.speech.phone.sayBusy)}<Hangup/>`);

/** 一条隧道（#0103 的）在拨号时要用的几样 */
export interface TunnelCtl {
  readonly url: string | null;
  /** 上面还没接起来过电话 */
  readonly waiting: boolean;
  open(): Promise<string>;
  close(why: string): Promise<void>;
}

export type DialResult =
  /** closed：这通没接，它自己开的隧道当场关了（复用的隧道不关） */
  | { ok: true; sid: string; status: CallStatus | "ringing"; closed: boolean }
  | { ok: false; why: "not-allowed" | "off" | "in-call" | "too-many" | "not-bought" | "tunnel" | "url" | "dial"; detail?: string };

export interface VoiceAsk {
  /** 隧道现在的地址；没开是 null */
  base: string | null;
  /** 请求的路径和查询串，原样 */
  path: string;
  params: URLSearchParams;
  signature: string | undefined;
  inCall: boolean;
  lineOn: boolean;
  tight: boolean;
}

export interface PhoneDeps {
  api: TwilioApi;
  allow: string[];
  /** 隧道关着时号码的 VoiceUrl / VoiceFallbackUrl，外拨的 FallbackUrl（必须有，phoneFrom 核过） */
  fallbackUrl: string;
  callsPerHour?: number;
  /** #0103b: any number may ring in (who it is is told afterwards, #0165); false = only allow */
  anyone?: boolean;
  now: () => number;
  log: Pick<Logger, "info" | "warn">;
  sleep?: (ms: number) => Promise<void>;
  /** 从外面 GET 这个网址，回 200 是 true（#0134：新开的隧道拨号前先探）。不给 = reachByAuthority（#0135）；测试换假的 */
  reach?: (url: string) => Promise<boolean>;
}

/**
 * 按角色配置起电话；没有兜底地址（config 的 fallbackUrl、env 的 fallback_url 都没有）或 env 读不了就不起，记一笔
 * （review0133 ②：没有兜底，隧道一关号码就一直指着死地址）
 */
export function phoneFrom(cfg: PhoneCfg, log: Pick<Logger, "info" | "warn">, o: { api?: TwilioApi; sleep?: (ms: number) => Promise<void> } = {}): Phone | null {
  const api = o.api ?? twilioApi(cfg.envFile);
  let fallback = cfg.fallbackUrl ?? "";
  try { const c = api.creds(); fallback ||= c.fallbackUrl; } catch (e) { log.warn("voice twilio: phone off, the env file is unreadable", { error: String(e).slice(0, 200) }); return null; }
  if (!/^https:\/\//.test(fallback)) { log.warn("voice twilio: phone off, no https fallback url (speech.voice.phone.fallbackUrl or fallback_url in the env file)"); return null; }
  return new Phone({ api, allow: cfg.allow ?? [], fallbackUrl: fallback, ...(cfg.callsPerHour ? { callsPerHour: cfg.callsPerHour } : {}), anyone: cfg.alwaysOn !== false, now: Date.now, log, ...(o.sleep ? { sleep: o.sleep } : {}) });
}

export class Phone {
  private readonly d: PhoneDeps;
  private readonly allow: string[];
  private readonly tokens = new Map<string, { callSid: string; until: number; out: boolean; peer?: string }>();
  private readonly outbound = new Map<string, { to: string; until: number }>();
  /** 流真的连上来了（start 到了）的那些通 */
  private readonly live = new Set<string>();
  private dials: number[] = [];
  /** 有一通外拨在进行（拨号到盯完）：再拨算在通话中（review0133 ⑤） */
  private dialing = false;
  /** 改 VoiceUrl 一次一个、按先后 */
  private chain: Promise<void> = Promise.resolve();
  private pointed: { base: string; done: Promise<void> } | null = null;

  get api(): TwilioApi { return this.d.api; }

  /** #0103b: from now on only allow rings in (the door is not open without a way to tell who rings) */
  restrict(): void { this.d.anyone = false; }

  constructor(d: PhoneDeps) {
    this.d = d;
    this.allow = d.allow.map(normNumber).filter(Boolean);
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => {});
    return p;
  }

  /** 隧道起来了：号码的 VoiceUrl 指它（同一个地址只改一次） */
  point(base: string): Promise<void> {
    if (this.pointed?.base === base) return this.pointed.done;
    const done = this.serial(async () => {
      await this.d.api.setVoiceUrl(`${base}/twilio/voice`, this.d.fallbackUrl);
      this.d.log.info("voice twilio: number points at the tunnel", { url: base });
    });
    done.catch((e: unknown) => { this.d.log.warn("voice twilio: could not point the number at the tunnel", { error: String(e).slice(0, 200) }); if (this.pointed?.done === done) this.pointed = null; });
    this.pointed = { base, done };
    return done;
  }

  /**
   * #0103b: a tunnel that is kept up came up on a new address: point the number at it, again after a wait while the Twilio call fails
   * (a number left on the last address is a number nobody can ring); stops when the tunnel is no longer that one
   */
  async publish(base: string, current: () => boolean): Promise<void> {
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms).unref(); }));
    for (let i = 0; current(); i++) {
      try { await this.point(base); return; } catch { /* point() has logged it */ }
      await sleep(POINT_RETRY_MS[Math.min(i, POINT_RETRY_MS.length - 1)]!);
    }
  }

  /** #0103b: a new address answers from outside (two in a row, about 20 s at most) */
  reachable(base: string): Promise<boolean> { return this.reached(base); }

  /** #0103b: one check that the address still answers from outside */
  probe(base: string): Promise<boolean> { return (this.d.reach ?? reachByAuthority)(`${base}/call`); }

  /** 隧道关了（还有 hhd 开机时：上回崩了可能还指着死隧道，review0133 ①）：VoiceUrl 改回兜底 */
  unpoint(): Promise<void> {
    this.pointed = null;
    const fb = this.d.fallbackUrl;
    const done = this.serial(async () => {
      await this.d.api.setVoiceUrl(fb, fb);
      this.d.log.info("voice twilio: number back on the fallback");
    });
    done.catch((e: unknown) => { this.d.log.warn("voice twilio: could not point the number back at the fallback", { error: String(e).slice(0, 200) }); });
    return done.catch(() => {});
  }

  /** 改 VoiceUrl 的都做完了（hhd 停的时候等一下，最多 ms） */
  settle(ms = SETTLE_MS): Promise<void> {
    return Promise.race([this.chain, new Promise<void>((r) => { setTimeout(r, ms).unref(); })]);
  }

  /** 这一通的流连上来了（start 到了、核对过） */
  streamStarted(callSid: string): void { this.live.add(callSid); }

  /** POST /twilio/voice */
  voice(a: VoiceAsk): { status: number; xml: string; accepted?: { out: boolean; peer: string } } {
    if (!a.base) return { status: 503, xml: "" };
    let creds;
    try { creds = this.d.api.creds(); } catch (e) { this.d.log.warn("voice twilio: credentials unreadable", { error: String(e).slice(0, 200) }); return { status: 503, xml: "" }; }
    if (!signatureOk(creds.authToken, a.base + a.path, a.params, a.signature) || a.params.get("AccountSid") !== creds.accountSid) {
      this.d.log.warn("voice twilio: refused a request without a good signature");
      return { status: 403, xml: "" };
    }
    const dir = a.params.get("Direction") ?? "", from = normNumber(a.params.get("From") ?? ""), to = normNumber(a.params.get("To") ?? ""), callSid = a.params.get("CallSid") ?? "";
    const out = dir.startsWith("outbound");
    const mine = out ? this.outbound.get(callSid) : undefined;
    const ok = out ? mine !== undefined && mine.until > this.d.now() && mine.to === to : dir === "inbound" && (this.d.anyone === true || this.allow.includes(from)) && to === normNumber(creds.number);
    if (!ok) {
      this.d.log.warn("voice twilio: call refused", { direction: dir.slice(0, 20), from: maskNumber(from), to: maskNumber(to) });
      return { status: 200, xml: twiml(out ? "<Hangup/>" : "<Reject/>") };
    }
    if (!a.lineOn || a.inCall) {
      this.d.log.info("voice twilio: busy", { why: a.lineOn ? "in-call" : "off" });
      return { status: 200, xml: twiml(out ? `${say(B.speech.phone.sayBusy)}<Hangup/>` : `<Reject reason="busy"/>`) };
    }
    if (out) this.outbound.delete(callSid);
    for (const [k, v] of this.tokens) if (v.until <= this.d.now()) this.tokens.delete(k);
    const token = randomBytes(16).toString("hex");
    this.tokens.set(token, { callSid, until: this.d.now() + TOKEN_MS, out, peer: out ? to : from });   // #0165: the far end's number: who it is
    this.d.log.info("voice twilio: answering", { direction: out ? "outbound" : "inbound", who: maskNumber(out ? to : from) });
    const ws = `${a.base.replace(/^https:/, "wss:")}/twilio/ws/${token}`;
    // accepted (#0177): the voice server gets the call ready (worker, speech-to-text, line) before this answer goes back; Twilio keeps ringing till then
    return { status: 200, xml: twiml(`${a.tight ? say(B.speech.phone.sayWait) : ""}<Connect><Stream url="${xmlAttr(ws)}"/></Connect>`), accepted: { out, peer: out ? to : from } };
  }

  /** WS 握手上的令牌：用一次就作废。outbound = 她打出去的（#0134：会话等他先开口） */
  takeToken(token: string): { callSid: string; outbound?: true; peer?: string } | null {
    const t = this.tokens.get(token);
    this.tokens.delete(token);
    return t && t.until > this.d.now() ? { callSid: t.callSid, ...(t.out ? { outbound: true as const } : {}), ...(t.peer ? { peer: t.peer } : {}) } : null;
  }

  /** 新开的隧道从外面连得通了（约 1 秒探一次 base/call，连着两次 200，最多约 20 秒）；没通是 false */
  private async reached(base: string): Promise<boolean> {
    const reach = this.d.reach ?? reachByAuthority;
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms).unref(); }));
    const from = this.d.now();
    let inRow = 0;
    for (let i = 1; i <= REACH_TRIES; i++) {
      if (!await reach(`${base}/call`)) inRow = 0;
      else if (++inRow >= REACH_IN_ROW) {
        this.d.log.info("voice twilio: the tunnel is reachable", { tries: i, ms: this.d.now() - from });
        return true;
      }
      if (i === REACH_TRIES || this.d.now() - from >= REACH_TRIES * REACH_EVERY_MS) break;
      await sleep(REACH_EVERY_MS);
    }
    return false;
  }

  /** WS 握手带了签名就要对（签的是 wss:// 的网址、没有参数；https:// 的写法也认） */
  wsSignatureOk(base: string | null, path: string, given: string): boolean {
    if (!base) return false;
    let token: string;
    try { token = this.d.api.creds().authToken; } catch { return false; }
    const none = new URLSearchParams();
    return signatureOk(token, base.replace(/^https:/, "wss:") + path, none, given) || signatureOk(token, base + path, none, given);
  }

  /** hh speech call：开隧道、改 VoiceUrl、拨；等到接了、没接或者 40 秒，hhd 里接着盯 */
  async dial(t: TunnelCtl, o: { to?: string; busy: boolean; lineOn: boolean; preload?: (to: string) => Promise<void> }): Promise<DialResult> {
    const to = normNumber(o.to ?? this.allow[0] ?? "");
    if (!to || !this.allow.includes(to)) return { ok: false, why: "not-allowed" };
    if (!o.lineOn) return { ok: false, why: "off" };
    if (o.busy || this.dialing) return { ok: false, why: "in-call" };
    const now = this.d.now();
    this.dials = this.dials.filter((at) => at > now - 3_600_000);
    if (this.dials.length >= (this.d.callsPerHour ?? 3)) return { ok: false, why: "too-many" };
    // 占位：检查过了就算这一次，后面的 await 期间再来的一律 in-call
    this.dialing = true;
    this.dials.push(now);
    const release = (): DialResult | null => { this.dialing = false; this.dials.pop(); return null; };
    let sid: string, base: string;
    // #0177: the call's voice (worker, speech-to-text, line) is made ready while the tunnel comes up; the number is not dialled before it is
    const ready = o.preload ? o.preload(to).catch((e: unknown) => { this.d.log.warn("voice twilio: the call was not made ready before dialling", { error: String(e).slice(0, 200) }); }) : Promise.resolve();
    const reused = t.url !== null;
    const drop = async (why: string): Promise<boolean> => {
      if (reused || !t.waiting || t.url !== base) return false;
      try { await t.close(why); return true; } catch (e) { this.d.log.warn("voice twilio: could not close the tunnel", { error: String(e).slice(0, 200) }); return false; }
    };
    try {
      try { if (!await this.d.api.numberSid()) return release() ?? { ok: false, why: "not-bought" }; } catch (e) { return release() ?? { ok: false, why: "dial", detail: String(e).slice(0, 200) }; }
      try { base = t.url ?? await t.open(); } catch (e) { return release() ?? { ok: false, why: "tunnel", detail: String(e).slice(0, 200) }; }
      // 自己新开的：等它从外面真连得通再改 VoiceUrl、拨（#0134）；复用的（hh speech link --public 开着的）不再探
      if (!reused && !await this.reached(base)) {
        this.d.log.warn("voice twilio: the new tunnel was not reachable from outside, not dialled", { url: base });
        await drop("unreachable");
        return release() ?? { ok: false, why: "tunnel", detail: `${base}/call did not answer 200 twice in a row within ${REACH_TRIES} s` };
      }
      try { await this.point(base); } catch (e) { await drop("no-url"); return release() ?? { ok: false, why: "url", detail: String(e).slice(0, 200) }; }
      await ready;
      try { sid = await this.d.api.dial({ to, url: `${base}/twilio/voice`, fallback: this.d.fallbackUrl, timeout: RING_S, timeLimit: TIME_LIMIT_S }); } catch (e) { await drop("dial-failed"); this.dialing = false; return { ok: false, why: "dial", detail: String(e).slice(0, 200) }; }
    } catch (e) {
      this.dialing = false;
      throw e;
    }
    this.outbound.set(sid, { to, until: now + OUTBOUND_MS });
    this.d.log.info("voice twilio: dialled", { to: maskNumber(to), reused });
    const r = await new Promise<{ status: CallStatus | "ringing"; closed: boolean }>((reply) => { void this.watch(sid, to, now, drop, reply); });
    return { ok: true, sid, ...r };
  }

  /**
   * 每 2 秒查一次状态：接起来、流也连上来了就不再管（隧道照 #0103：挂断就关）；没接（含 completed 而流一直没连上）
   * 当场关这通自己开的隧道；接起来 10 秒流还没连上（签名没过、WS 没连上）就把这通挂了、关隧道（review0133 ④）。
   * 不管怎么结束都回一次（⑥）
   */
  private async watch(sid: string, to: string, at: number, drop: (why: string) => Promise<boolean>, reply: (r: { status: CallStatus | "ringing"; closed: boolean }) => void): Promise<void> {
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms).unref(); }));
    let replied = false;
    const answer = (status: CallStatus | "ringing", closed = false) => { if (!replied) { replied = true; reply({ status, closed }); } };
    const gone = async (status: CallStatus | "ringing", why: string, msg: string) => {
      const closed = await drop(why);
      this.d.log.info(msg, { status, ms: this.d.now() - at, to: maskNumber(to), tunnel: closed ? "closed" : "left" });
      answer(status, closed);
    };
    let failing = false, picked = 0;
    try {
      for (let i = 1; i <= WATCH_POLLS; i++) {
        await sleep(POLL_MS);
        if (this.live.has(sid)) { answer("in-progress"); return; }
        let s: CallStatus;
        try { s = await this.d.api.status(sid); } catch (e) {
          if (!failing) this.d.log.warn("voice twilio: could not read the call's status", { error: String(e).slice(0, 200) });
          failing = true;
          if (i === REPLY_POLLS) answer("ringing");
          continue;
        }
        if (this.live.has(sid)) { answer("in-progress"); return; }
        if (s === "in-progress") {
          answer(s);
          picked ||= i;
          if (i - picked >= START_POLLS) {
            await this.d.api.redirect(sid, twiml("<Hangup/>")).catch((e: unknown) => { this.d.log.warn("voice twilio: could not hang up the call", { error: String(e).slice(0, 200) }); });
            await gone(s, "no-stream", "voice twilio: answered but no stream came, hung up");
            return;
          }
          continue;
        }
        if (NOT_ANSWERED.has(s) || s === "completed") { await gone(s, s, "voice twilio: call not answered"); return; }
        if (i === REPLY_POLLS) answer("ringing");
      }
      this.d.log.warn("voice twilio: stopped watching the call; the tunnel is left to its own timer", { to: maskNumber(to) });
    } finally {
      answer("ringing");
      this.dialing = false;
      this.outbound.delete(sid);
      this.live.delete(sid);
    }
  }
}

export interface StreamDeps {
  api: Pick<TwilioApi, "redirect">;
  log: Pick<Logger, "info" | "warn">;
  now: () => number;
  later: (fn: () => void, ms: number) => void;
  /** start 来了、核对过：可以起会话了 */
  started: (port: TwilioStream) => void;
}

/** 一通电话的 Media Streams 连接：会话的前端那一头 */
export class TwilioStream implements CallPort {
  private streamSid = "";
  private readonly up = new MulawUp();
  private readonly down = new MulawDown();
  private out: Buffer = Buffer.alloc(0);
  /** 发了、Twilio 还没回的 mark，和发的时刻（#0135：回来时算 Twilio 放到它用了多久） */
  private readonly marks = new Map<string, number>();
  /** 降音量时一个采样被分在两包里：前一包剩下的那个字节 */
  private gainCarry: Buffer = Buffer.alloc(0);
  private session: VoiceSession | null = null;
  private lastPing = -Infinity;
  private closing = false;
  private endWait: (() => void) | null = null;
  /** 接通以后听到过他出声（会话报的 user_speaking / user） */
  private heard = false;
  private readonly ws: WebSocket;
  private readonly callSid: string;
  private readonly d: StreamDeps;

  constructor(ws: WebSocket, callSid: string, d: StreamDeps) {
    this.ws = ws; this.callSid = callSid; this.d = d;
    ws.on("message", (m, binary) => { if (!binary) this.fromTwilio(String(m)); });
    ws.on("error", () => {});
    d.later(() => { if (!this.streamSid && this.open()) { d.log.warn("voice twilio: no start on the stream"); ws.close(); } }, START_MS);
  }

  private send(o: Record<string, unknown>): void { if (this.open()) this.ws.send(JSON.stringify(o)); }

  private fromTwilio(text: string): void {
    let m: { event?: string; start?: { streamSid?: string; callSid?: string; mediaFormat?: { encoding?: string; sampleRate?: number } }; media?: { payload?: string }; mark?: { name?: string } };
    try { m = JSON.parse(text) as typeof m; } catch { return; }
    switch (m.event) {
      case "start": {
        if (this.streamSid) return;
        const s = m.start ?? {}, f = s.mediaFormat ?? {};
        if (s.callSid !== this.callSid || !s.streamSid || f.encoding !== "audio/x-mulaw" || f.sampleRate !== 8000) {
          this.d.log.warn("voice twilio: a stream that is not the call answered", { encoding: String(f.encoding ?? "").slice(0, 30) });
          this.ws.close();
          return;
        }
        this.streamSid = s.streamSid;
        this.d.started(this);
        return;
      }
      case "media": {
        const s = this.session;
        if (!s || !m.media?.payload) return;
        s.fromClient(this.up.push(Buffer.from(m.media.payload, "base64")));
        const now = this.d.now();
        if (now - this.lastPing >= PING_MS) { this.lastPing = now; s.fromClient(JSON.stringify({ type: "ping" })); }
        return;
      }
      case "mark": {
        const name = m.mark?.name ?? "";
        const at = this.marks.get(name);
        if (at === undefined) return;   // clear 时回过来的、不是我们发的：不算播到了
        this.marks.delete(name);
        if (name === "end") { this.endWait?.(); return; }
        const n = /^c(\d+)$/.exec(name);
        // waitMs：从这一段开头交给 Twilio 到它放到这儿（#0135：电话上这一段多久到他耳边，进 voice turn 的 earMs）
        if (n) this.session?.fromClient(JSON.stringify({ type: "played", chunk: Number(n[1]), waitMs: this.d.now() - at }));
        return;
      }
      case "stop": this.ws.close(); return;
      default: return;
    }
  }

  /** 她的声音在电话上低 6 dB（#0135：gavin 说声音偏大；外放时漏回他麦克风的也少一些）。网页电话不走这里 */
  private quieter(pcm: Buffer): Buffer {
    const b = this.gainCarry.length ? Buffer.concat([this.gainCarry, pcm]) : pcm;
    const n = b.length - (b.length % 2);
    this.gainCarry = Buffer.from(b.subarray(n));
    const out = Buffer.alloc(n);
    for (let i = 0; i < n; i += 2) out.writeInt16LE(Math.round(b.readInt16LE(i) * PHONE_GAIN), i);
    return out;
  }

  /** 不满一包的补静音发出去 */
  private flush(): void {
    if (!this.out.length) return;
    const pad = Buffer.alloc(PACKET, MULAW_SILENCE);
    this.out.copy(pad);
    this.out = Buffer.alloc(0);
    this.media(pad);
  }

  private media(b: Buffer): void { this.send({ event: "media", streamSid: this.streamSid, media: { payload: b.toString("base64") } }); }

  private mark(name: string): void {
    this.marks.set(name, this.d.now());
    this.send({ event: "mark", streamSid: this.streamSid, mark: { name } });
  }

  busy(why: string): void {
    this.d.log.info("voice twilio: call refused after it connected", { why });
    void this.d.api.redirect(this.callSid, busyTwiml())
      .catch((e: unknown) => { this.d.log.warn("voice twilio: could not say busy", { error: String(e).slice(0, 200) }); })
      .finally(() => { if (this.open()) this.ws.close(); });
  }

  wait(): void {}

  open(): boolean { return this.ws.readyState === this.ws.OPEN; }

  readonly client: VoiceClient = {
    sendJson: (o) => {
      if (o.type === "user_speaking" || o.type === "user") { this.heard = true; return; }
      if (o.type === "bot_chunk") { this.flush(); this.mark(`c${Number(o.chunk)}`); return; }
      if (o.type === "clear") {
        this.out = Buffer.alloc(0);
        this.gainCarry = Buffer.alloc(0);
        this.down.reset();
        this.marks.clear();
        this.send({ event: "clear", streamSid: this.streamSid });
      }
    },
    sendAudio: (pcm) => {
      this.out = Buffer.concat([this.out, this.down.push(this.quieter(pcm))]);
      let at = 0;
      for (; at + PACKET <= this.out.length; at += PACKET) this.media(this.out.subarray(at, at + PACKET));
      this.out = this.out.subarray(at);
    },
    // 挂之前等最后一点音频播完（最后一个 mark 回来，最多 2 秒），不然最后半句被截
    close: () => {
      if (this.closing) return;
      this.closing = true;
      if (!this.open()) return;
      this.flush();
      this.mark("end");
      const shut = () => { this.endWait = null; if (this.open()) this.ws.close(); };
      this.endWait = shut;
      this.d.later(() => { if (this.endWait === shut) shut(); }, END_WAIT_MS);
    },
  };

  attach(session: VoiceSession, ended: () => void): void {
    this.session = session;
    this.ws.on("close", ended);
    if (!this.open()) { ended(); return; }
    // 一直没听到他出声（没人接起来、语音信箱放完在录音）就挂；一通最长一小时
    this.d.later(() => { if (!this.heard && this.open()) { this.d.log.info("voice twilio: nobody spoke after it connected, hanging up"); this.ws.close(); } }, QUIET_MS);
    this.d.later(() => { if (this.open()) { this.d.log.info("voice twilio: the call reached its time limit, hanging up"); this.ws.close(); } }, CALL_LIMIT_MS);
  }
}
