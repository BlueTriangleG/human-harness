// 一通电话（#0099）：speech 区跟主人说话的那条线。
// - 他的每句话记成 input（标「电话里，已经在接」，大家都看得到、知道已经有人在接），再叫醒 speech 区说一轮；一次只跑一轮，后来的排着
// - 它说的话念之前过滤网（filter.ts），central 里只记念出来的；这一轮只递了活没说话，补一句短的；什么都没有，也补一句
// - 它的两个工具：hand_off 交给 Brain 叫醒主线（主线睡着就记成提醒）；end_call 只有他那句明说要走才放行
// - 主线做完发到 voice：电话通着就排着，下一次 poll 让它说；挂了（或挂的时候还有没说的）改发 WhatsApp
// - 每轮一行 speech turn 日志：首字、用量、花费；当天花费到了上限就不再说
import { readFileSync } from "node:fs";
import type { Region } from "../regions/region.ts";
import type { KernelDriver, KernelEvent, ToolDef, TurnTotal } from "../kernel/types.ts";
import { FastDriver } from "../kernel/fast.ts";
import type { FastClient } from "../kernel/fast.ts";
import type { Price, SpeechCfg } from "../config.ts";
import type { Logger } from "../log.ts";
import { B } from "../lang/index.ts";
import { speechTools } from "../tools/speech.ts";
import { speechFilter } from "./filter.ts";
import { ClauseStream } from "./stream.ts";
import { hasLongNumber } from "./phone.ts";
import { timePromises } from "./promise.ts";
import { addCallMinutes, todaysMinutes } from "./ledger.ts";
import type { Ledger } from "./ledger.ts";

export interface SpeechReply {
  /** 念出来的（含补的那句）；没说成时是空的，看 error */
  text: string;
  tools: string[];
  ttftMs?: number;
  usd?: number;
  /** 滤网丢了几段 */
  filtered: number;
  filler?: boolean;
  /** 这一轮以后电话挂了 */
  ended?: boolean;
  /** 流式（给了 onChunk）时交给配音的那几段 */
  chunks?: Chunk[];
  /** 被他插嘴打断了（不算出错） */
  interrupted?: boolean;
  error?: string;
}

/** 交给配音的一段：编号这一条线上从头往后数 */
export interface Chunk { id: number; text: string }

/** onChunk：要边出字边配音（接口那一路）；不给就是整段说完再回（命令行） */
export interface SayOpts {
  onChunk?: (c: Chunk) => void;
  /** 测试电话（发码的人定的，hh speech link --test）：central 里记成测试、不算主人；不递活给主线、不收主线的回报、挂了不叫主线看 */
  test?: boolean;
  /** 普通电话打的（#0133，开这一通时看）：对面只听得到声音 */
  phone?: boolean;
}

/** A runner's call (#0136, src/speech/runner.ts): this line is one sent out to do a thing for the owner, not the owner's own */
export interface RunnerDeps {
  /** Who is on the other end (the card's name): his lines are marked as theirs */
  who: string;
  /** What the call's open note says (the card's goal, no number) */
  startNote: string;
  /** The card's minutes: when they are up the line is asked to close */
  maxMs: number;
  /** A line handed to it that must not go: the reason, or null */
  checkHint: (text: string) => string | null;
  /** The call is over (any way): what was said is put to a receipt there */
  onEnd: (e: { call: number; why: string; minutes: number; lines: number }) => void;
}

/** What a call runs on when it is not on the whole main prefix (#0152, src/speech/phone.ts): its own region, and what the log and the hang-up rule need to know of it */
export interface CallContext {
  region: Region;
  /** The recipe's name, for the log */
  recipe: string;
  prefixTokens: number;
  /** The reasons end_call takes on this call (bye, done; a runner also nuisance) */
  reasons: readonly string[];
}

/** The reasons a runner's end_call takes (#0152) */
export const RUNNER_REASONS = ["bye", "done", "nuisance"] as const;

export interface LineDeps {
  cfg: () => SpeechCfg;
  region: () => Region;
  model: () => string;
  /** 记一条：input 记在「外界」名下，别的记在 speech 名下 */
  record: (kind: "input" | "say" | "note", text: string, meta: Record<string, unknown>) => void;
  owner: () => string;
  /** 递活：叫醒了（或排上了）true；主线这会儿叫不醒、记成了提醒 false */
  handOff: (what: string, why: string, urgent: boolean, meta: Record<string, unknown>) => boolean;
  /** 电话挂了（不管怎么挂的）：叫主线看一遍这通里有没有答应了没递的事（排队，不打断） */
  callEnded: () => void;
  /** 改发 WhatsApp 给主人 */
  whatsapp: (text: string) => Promise<{ ok: boolean; out: string }>;
  /** 每天的账：花了多少美元、打了多少分钟（src/speech/ledger.ts） */
  ledger: Ledger;
  /** 日志用：前缀多少 token、从某条记录起到现在多少 token */
  prefixTokens: () => number;
  tokensFrom: (seq: number) => number;
  now: () => number;
  later: (fn: () => void, ms: number) => void;
  log: Pick<Logger, "info" | "warn">;
  /** Given: this is a runner's line (#0136) */
  runner?: RunnerDeps;
  /** Asked once when a call opens (#0152): what the call runs on if not the whole main prefix; null (or not given) = the line's own region as it has always been */
  callRegion?: (o: { test: boolean; who?: Who }) => CallContext | null;
  /** The reasons end_call takes when the line itself is the fast recipe's (the lab: its own region, no per-call context); a call's own context wins */
  reasons?: readonly string[];
  /**
   * #0165: what main has done since a point of its record (after = null: only where its record is now): the messages it sent, as lines.
   * A fast call's region has no central of main's, so a turn is told of them (a report sent to the call itself comes as a report)
   */
  mainDid?: (after: number | null) => { upTo: number; lines: string[] };
}

/** #0165: who is on the other end of a call, told by the number that was dialled or that rang (owner: the owner's own) */
export interface Who {
  name: string; owner: boolean;
  /** how it was told: the number is on her list, only on phone.allow (taken as the owner's), or neither; and its last four digits (for the log) */
  via?: "list" | "allow" | "unknown"; last4?: string;
}

/** speech.keyFile 里的 key：读不到、空的就是 null。不打印、不进日志 */
export function readKey(file: string): string | null {
  if (!file) return null;
  try { return readFileSync(file, "utf8").trim() || null; } catch { return null; }
}

/**
 * 电话这一路的内核：直连 API，key 每次现取；递活、挂电话跑完这一轮就结束；一轮被退回时，已经递出去的活在下一句前面说一句
 * （免得它再递一次）
 */
export function speechDriver(cfg: () => SpeechCfg, client?: () => FastClient, fast = false): KernelDriver {
  return new FastDriver({
    ...(client ? { client } : {}),
    apiKey: () => readKey(cfg().keyFile), thinking: () => cfg().thinking, ...(fast ? { maxTokens: cfg().fast.maxTokens } : {}), truncatedLine: B.speech.fast.truncatedLine, noFollowUp: ["hand_off", "end_call"],
    rolledBack: rolledBackNote,
  });
}

/** 退回的那一轮里真递出去了的活（handler 跑了、没出错）：在下一句前面说一句，免得它再递一次 */
export function rolledBackNote(done: Array<{ name: string; input: unknown; result: string; isError: boolean }>): string | undefined {
  const handed = done.filter((d) => d.name === "hand_off" && !d.isError).map((d) => String((d.input as { what?: unknown } | null)?.what ?? ""));
  return handed.length ? B.speech.handOffRolledBack(handed) : undefined;
}

/**
 * What a log line keeps of words heard or said on a call: how many characters; the words themselves (the first max
 * characters, the last when max is negative) only with speech.logWords on
 */
export function words(on: boolean, text: string, max: number, key = "said"): Record<string, unknown> {
  return on ? { chars: text.length, [key]: max < 0 ? text.slice(max) : text.slice(0, max) } : { chars: text.length };
}

export const turnCost = (p: Price, t: TurnTotal): number =>
  (t.input * p.input + t.output * p.output + t.cacheRead * (p.cacheRead ?? p.input) + t.cacheWrite * (p.cacheWrite ?? p.input)) / 1e6;

interface Call {
  id: number; startedAt: number; lastAt: number; lines: number; heard: string; tailLogged: boolean; test: boolean;
  /** 上一句花了多少（每日上限按「已花 + 下一句大概」查）、上一次预热的时刻、这通写了几次缓存（#0099 第 3 步） */
  lastUsd: number; warmAt: number; cacheWrites: number;
  /** 来电人说明（第 10 步）这通已经带过了：开场（第 11 步）和他的第一句只带一次 */
  noted?: boolean;
  /** 普通电话（#0133）：来电人说明换成电话的那句 */
  phone?: boolean;
  /** #0165: who answered (by the number); not given = the owner, as before */
  who?: Who;
  /** #0165: main's record seen up to here (the fast recipe's turns are told what main did after it) */
  didSeq?: number;
  /** #0165: his (or her) last few lines: end_call done is not taken while one of them asks to talk on */
  recent: string[];
}
interface Turn {
  /** 最近一段字到的时刻（停住多久才先交半句，#0099 第 9 步） */
  lastPartAt?: number; no: number; narr: { atStart: boolean; dropping: boolean; dropped: string[]; held: string; firstHeld?: string; first?: boolean; self?: boolean; sentence?: boolean; quote?: boolean; keepStart?: boolean }; stream?: ClauseStream; onChunk?: (c: Chunk) => void; chunks: Chunk[]; cutAt?: number; says: string[]; tools: string[]; dropped: string[]; handedOff: boolean; endCall: boolean; endWhy?: string; filler?: boolean; end?: Extract<KernelEvent, { type: "turn-end" }> }

export class SpeechLine {
  private readonly d: LineDeps;
  private call: Call | null = null;
  /** The last call's id: when it opened (ms), so ids stay apart across restarts and the night can put a call's lines together */
  private lastCall = 0;
  private turn: Turn | null = null;
  private turnDone: (() => void) | null = null;
  /** 这一通里叫醒了它几次、它报了几次结束：来的事件属于第 ended + 1 次（内核一句一句按顺序答，每句一个结束） */
  private woke = 0;
  private ended = 0;
  /** 编号是哪个会话的（Region 换了会话，旧会话的事件它自己就丢了：编号从头算） */
  private gen = -1;
  private reports: string[] = [];
  private chain: Promise<unknown> = Promise.resolve();
  private fillerAt = 0;
  private chunkNo = 0;
  /** 接在下一句最前面的话（上一句被打断、或者断了，说到了哪） */
  private notes: string[] = [];
  /** 上一轮流式的那几段：说完以后才被打断时，拿它说清楚真念出来了多少 */
  private last: Turn | null = null;
  /** What this call runs on when it is not the whole main prefix (#0152); null between calls */
  private ctx: CallContext | null = null;
  /** The turn being answered is the second try of one whose words were all taken out (#0152) */
  private retrying = false;
  /** #0165: who the next call to open is with (the voice server, from the number), taken once */
  private nextWho: Who | null = null;
  /**
   * #0165: end_call was let through on a streamed turn: the reason, kept until the voice hangs up after its grace (he speaking again in it
   * takes it back: the call goes on, it is not closed and opened again)
   */
  private ending: string | null = null;

  constructor(d: LineDeps) { this.d = d; }

  /** The region this call talks to */
  private rg(): Region { return this.ctx?.region ?? this.d.region(); }

  /** A runner call that is to close: "owner" (stopped from outside) or "time" (its minutes are up); said on the next poll (#0136) */
  private wrap: "owner" | "time" | null = null;
  /** The runner's line is closing on its own turn: the "I did not catch that" line is not said over it */
  private closing = false;
  /** Set by the voice server for a runner call: the line cut it off (the session did not take the closing), end the call itself */
  onForce?: (why: string) => void;

  /** The lines this line says by itself: the owner's, or (a runner's) the ones that give nothing of the owner away */
  private txt() {
    const s = B.speech, r = this.d.runner ? s.runner : null;
    return {
      cap: r?.capLine ?? s.capLine, minutes: r?.capLine ?? s.minutesLine, stuck: r?.stuckLine ?? s.stuckLine, slow: r?.slowLine ?? s.slowLine,
      retry: r?.retryCue ?? s.retryCue, unsure: r?.unsureLine ?? s.unsureLine, selfTalk: r?.selfTalkLine ?? s.selfTalkLine, voiceLost: r?.voiceLostLine ?? s.voiceLostLine, greet: r?.greetCue ?? s.greetCue, again: r?.againCue ?? s.againCue,
    };
  }

  get inCall(): boolean { return this.call !== null; }

  /** #0165: the call about to open is with this person (the voice server, from the number dialled or ringing); null = the owner */
  expect(who: Who | null): void {
    this.nextWho = who;
    if (!who?.via) return;
    const line = { last4: who.last4 ?? "", via: who.via, owner: who.owner };
    if (who.via === "allow") this.d.log.warn("speech: a number not on her list, taken as the owner's (it is on phone.allow)", line);
    else this.d.log.info("speech: who the call is with", line);
  }

  /** #0165: who she is talking with on this call: the owner unless the number said someone else */
  private party(call: Call | null = this.call): string { return call?.who && !call.who.owner ? call.who.name : this.d.owner(); }
  private notOwner(): boolean { return this.notOwnerCall(this.call); }
  private notOwnerCall(call: Call | null): boolean { return call?.who?.owner === false; }

  /**
   * 会话把这一轮交给配音的先压着（他像是又开口了，#0099 第 10 步）：这期间说完的话先不记成「说了」（第 11 步，21:21 那通
   * 「好。我刚查到一点……」一个字没念却先记了说）。放出去了再记；撤回了就不记（interrupt）
   */
  holding(on: boolean): void {
    this.held = on;
    if (on) return;
    for (const [text, meta] of this.heldSays.splice(0)) this.d.record("say", text, meta);
  }

  private held = false;
  private heldSays: Array<[string, Record<string, unknown>]> = [];

  private recordSay(text: string, meta: Record<string, unknown>): void {
    if (this.held) this.heldSays.push([text, meta]);
    else this.d.record("say", text, meta);
  }

  /** 他说了一句 */
  say(heard: string, o: SayOpts = {}): Promise<SpeechReply> { return this.queue(() => this.answer(heard, o)); }

  /**
   * 撤回的那一轮重新答（#0099 第 10 步）：一个字还没播就被一次「开口」撤回，开口后又没来字（听写晚到的半截字、屋里的声音）。
   * 撤回那一轮的字内核接在这一句前面；这一轮已经说完才撤回的，他那句在 notes 里。电话没开着就不答
   */
  // 每轮先接一两句短话（#0099 第 11 步 D，主人 11-23「先不要冷场，先回我两句，然后再思考」）：写在电话规矩 B.specs.speechOnCall 里，
  // 只写要求。例子（「诶，这个我想想」「对，你说的这个……」）不进提示，进了快脑会照抄（岚 11-23）。不是固定垫音：主人 17:39 否过垫「嗯」
  /**
   * 她先开口（#0099 第 11 步，主人 11-23「每次我打给你之后你把所有的都准备好先开口说两句」）：电话开着、他还一句没说，给快脑一句
   * 开场提示，说什么由它从经历里定（不是固定台词）。他已经说过话就不开场
   */
  greet(o: SayOpts = {}, said?: string): Promise<SpeechReply | null> {
    return this.queue(async () => {
      if (!this.call) { const cap = this.capped(this.d.cfg(), 0); return cap ? this.capOut(cap, o) : null; }   // prepare opens no call at a cap: say so, hang up
      return this.call.lines === 0 ? this.answer(null, o, said ? B.speech.greetMoreCue(said) : this.txt().greet, true) : null;
    });
  }

  /** A number for a piece that is voiced outside a turn (the opener), on the same line as the turns' pieces (#0119) */
  reserveChunk(): number { return ++this.chunkNo; }

  /**
   * The opener was played the moment the call connected (a line voiced beforehand, #0119): once the call is open it is written
   * down as said, like her other lines; it is not one of his lines, so the greeting that follows is still the first turn
   */
  opener(text: string, id: number): Promise<void> {
    return this.queue(async () => { if (this.call) this.recordSay(text, this.sayMeta({ opener: id })); });
  }

  /** He has been quiet for some seconds: she carries on, something of her own (#0119). Not when no call is open */
  nudge(o: SayOpts = {}): Promise<SpeechReply | null> {
    return this.queue(async () => (this.call ? this.answer(null, o, B.speech.nudgeCue) : null));
  }

  /** The voice said nothing of the last turn (its service failed): one short line, as it is (no model) */
  voiceLost(o: SayOpts = {}): Promise<SpeechReply | null> {
    return this.queue(async () => (this.call ? this.fixed(this.txt().voiceLost, o, { voiceLost: true }) : null));
  }

  /** A fixed short line said as it is (no model): something failed and he should hear it rather than silence */
  private fixed(line: string, o: SayOpts, meta: Record<string, unknown>): SpeechReply {
    const c = { id: ++this.chunkNo, text: line };
    o.onChunk?.(c);
    this.recordSay(line, this.sayMeta({ filler: true, ...meta }));
    return { text: line, tools: [], filtered: 0, ...(o.onChunk ? { chunks: [c] } : {}) };
  }

  /** At a daily cap: its line, then this call is over (the voice hangs up once the line is said) */
  private capOut(cap: Cap, o: SayOpts): SpeechReply {
    const r = this.fixed(cap.line, o, { cap: cap.why });
    this.close(cap.why);
    return { ...r, ended: true };
  }

  again(o: SayOpts = {}): Promise<SpeechReply | null> {
    return this.queue(async () => (this.call ? this.answer(null, o, this.txt().again) : null));
  }

  /** 主线回报的事：电话通着、有没说的，让它说一句；没有就 null */
  poll(o: SayOpts = {}): Promise<SpeechReply | null> {
    return this.queue(async () => {
      this.expireIdle();
      // 问回报的这一下跟开着的这通不是一类：这通挂掉（它的回报改发 WhatsApp），新的一通还没有要说的（review0099a 对 a5a2ba9b）
      if (this.call && this.call.test !== (o.test === true)) this.close("switch");
      if (this.call && this.wrap) return this.wrapNow(o);   // #0136: a runner's call is to close
      return this.call && this.reports.length ? this.answer(null, o) : null;
    });
  }

  /**
   * A runner's call is to end (#0136): stopped from outside it says its own closing line (fixed: nothing can go wrong in it), at its
   * minutes it closes through the model, with the fixed line if the model fails; either way the call is over after it.
   * It does not cut in on a turn: the next poll says it. The voice server's session is told by the reply's `ended`
   */
  private async wrapNow(o: SayOpts): Promise<SpeechReply> {
    const why = this.wrap!;
    this.wrap = null;
    const R = B.speech.runner;
    if (why === "time") {
      this.closing = true;
      const r = await this.answer(null, o, R.timeCue).finally(() => { this.closing = false; });
      if (r.ended) return r;
      if (r.text && !r.error) { this.close("time"); return { ...r, ended: true }; }
    }
    const f = this.fixed(R.byeLine, o, { wrap: why });
    this.close(why);
    return { ...f, ended: true };
  }

  /** Stop a runner's call from outside: it closes on the next poll; if the session has not taken it in 15 s the line cuts it (#0136) */
  wrapUp(why: "owner"): void {
    const call = this.call;
    if (!call || !this.d.runner) return;
    this.wrap = why;
    this.d.later(() => { if (this.call === call) this.force(why); }, WRAP_OWNER_MS);
  }

  private force(why: string): void {
    this.cutTurn();
    this.close(why);
    this.onForce?.(why);
  }

  /** A line from main to the runner's call: said on its next turn. Refused when it carries the owner's number (#0136) */
  hint(text: string): { ok: boolean; why?: string } {
    const run = this.d.runner;
    if (!run || !this.call) return { ok: false, why: B.speech.runner.noCall };
    const bad = run.checkHint(text);
    if (bad) return { ok: false, why: bad };
    this.reports.push(text);
    return { ok: true };
  }

  /**
   * 他插嘴了，前端那边第 playedUpTo 段已经开始播（流式时）。这一轮还在说：打断它，只记播到的那几段；
   * 已经说完、声音还没播完：在 central 记一笔真念出来了多少。下一句前面都告诉它说到了哪。返回真念出来的
   */
  interrupt(playedUpTo: number): string {
    // 压着的这一轮被撤回：它的话没记成「说了」，就不再记，也不用补「一个字都没念出来」（第 11 步）
    const unwritten = this.heldSays.length > 0;
    this.dropHeld();
    const t = this.turn;
    if (t && !t.end && t.stream) {
      t.cutAt = playedUpTo;
      t.stream.stop();
      void this.rg().interrupt().catch(() => {});
      return joinChunks(t.chunks.filter((c) => c.id <= playedUpTo).map((c) => c.text));
    }
    const last = this.last;
    if (!last || !last.chunks.some((c) => c.id > playedUpTo)) return "";
    this.last = null;
    const said = joinChunks(last.chunks.filter((c) => c.id <= playedUpTo).map((c) => c.text));
    if (!unwritten) this.d.record("note", said ? B.speech.cutNote(said) : B.speech.cutNone, this.sayMeta({ cut: true }));   // 一个字都没播：不记成念到「」
    if (said) this.notes.push(B.speech.cutNext(said));
    // 一个字没念出来：他那句还没回，接在下一轮最前面（#0099 第 10 步）。只这一处写：还在进行中就被打断的那一轮，内核自己把它的字接到下一句前面（kernel/fast.ts carry）
    else if (this.call?.heard) this.notes.push(B.speech.unanswered(this.call.heard));
    return said;
  }

  /**
   * 挂断前：这一轮马上算完（没说成，播到 playedUpTo 那段为止），并打断内核。排在它后面的挂断就不用等内核回话、
   * 也不用等两分钟的放弃（review0099a 2b 的 W6）。内核晚到的结束照放弃的那一轮处理，钱照记
   */
  cutTurn(playedUpTo = -1): void {
    this.dropHeld();   // 挂电话时还压着：攒着的话照撤回算，不记（review0099a r46：不清的话之后说的都不记了）
    const t = this.turn;
    if (!t || t.end) return;
    if (t.stream) { t.cutAt ??= playedUpTo; t.stream.stop(); }
    this.finish(t, { type: "turn-end", ok: false, error: "hung-up", usage: ZERO_USAGE });
    void this.rg().interrupt().catch(() => {});
  }

  /**
   * 来电了（说话接口接起来、工作进程还在载模型时）：先把这通电话开起来，预热缓存（测试电话不预热；到了每天的上限不预热），
   * 第一句话就不用等写缓存。预热的钱进每日账本。#0099 第 3 步
   */
  prepare(o: SayOpts = {}, how: { warm?: boolean } = {}): Promise<void> {
    return this.queue(async () => {
      const cfg = this.d.cfg();
      if (!readKey(cfg.keyFile) || !this.within(cfg, 0)) return;
      this.expireIdle();
      if (this.call && this.call.test !== (o.test === true)) this.close("switch");
      const call = await this.openCall(o);
      if (cfg.prewarm && !call.test && !this.d.runner && how.warm !== false) await this.warm(call);   // a runner's prefix is a few hundred tokens: not worth a cache
      else this.rg().tryOpen();   // 不预热也先开起来：开场在他开口以前定下，跟预热时一样
    });
  }

  /** 这一轮到现在交给配音的段数：内核每次调用开始时记下，被拒时看这次有没有新说出去的（命令行那条路一轮完了才说，一直是 0） */
  /** 说出去的话记在哪一通里；测试电话的带 test（渲染、recall 认得是跟「测试」说的，review0099a） */
  private sayMeta(m: Record<string, unknown>): Record<string, unknown> {
    const c = this.call;
    return c ? { ...m, call: c.id, ...(c.test ? { test: true } : {}), ...(this.d.runner ? { runner: true } : {}) } : m;
  }

  /** AssemblyAI 一个会话的计费秒数记进当天的账（speech.voice.asrUsdPerHour），返回美元。#0099 第 4 步 */
  spendAsr(seconds: number): number {
    const usd = (Math.max(0, seconds) / 3600) * this.d.cfg().voice.asrUsdPerHour;
    this.d.ledger.add(usd, 0);
    return usd;
  }

  spokenCount(): number {
    return this.live()?.chunks.length ?? 0;
  }

  /** 挂电话（命令行 --hangup、没动静太久、它 end_call 放行了） */
  hangup(why: string): Promise<void> { return this.queue(async () => this.close(why === "bye" && this.ending ? this.ending : why)); }

  /** 主线发到 voice 的话：电话通着就排着等说，true；挂了 false（调用的改发 WhatsApp） */
  deliver(text: string): boolean {
    if (!this.call || this.call.test) return false;   // 测试电话不收：主线照常发 WhatsApp
    this.reports.push(text);
    return true;
  }

  /** speech.logWords: whether call logs carry the words (the voice session asks) */
  logWords(): boolean { return this.d.cfg().logWords; }

  /** hand_off、end_call（定义在 src/tools/speech.ts），做什么由这里定 */
  tools(o: { reasons?: readonly string[]; noHandOff?: boolean } = {}): ToolDef[] {
    const reasons = o.reasons ?? this.d.reasons ?? (this.d.runner ? RUNNER_REASONS : undefined);   // #0152: none = end_call as it always was (the full recipe)
    return speechTools({
      ...(reasons ? { reasons } : {}),
      handOff: (what, why, urgent) => {
        if (this.notOwner()) return B.speech.fast.otherNote(this.party(), this.d.owner());   // #0165: whoever else answered does not hand her work
        const t = this.live();
        if (t) t.handedOff = true;
        if (this.call?.test) { this.d.log.info("speech: test call, hand-off kept from main", words(this.d.cfg().logWords, what, 80, "what")); return B.speech.handOffDone; }
        return this.d.handOff(what, why, urgent, this.sayMeta({})) ? B.speech.handOffDone : B.speech.handOffHeld;
      },
      endCall: (reason) => {
        const heard = this.call?.heard ?? "";
        const f = B.forms.speech;
        const t = this.live();
        const taken = this.ctx?.reasons ?? this.d.reasons ?? (this.d.runner ? RUNNER_REASONS : null);   // null: the full recipe, he has to say goodbye (the reason, if one is given, is not looked at)
        const why = taken ? (reason ?? "bye") : "bye";
        let ok = false, answer: string = B.speech.endCallBlocked;
        if (taken && !taken.includes(why)) answer = B.speech.endCallNoReason;
        else if (f.notBye.test(heard)) answer = B.speech.endCallBlocked;
        else if (why === "bye") ok = f.bye.test(heard);
        // #0165 (12-02 00:19): asked a line before 「你不跟我多聊一会儿吗？」, she said goodbye and hung up two lines later. Done is hers to decide,
        // but not over one of the last few lines asking to talk on; a goodbye of theirs (bye) still ends it
        else if (why === "done" && this.call?.recent.some((x) => f.wantsMore.test(x))) answer = B.speech.endCallWantsMore;
        else if (why === "done") {   // the errand is done: she says her closing line herself, in this same turn, and then hangs up (no need to wait for him)
          if (t && f.closing.test(this.saidIn(t))) ok = true; else answer = B.speech.endCallNoClosing;
        } else if (t && (this.call?.lines ?? 0) >= 1 && f.closing.test(this.saidIn(t))) ok = true;   // nuisance: to a call that has begun, and she has said her closing line herself (no hang-up without a goodbye)
        else answer = B.speech.endCallNoClosing;
        this.d.log.info("speech end_call", { allowed: ok, reason: why, ...words(this.d.cfg().logWords, heard, 40, "heard") });
        if (ok && t) { t.endCall = true; t.endWhy = why; }
        return ok ? B.speech.endCallOk : answer;
      },
    }).filter((t) => (!this.d.runner && !o.noHandOff) || t.name === "end_call");   // a runner's mouth has no hand_off: nothing to hand to; nor a call with someone not the owner (#0165)
  }

  /** What she has said in this turn so far: what went to the voice, what is kept to be said, and what is still held in the clause stream */
  private saidIn(t: Turn): string {
    return [...t.chunks.map((c) => c.text), ...t.says, t.stream?.pending() ?? ""].join("");
  }

  /**
   * speech 区的事件先过这里。说的话过滤网后先攒着，这一轮好好结束了才记进 central（内核在出岔子时整轮退回，
   * 退回的那一轮说的话不算念出去过）；这一轮结束时补话、记账。返回要照常记下的事件，null = 不在这里记
   */
  intercept(ev: KernelEvent): KernelEvent | null {
    const at = this.ended + 1;
    const t = this.live();
    if (ev.type === "say-reset") {   // 拒了、还没说出去：压着的半句扔掉，退路模型重答
      if (t?.stream) t.stream.reset();
      return null;
    }
    if (ev.type === "say-part") {
      if (t?.stream) {
        t.stream.push(ev.text);
        // 出了字又停住 IDLE_FLUSH_MS 没新字（多半在写工具的参数）：压着的半句先交给配音（#0099 第 9 步）。
        // 不在内核里认 tool_use 开头：那要动保护名单上的 kernel/fast.ts、types.ts；停顿认得出来，只晚这一下
        const at = (t.lastPartAt = this.d.now());
        this.d.later(() => { if (this.turn === t && t.lastPartAt === at && t.stream) t.stream.flush(); }, IDLE_FLUSH_MS);
      }
      return null;
    }
    if (ev.type === "say" && t?.stream) return null;   // 流式：说出去的以交给配音的那几段为准
    if (ev.type === "say") {
      if (t) {
        const f = speechFilter(ev.text, { maxChars: this.d.cfg().maxChars });
        t.dropped.push(...f.dropped);
        const kept = f.text ? this.noNarration(t, this.plainYou(f.text)) : "";
        const text = kept ? this.seeTimes(kept) : "";
        if (text) t.says.push(text);
        return null;
      }
      if (at <= this.woke) return null;   // 放弃了的那一轮晚到的话：没念出去过
      const f = speechFilter(ev.text, { maxChars: this.d.cfg().maxChars });   // 内核自己开的一轮：照样过滤网
      return f.text ? { ...ev, text: f.text } : null;
    }
    if (ev.type === "act" && t) t.tools.push(ev.tool);
    if (ev.type === "turn-end") {
      if (at <= this.woke) {
        this.ended += 1;
        if (!t && ev.total) this.lateSpend(ev.total);   // 放弃了的那一轮晚到的结束：话不算，钱照记
      }
      if (t) this.finish(t, ev);
    }
    return ev;
  }

  private lateSpend(total: TurnTotal): void {
    const cfg = this.d.cfg();
    const usd = turnCost(cfg.prices[this.d.model()] ?? cfg.prices[cfg.fallbackModel]!, total);
    this.d.ledger.add(usd, 0);
    this.d.log.info("speech late end", { usd: round(usd) });
  }

  /** 正在这一轮里（事件是这一轮的、还没结束）：放弃了的那一轮晚到的不算 */
  private live(): Turn | null {
    const t = this.turn;
    return t && !t.end && t.no === this.ended + 1 ? t : null;
  }

  /** 这一轮结束：成了就把说的话记下（没说话就补一句：递了活补「好 我去弄」，什么都没做补「嗯 你说」，挂电话不补） */
  private finish(t: Turn, ev: Extract<KernelEvent, { type: "turn-end" }>): void {
    if (t.end) return;
    if (t.stream) this.finishStream(t, ev);
    else if (ev.ok) {
      for (const text of t.says) this.d.record("say", text, this.sayMeta({}));
      if (!t.says.length && !t.endCall && (t.handedOff || !this.cutAway(t))) {   // 说的全被扔了（旁白、过滤网）、又没递活：交给后面那句「卡住了」
        const fill = t.handedOff ? B.speech.fillersHandOff[this.fillerAt++ % B.speech.fillersHandOff.length]! : B.speech.fillerEmpty;
        t.says.push(fill);
        t.filler = true;
        this.d.record("say", fill, this.sayMeta({ filler: true }));
      }
    } else t.says = [];
    t.end = ev;
    this.turnDone?.();
  }

  /** 流式的一轮结束：交给配音的就是念出去了的（被打断的只算播到的），照这个记；断了、被打断，下一句前面说到了哪 */
  private finishStream(t: Turn, ev: Extract<KernelEvent, { type: "turn-end" }>): void {
    const cut = t.cutAt;
    if (cut === undefined && ev.ok && ev.error !== "truncated") t.stream!.end(); else t.stream!.stop();   // 断了、被打断、被字数上限截断：没攒完的那半截不交（截断的念到最后一个完整分句，句号或逗号为止）
    if (t.narr.held) {   // 最后一段也过完了，还压着「按规矩，」：后面没有了，照原样说（断了、被打断的不说）
      const held = t.narr.held;
      t.narr.held = "";
      if (cut === undefined && ev.ok) { const c = { id: ++this.chunkNo, text: held }; t.chunks.push(c); t.onChunk?.(c); }
    }
    if (t.narr.firstHeld !== undefined) {   // #0165: the held first sentence never ended: the same choice on what there is
      const h = t.narr.firstHeld;
      t.narr.firstHeld = undefined;
      if (this.heardAbout(h)) t.narr.dropped.push(h);
      else if (cut === undefined && ev.ok) { t.narr.first = false; this.chunk(t, h); }
    }
    t.dropped.push(...t.stream!.dropped);
    t.says = (cut === undefined ? t.chunks : t.chunks.filter((c) => c.id <= cut)).map((c) => c.text);
    const said = joinChunks(t.says);
    if (said) this.recordSay(said, this.sayMeta(cut !== undefined ? { cut: true } : ev.ok ? {} : { partial: true }));
    if (said && cut !== undefined) this.notes.push(B.speech.cutNext(said));
    else if (said && !ev.ok) this.notes.push(B.speech.brokeNext(said));
    if (ev.ok && !said && !t.endCall && cut === undefined && (t.handedOff || !this.cutAway(t))) {
      const fill = t.handedOff ? B.speech.fillersHandOff[this.fillerAt++ % B.speech.fillersHandOff.length]! : B.speech.fillerEmpty;
      this.chunk(t, fill);
      t.says = [fill];
      t.filler = true;
      this.recordSay(fill, this.sayMeta({ filler: true }));
    }
  }

  /** 交一段给配音 */
  private chunk(t: Turn, piece: string): void {
    const kept = this.noNarration(t, this.plainYou(piece));
    if (!kept) return;
    const text = this.seeTimes(kept);
    const c = { id: ++this.chunkNo, text };
    t.chunks.push(c);
    t.onChunk?.(c);
  }

  /**
   * 明显在念要求的那一整句（语言包的 narrationDrop：「这是电话里，」「按规矩，」、要求的原话）扔掉不说，记一笔；按句子走，跨好几段的一句一起扔。
   * 第三人称开头的（narrationSeen：「他说」「他问」）只记一笔、照样说——转述别人的话常这么开头（review0099a：20 句正常话误扔 13 句）
   */
  /** 「您」就地换成「你」，记一笔（review0099a 对 64f9e524：整句扔会把「老师让您明天去一趟学校」带着的事丢掉） */
  private plainYou(text: string): string {
    const f = B.forms.speech;
    const out = text.replace(f.formalYou, f.plainYou);
    if (out !== text) this.d.log.info("speech formal you replaced", { ...words(this.d.cfg().logWords, text, 120), call: this.call?.id ?? null });
    return out;
  }

  /** 这一轮说的有被扔掉的（念要求的那几句、过滤网删的）：一个字都没剩时说「卡住了」，不说「嗯 你说」 */
  private cutAway(t: Turn): boolean { return t.narr.dropped.length > 0 || t.dropped.length > 0; }

  private noNarration(t: Turn, text: string): string {
    const f = B.forms.speech;
    let out = "", from = 0;
    const before = t.narr.dropped.length;
    const segs: string[] = [];
    for (const m of text.matchAll(new RegExp(f.sentenceBreak.source, "g"))) { segs.push(text.slice(from, m.index! + m[0].length)); from = m.index! + m[0].length; }
    if (from < text.length) segs.push(text.slice(from));
    for (const whole of segs) {
      let seg = whole;
      // #0165 (12-02 00:02, on his voicemail: 「他说的是英文留言提示音，像是语音信箱，不是真人在跟我聊。」 said out loud): a first sentence that
      // opens on him in the third person (narrationSeen) is held, when streamed, to its end; whole, it goes if it is her reading of what
      // she hears (heardAbout), else it is said as it is. Only that opening: a turn that starts otherwise is not held up
      if (t.narr.firstHeld !== undefined) { seg = t.narr.firstHeld + seg; t.narr.firstHeld = undefined; }
      if (t.stream && t.narr.first && t.narr.atStart && !f.sentenceBreak.test(seg.trim().slice(-1)) && f.narrationSeen.test(seg.trim())) { t.narr.firstHeld = seg; continue; }
      if (t.narr.first && t.narr.atStart && this.heardAbout(seg)) { t.narr.dropped.push(seg); t.narr.first = false; continue; }
      if (t.narr.held) {   // 上一段只是「按规矩，」：看这一段才知道是不是在念要求
        const lead = t.narr.held;
        t.narr.held = "";
        if (f.ruleLeadNext.test(seg)) { t.narr.dropping = true; t.narr.dropped.push(lead, seg); t.narr.atStart = f.sentenceBreak.test(seg.slice(-1)); continue; }
        out += lead;
      } else if (t.narr.atStart && f.ruleLead.test(seg.trim())) { t.narr.held = seg; continue; }
      // #0152: a sentence that reads her rules out or gives the set-up away: that sentence goes (from the piece that shows it to the end of the sentence, so a
      // streamed one is cut too), the next one is said
      if (t.narr.sentence || f.narrationSentence.test(seg.trim().replace(/^[\u300d\u300f\u201d"\u300c\u300e\u201c\s]+/, ""))) {
        // a colon ends it: 「这句随口问的，我就在设定里接：？？我是人好吗……」 — what follows the colon is the answer, and is said
        const colon = seg.search(/[\uff1a:]/);
        if (colon >= 0 && seg.slice(colon + 1).trim()) { t.narr.dropped.push(seg.slice(0, colon + 1)); t.narr.sentence = false; seg = seg.slice(colon + 1); t.narr.atStart = false; }
        else {
          t.narr.dropped.push(seg);
          t.narr.atStart = f.sentenceBreak.test(seg.slice(-1));
          t.narr.sentence = !t.narr.atStart && !/[\uff1a:]\s*$/.test(seg);
          continue;
        }
      }
      // 这一轮第一句就是写给自己看的（第三人称说对方、「我听着像」「先不接话」）：这一轮剩下的都不念（#0099 第 10 步，11-23 19:08 念了 11 s）
      // 只看第一句（到「。！？」为止，可能跨好几段），只认明确的信号（「不是跟我说」「在跟旁边的人说」「先不接话」）：宁可漏放、别误杀
      //（review0099a：「他说」开头 20 句误扔 13 句；第一版的「听着像」「他好像在」「他在跟」7 句正常话全扔了）
      if (t.narr.first && seg.trim()) {
        if (f.sentenceBreak.test(seg.trim().slice(-1))) t.narr.first = false;
        if (f.selfTalk.test(seg.trim())) { t.narr.self = true; this.d.log.info("speech self-talk dropped", { ...words(this.d.cfg().logWords, seg, 120), call: this.call?.id ?? null }); }
      }
      if (t.narr.self) { t.narr.dropped.push(seg); continue; }
      if (t.narr.atStart) {
        t.narr.dropping = f.narrationDrop.test(seg.trim()) || f.narrationAnywhere.test(seg) || f.offWords.test(seg);
        if (!t.narr.dropping && f.narrationSeen.test(seg.trim())) this.d.log.info("speech narration seen", { ...words(this.d.cfg().logWords, seg, 120), call: this.call?.id ?? null });
      } else if (!t.narr.dropping && (f.narrationAnywhere.test(seg) || f.offWords.test(seg))) t.narr.dropping = true;   // 句子中间念起要求来、说出那些词：从这一段起不说
      // a run of eight digits or more (a phone number, an order number) is not said, whoever's (review0152); the sentence goes
      if (!t.narr.dropping && hasLongNumber(seg)) { t.narr.dropped.push(seg); this.d.log.info("speech number dropped", { call: this.call?.id ?? null }); }
      else if (t.narr.dropping) t.narr.dropped.push(seg); else out += this.unquote(t, seg);
      t.narr.atStart = f.sentenceBreak.test(seg.slice(-1)) || t.narr.keepStart === true;
      t.narr.keepStart = false;
    }
    if (t.narr.dropped.length > before) this.d.log.info("speech narration dropped", { ...words(this.d.cfg().logWords, t.narr.dropped.join(""), -200), call: this.call?.id ?? null });
    return out;
  }

  /** #0165: a sentence about him in the third person that reads what she hears (a voicemail, a machine, not to her) */
  private heardAbout(seg: string): boolean {
    const f = B.forms.speech;
    return f.narrationSeen.test(seg.trim()) && f.heardAbout.test(seg);
  }

  /**
   * #0152: she sometimes puts her whole answer in quotes, or says 「我说：」 first. A quote that opens a sentence and is closed at its end (or only
   * in a later piece, when the voice is streamed) is taken off, with the closing mark wherever it comes next; 「我说：」 off the start of a sentence.
   * A quote with words after it in the same piece (「岚」是我的名字), or one that does not open a sentence (他说「好的」就行), is not touched.
   */
  private unquote(t: Turn, text: string): string {
    const f = B.forms.speech;
    let s = text;
    const starts = t.narr.atStart;
    if (starts) s = s.replace(f.quoteHead, "");
    const OPEN = /^\s*[\u300c\u300e\u201c]/, CLOSE = /[\u300d\u300f\u201d]/;
    if (!t.narr.quote && t.narr.atStart && OPEN.test(s)) {
      const body = s.replace(/^\s+/, "");
      const i = body.search(CLOSE);
      if (i >= 0 && body.slice(i + 1).replace(/^[。！？!?，、,.…\s]+/, "")) return s;   // closed, and more words follow in the same piece: a quote inside the sentence
      s = body.slice(1);
      t.narr.quote = true;
    }
    if (t.narr.quote) {
      const i = s.search(CLOSE);
      if (i >= 0) { s = s.slice(0, i) + s.slice(i + 1); t.narr.quote = false; }
    }
    // a sentence that opens with a question mark (「？？我是人好吗」: the surprise she means to show with her voice): the voice has no use for it, and the clause stream
    // drops it only when it opens the piece (after 「我说：」 it does not). A reply that is nothing but the mark is given back whole (see noNarration)
    // the voice swallows a mark that opens a piece, but not one that comes after 「我说：」 in the same piece; the whole-text path (a question is a question) is left as it is
    if (starts && t.stream) s = s.replace(/^\s*[？?]+\s*/, "");
    if (starts && !s.trim()) t.narr.keepStart = true;   // 「我说：」 or 「？」 was all there was in this piece: what comes next still opens the sentence
    return s;
  }

  /** 像在许时间的小句：记一笔（量规矩还漏多少），原话照样说出去（src/speech/promise.ts） */
  private seeTimes(text: string): string {
    const seen = timePromises(text);
    if (seen.length) this.d.log.info("speech time promise seen", { ...words(this.d.cfg().logWords, seen.join(" / "), 200), call: this.call?.id ?? null });
    return text;
  }

  private queue<R>(fn: () => Promise<R>): Promise<R> {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => {});
    return p;
  }

  /** 每天的上限：花的钱加上下一句大概要花的（next）、打电话的分钟；碰到了给原因（分钟满了还把这通挂掉） */
  private capped(cfg: SpeechCfg, next: number): Cap | null {
    const led = this.d.ledger.today();
    if (led.usd + next >= cfg.dailyUsdCap) {
      this.d.log.warn("speech: daily cap reached", { spent: round(led.usd), next: round(next), cap: cfg.dailyUsdCap });
      return { why: "cap", line: this.txt().cap };
    }
    const talked = led.minutes + (this.call ? todaysMinutes(this.d.ledger, this.call.startedAt, this.d.now()) : 0);   // 这通跨了午夜：只算今天那一段
    if (talked >= cfg.dailyCallMinutes) {
      this.d.log.warn("speech: daily minutes reached", { minutes: Math.round(talked), cap: cfg.dailyCallMinutes });
      return { why: "minutes", line: this.txt().minutes };
    }
    return null;
  }

  private within(cfg: SpeechCfg, next: number): boolean { return this.capped(cfg, next) === null; }

  /** 没开着就开一通：一通电话一个新会话（开场带经历） */
  private async openCall(o: SayOpts): Promise<Call> {
    if (this.call) return this.call;
    const cfg = this.d.cfg();
    const who = this.nextWho;
    this.nextWho = null;
    this.ctx = this.d.callRegion?.({ test: o.test === true, ...(who ? { who } : {}) }) ?? null;   // #0152: a fast call has a region of its own
    await this.rg().rotate();
    const now = this.d.now();
    this.call = { id: (this.lastCall = Math.max(now, this.lastCall + 1)), startedAt: now, lastAt: now, lines: 0, heard: "", tailLogged: false, test: o.test === true, lastUsd: 0, warmAt: 0, cacheWrites: 0, recent: [], ...(o.phone ? { phone: true } : {}), ...(who ? { who } : {}) };
    if (this.ctx && this.d.mainDid && !this.d.runner && who?.owner !== false) this.call.didSeq = this.d.mainDid(null).upTo;   // #0165: what main does from here on (the owner's calls only)
    this.d.log.info("speech call open", { call: this.call.id, model: this.d.model(), thinking: cfg.thinking, prefixTokens: this.ctx?.prefixTokens ?? this.d.prefixTokens(), test: this.call.test, ...(this.d.runner ? { runner: true } : {}), ...(this.ctx ? { recipe: this.ctx.recipe } : {}) });
    const run = this.d.runner, call = this.call;
    if (run) {   // #0136: its minutes run from the connect; up, it is asked to close on the next poll, and cut 30 s after that if it has not
      this.wrap = null;
      this.d.record("note", run.startNote, this.sayMeta({}));
      this.d.later(() => { if (this.call === call) this.wrap ??= "time"; }, run.maxMs);
      this.d.later(() => { if (this.call === call) this.force("time"); }, run.maxMs + WRAP_HARD_MS);
    }
    return this.call;
  }

  /** 写一次缓存（或续上）：钱进账本 */
  private async warm(call: Call): Promise<void> {
    const cfg = this.d.cfg();
    const u = await this.rg().prewarm();
    call.warmAt = this.d.now();
    if (!u) return;
    const usd = turnCost(cfg.prices[this.d.model()] ?? cfg.prices[cfg.fallbackModel]!, { calls: 1, ...u });
    this.d.ledger.add(usd, 0);
    if (u.cacheWrite > 0) call.cacheWrites += 1;
    this.d.log.info("speech warm", { call: call.id, usd: round(usd), cacheRead: u.cacheRead, cacheWrite: u.cacheWrite });
    this.keepWarm(call);
  }

  /** 开着的这通闲到 keepAliveMs：续一次缓存（只按读计价），下一句就不是冷的（缓存活 5 分钟，挂断要等 idleHangupMs） */
  private keepWarm(call: Call): void {
    const cfg = this.d.cfg();
    if (call.test || !cfg.prewarm || this.d.runner) return;
    this.d.later(() => {
      if (this.call !== call || this.turn) return;
      if (this.d.now() - Math.max(call.lastAt, call.warmAt) < cfg.keepAliveMs) return;
      void this.queue(async () => { if (this.call === call && this.within(this.d.cfg(), 0)) await this.warm(call); });
    }, cfg.keepAliveMs);
  }

  private expireIdle(): void {
    if (this.call && this.d.now() - this.call.lastAt >= this.d.cfg().idleHangupMs) this.close("idle");
  }

  /** 这一轮：他说的（或主线的回报、重新答的那句）交给快脑，等它说完（#0099 第 10 步改名：原来的名字跟守门「跑进程」那条规则撞了） */
  private async answer(heard: string | null, o: SayOpts = {}, again?: string, greeting = false): Promise<SpeechReply> {
    const cfg = this.d.cfg();
    const empty = (error: string): SpeechReply => ({ text: "", tools: [], filtered: 0, error });
    if (!readKey(cfg.keyFile)) return empty(B.speech.noKey);
    const cap = this.capped(cfg, this.call?.lastUsd ?? 0);
    if (cap) return this.capOut(cap, o);
    this.expireIdle();
    // 这一句跟开着的这通不是一类（测试 / 主人）：先挂掉这通，再开新的（review0099a：命令行开着一通主人的，测试电话打进来被记成主人）
    if (this.call && this.call.test !== (o.test === true)) this.close("switch");
    const call = this.call ?? await this.openCall(o);   // 开着就不等（跟以前一样：这一句马上进内核）
    this.ending = null;   // #0165: a turn after end_call was let through: he spoke in its grace, the call goes on
    const r = this.rg();   // after the call is open: a fast call has a region of its own (#0152)
    call.lastAt = this.d.now();
    this.d.later(() => { if (this.call === call && this.d.now() - call.lastAt >= cfg.idleHangupMs) void this.hangup("idle"); }, cfg.idleHangupMs);
    this.keepWarm(call);
    // 一通真电话第一次跟快脑说话（开场或他的第一句）：链接是发给主人的，接的多半是他，也可能是他身边的人（#0099 第 10 步，岚 11-23）
    if ((heard !== null || greeting) && !call.noted && !call.test && !this.d.runner) {
      call.noted = true;
      this.notes.unshift(call.phone ? B.speech.phoneNote(this.party(call)) : B.speech.callerNote(this.party(call)));
    }
    let text: string;
    if (heard !== null) {
      call.lines += 1;
      call.heard = heard;
      call.recent = [...call.recent, heard].slice(-RECENT_LINES);
      const run = this.d.runner;
      this.d.record("input", heard, run ? { from: run.who, voice: true, call: call.id, runner: true } : { from: call.test ? B.speech.testCaller : this.party(call), tag: B.speech.inputTag, voice: true, call: call.id, ...(call.test ? { test: true } : {}) });
      // #0156: a fast call's region has its own empty central: main's record of what he said is not in it, so his words go in the turn
      text = run ? B.speech.runner.heardCue(heard) : this.ctx ? B.speech.fastHeardCue(heard) : B.speech.cue;
      // #0165 (12-02 00:06, asked when she last wrote to someone, the third time she gave a day nothing she had said): a line asking when
      // or how many brings a word with it that what is not in front of her is looked up or handed off, not guessed. Only on those turns
      // review0165: on a call with someone not the owner nothing can be looked up or handed on: the word is only not to guess
      if (this.ctx && !run && B.forms.speech.asksFact.test(heard)) { text = `${text}\n${this.notOwnerCall(call) ? B.speech.fast.factCueOther : B.speech.fast.factCue}`; this.d.log.info("speech fact cue", { call: call.id }); }
    } else if (again) {
      text = again;   // 重新答撤回的那一轮：他那句还是 call.heard
    } else {
      call.heard = "";
      text = this.reports.splice(0).map((x) => (this.d.runner ? B.speech.runner.hintCue(x) : B.speech.reportCue(x))).join("\n");
    }
    // a runner takes a line handed to it on whatever turn comes next, his own line's or a pause's (#0136)
    if (this.d.runner && (heard !== null || again) && this.reports.length) text = [...this.reports.splice(0).map((x) => B.speech.runner.hintCue(x)), text].join("\n");
    // #0165: what main did meanwhile (messages it sent), told on the next turn, the fast recipe only (the full one has main's record)
    if (call.didSeq !== undefined && this.d.mainDid && !call.test) {
      const did = this.d.mainDid(call.didSeq);
      call.didSeq = did.upTo;
      if (did.lines.length) text = [B.speech.fast.mainDidCue(did.lines.slice(-MAIN_DID_LINES).map((x) => x.slice(0, MAIN_DID_CHARS)).join("；")), text].join("\n");
    }
    if (this.notes.length) text = [...this.notes.splice(0), text].join("\n");
    if (r.generation !== this.gen) { this.gen = r.generation; this.woke = this.ended = 0; }
    const turn: Turn = { no: ++this.woke, narr: { atStart: true, dropping: false, dropped: [], held: "", first: true }, chunks: [], says: [], tools: [], dropped: [], handedOff: false, endCall: false };
    if (o.onChunk) {
      turn.onChunk = o.onChunk;
      turn.stream = new ClauseStream({ maxChars: cfg.maxChars, emit: (piece) => { if (turn.cutAt === undefined) this.chunk(turn, piece); } });
    }
    this.turn = turn;
    const done = new Promise<void>((res) => { this.turnDone = res; });
    // 内核卡住、或那一轮的会话被换掉了不报结束：最多等 TURN_WAIT_MS，当这一轮没说成，并打断它；它晚到的话按编号丢掉
    this.d.later(() => {
      if (this.turn !== turn || turn.end) return;
      this.finish(turn, { type: "turn-end", ok: false, error: "no-answer", usage: ZERO_USAGE });
      void r.interrupt().catch(() => {});
    }, TURN_WAIT_MS);
    // nothing back from the model (no word, no tool) for firstWordMs: let the turn go, a short line instead of silence
    this.d.later(() => {
      if (this.turn !== turn || turn.end || turn.lastPartAt !== undefined || turn.says.length || turn.tools.length) return;
      this.finish(turn, { type: "turn-end", ok: false, error: "slow", usage: ZERO_USAGE });
      void r.interrupt().catch(() => {});
    }, cfg.firstWordMs);
    r.wake(text);
    await done;
    this.turn = null;
    this.turnDone = null;
    const end = turn.end!;
    // 这一轮没成（两个模型都拒了、或者出错），一个字也没说出去：说一句卡住了，别让电话里没声（不说「没听清」：他说的听清了）
    const nothing = turn.stream ? turn.chunks.length === 0 : turn.says.length === 0;
    // 这一轮没成，或者说的全被扔掉了（念要求的、过滤网删的），一个字也没说出去：说一句卡住了
    const stuck = turn.cutAt === undefined && nothing && (!end.ok || this.cutAway(turn)) && !turn.filler && !this.closing;
    // #0152 (review0152): the turn came back whole but everything she said was taken out (her rules read out, a number): she is asked once more before anything is said
    // to him, and if that is empty too she says she is not sure (not an ask for him to say it again)
    const dropAll = stuck && end.ok && !turn.narr.self;
    const retry = dropAll && !this.retrying;
    if (stuck && !retry) {
      // 开头就在跟自己说、整轮没念：问一句「你在跟我说吗」，不说「卡住了」（#0099 第 10 步）
      const line = turn.narr.self ? this.txt().selfTalk : end.error === "slow" ? this.txt().slow : dropAll ? this.txt().unsure : this.txt().stuck;
      turn.narr.self = false;   // 这一句本身要念出去
      if (turn.stream) this.chunk(turn, line);
      turn.says.push(line);
      if (turn.stream) this.recordSay(line, this.sayMeta({ filler: true, stuck: true }));
      else this.d.record("say", line, this.sayMeta({ filler: true, stuck: true }));
    }
    const model = this.d.model();
    const price = cfg.prices[model];
    const fishBytes = turn.chunks.reduce((n, c) => n + Buffer.byteLength(c.text), 0);   // 交给配音的都算 Fish 的钱（被打断的也已经配了）
    // 每个模型按各自的价钱（被拒了换 Haiku 的那一次按 Haiku 算）；内核没分就按这条线的模型
    const priceOf = (m: string) => cfg.prices[m] ?? cfg.prices[cfg.fallbackModel]!;
    const llm = end.byModel?.length ? end.byModel.reduce((n, x) => n + turnCost(priceOf(x.model), x.total), 0) : end.total ? turnCost(price ?? cfg.prices[cfg.fallbackModel]!, end.total) : 0;
    const usd = llm + (fishBytes * cfg.fishUsdPerMByte) / 1e6;
    this.d.ledger.add(usd, 0);
    call.lastUsd = usd;
    if ((end.total?.cacheWrite ?? 0) > 0) call.cacheWrites += 1;
    this.last = turn.stream ? turn : null;
    const tail = call.tailLogged ? {} : { tailTokens: this.ctx ? 0 : this.d.tokensFrom(r.coveredFrom) };
    call.tailLogged = true;
    this.d.log.info("speech turn", {
      call: call.id, model, thinking: cfg.thinking, ok: end.ok, ...(end.error ? { error: end.error } : {}), ...(end.refused ? { refused: end.refused } : {}),
      ttftMs: end.timing?.firstTextMs ?? null, firstBlockMs: end.timing?.firstBlockMs ?? null, ms: end.timing?.ms ?? null,
      ...(end.total ? { calls: end.total.calls, input: end.total.input, cacheRead: end.total.cacheRead, cacheWrite: end.total.cacheWrite, output: end.total.output } : {}),
      usd: round(usd), priced: price ? "listed" : `as ${cfg.fallbackModel}`, ...tail,
      tools: turn.tools, filtered: turn.dropped.length, ...(turn.dropped.length && cfg.logWords ? { dropped: turn.dropped.map((x) => x.slice(0, 80)) } : {}),
      filler: turn.filler === true, endCall: turn.endCall, ...(turn.stream ? { chunks: turn.chunks.length, fishBytes, cut: turn.cutAt !== undefined } : {}),
    });
    if (retry) {
      this.retrying = true;
      try { return await this.answer(null, o, this.txt().retry); } finally { this.retrying = false; }
    }
    const reply: SpeechReply = {
      text: turn.stream ? joinChunks(turn.says) : turn.says.join(""), tools: turn.tools, filtered: turn.dropped.length, usd: round(usd),
      ...(turn.stream ? { chunks: turn.chunks } : {}), ...(turn.cutAt !== undefined ? { interrupted: true } : {}),
      ...(end.timing?.firstTextMs !== undefined ? { ttftMs: end.timing.firstTextMs } : {}),
      ...(turn.filler ? { filler: true } : {}),
      ...(end.ok || turn.cutAt !== undefined ? {} : { error: B.speech.failed(end.error ?? "") }),
    };
    // #0165: on the voice (streamed) the call is closed when the voice hangs up, after her goodbye has played and a short grace in
    // which he can still speak; anywhere else (the command line) at once, as before
    if (turn.endCall && turn.stream) { this.ending = turn.endWhy ?? "bye"; reply.ended = true; }
    else if (turn.endCall) { this.close(turn.endWhy ?? "bye"); reply.ended = true; }
    return reply;
  }

  /** 挂断：记一条通话的 note；还没说给他的回报改发 WhatsApp */
  /** 压着的状态清掉，攒着的话不记（撤回、挂电话） */
  private dropHeld(): void {
    this.held = false;
    this.heldSays = [];
  }

  private close(why: string): void {
    this.dropHeld();
    const call = this.call;
    if (!call) return;
    this.call = null;
    this.ctx = null;
    this.wrap = null;
    this.ending = null;
    this.notes = [];   // 下一通是新会话，从头带经历
    this.last = null;
    const talked = (this.d.now() - call.startedAt) / 60_000;
    addCallMinutes(this.d.ledger, call.startedAt, this.d.now());   // 跨午夜的按午夜拆进两天
    const minutes = Math.max(1, Math.round(talked));
    const run = this.d.runner;
    const note = run ? B.speech.runner.callNote(minutes, call.lines) : call.test ? B.speech.testCallNote(minutes, call.lines) : why === "voicemail" ? B.speech.voicemailNote : (this.notOwnerCall(call) ? B.speech.callNote(minutes, call.lines).replaceAll(this.d.owner(), this.party(call)) : B.speech.callNote(minutes, call.lines));
    this.d.record("note", note, { call: call.id, why, ...(call.test ? { test: true } : {}), ...(run ? { runner: true } : {}) });
    this.d.log.info("speech call end", { call: call.id, why, minutes, lines: call.lines, unsaid: this.reports.length, test: call.test, cacheWrites: call.cacheWrites });
    if (run) {   // #0136: nothing handed to it is sent to the owner; what is left of it is dropped (said in the log), the receipt goes to main
      for (const _ of this.reports.splice(0)) this.d.log.info("speech runner: hint dropped", { call: call.id });
      run.onEnd({ call: call.id, why, minutes, lines: call.lines });
      return;
    }
    if (!call.test) this.d.callEnded();   // 测试电话不叫主线看（里面没有她答应主人的事）
    for (const text of this.reports.splice(0)) void this.d.whatsapp(text).then((r) => { if (!r.ok) this.d.log.warn("speech: report not sent", { out: r.out.slice(0, 200) }); });
  }
}

/** A daily cap reached: which, and the line said before hanging up */
interface Cap { why: "cap" | "minutes"; line: string }

/** 叫停以后（跑腿的电话）：这么久还没挂掉，线自己切断 */
const WRAP_OWNER_MS = 15_000;
/** 跑腿的电话到了卡上的分钟以后：这么久还没挂掉，线自己切断 */
const WRAP_HARD_MS = 30_000;
/** #0165: how many of his last lines end_call done looks back on for an ask to talk on */
const RECENT_LINES = 4;
/** #0165: main's messages told to a turn: the last few, each cut */
const MAIN_DID_LINES = 5;
const MAIN_DID_CHARS = 120;
/** 一轮最多等多久 */
const TURN_WAIT_MS = 120_000;
/** 快脑出了字停住这么久没新字：压着的半句先交给配音（多半在写工具的参数）。正常出字一段段连着来，间隔远不到这么长 */
const IDLE_FLUSH_MS = 300;
const ZERO_USAGE = { contextTokens: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

const round = (usd: number): number => Math.round(usd * 1e5) / 1e5;

/**
 * 几段拼成一句：前一段不是以标点收尾的，中间留个空格（Haiku 拿空格当停顿）；英文标点收尾、后一段是字母数字开头的，
 * 也留一个（Let me think. Sure.）
 */
export function joinChunks(texts: string[]): string {
  return texts.reduce((out, t) => {
    if (!out) return t;
    const english = /[.,!?;:]$/.test(out) && /^[A-Za-z0-9]/.test(t);
    return B.forms.speech.clauseTail.test(out) && !english ? out + t : `${out} ${t}`;
  }, "");
}
