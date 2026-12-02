// 一通电话（#0099 第 2 步，计划 §3.1）：前端（网页、以后的电话和直播）⇄ 这里 ⇄ 语音工作进程，中间是第 1 步的电话线。
// - 前端的声音给工作进程；工作进程听写出来的一句交给电话线（SpeechLine.say，流式）
// - 电话线交出的每一段给工作进程配音；那一段的第一帧音频到了，先给前端发 bot_chunk（文字和编号），再发音频
// - 工作进程报插嘴：按前端报的「播到第几段」打断电话线，工作进程和前端都清掉没播的
// - 不说话的空当问电话线有没有主线的回报（每 pollMs 一次，每句说完也问一次）
// - 挂断：前端说挂、它自己 end_call 了（等最后几个字配完）、10 秒没心跳、出错；电话线挂上，工作进程退出
// - 每一轮记一行 voice turn：说完 → 听写好 → 第一段交出 → 第一段音频，各多少毫秒
import { speakable } from "./speakable.ts";
import { z } from "zod";
import { B } from "../lang/index.ts";
import type { Logger } from "../log.ts";
import { words, type Chunk, type SpeechLine, type SpeechReply } from "../speech/line.ts";
import type { VoiceWorker, WorkerEvent } from "./worker.ts";

export interface VoiceClient {
  sendJson(o: Record<string, unknown>): void;
  sendAudio(pcm: Buffer): void;
  close(code?: number): void;
}

/** 她打出去的、招呼由工作进程现配：这么久还没配完放完（没来 tts_done），就当它完了接着等他（review0135 ②） */
const OPENER_DONE_MAX_MS = 6_000;
/** 他「开口」结束以后再等这么久，没来字就算是假的（听写晚到的半截字、屋里的声音），压着的回答放出去 */
const HOLD_AFTER_END_MS = 800;
/** #0157: after a clear to the worker, this long before her opening is handed to it again (the voice reconnects after an interrupt) */
const CLEAR_SETTLE_MS = 800;

export interface SessionDeps {
  line: SpeechLine;
  worker: VoiceWorker;
  client: VoiceClient;
  now: () => number;
  later: (fn: () => void, ms: number) => void;
  pollMs: number;
  log: Pick<Logger, "info" | "warn">;
  /** 测试电话（码是 hh speech link --test 发的） */
  test?: boolean;
  /** 都准备好了、他还没开口：她先说（#0099 第 11 步）。线上开着；测试默认不开 */
  greet?: boolean;
  /** 接通那一刻先放的短招呼（#0119）：轮着用的一句，和提前配好的音（没配过是 null，这次配了交回来存）。不给 = 没有这一句 */
  greetCache?: { next(o?: { out?: boolean }): { text: string; pcm: Buffer | null }; save(text: string, pcm: Buffer): void; missing?(): string[]; failedToday?(text: string): boolean; markFailed?(text: string): void };
  /** 他停了这么久没出声、她也没在说，她自己接着往下说（#0119）。不给 = 不接 */
  silenceMs?: number;
  /** 普通电话打的（#0133）：电话线知道对面看不到页面 */
  phone?: boolean;
  /**
   * 她打出去的电话（#0134、#0135）：接通就放一句外拨口气的招呼（「喂 是我」；主人 11-28 19:42：接通后空 5 秒不行），
   * 招呼放完他这么久（毫秒）没出声，电话线接着开场；没有招呼可放的，从接通算。他说过话之前不自己接着说（沉默接话只在他说过话以后才算）。
   * 不给 = 来电、网页电话：照旧她先开口
   */
  waitFirstMs?: number;
  /** #0177: the line was already opened and warmed before the call was answered (the voice server's preload): not done again here */
  prepared?: Promise<void>;
}

/** 前端发来的文字帧 */
const ClientMsg = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), client: z.string().optional(), audio: z.object({ in: z.number(), out: z.number() }).partial().optional() }),
  z.object({ type: z.literal("text"), text: z.string() }),
  /** waitMs (a chunk's first report): from its bot_chunk arriving to its audio starting to play, on the page's clock */
  z.object({ type: z.literal("played"), chunk: z.number().int(), waitMs: z.number().optional() }),
  z.object({ type: z.literal("hangup") }),
  z.object({ type: z.literal("ping") }),
]);

/** 多久没心跳算断了 */
const LOST_MS = 10_000;
/**
 * #0165 (12-02 00:01: her call went to his voicemail, "please record your message.", and she talked to it): a voicemail's or a carrier's
 * recorded words, the way they come out of the speech-to-text. The carrier's language, not hers: both kinds are here. English: phrases
 * a person hardly says ("can you leave a message for my wife" is not one). Chinese: a word of the kind (语音信箱、无法接通) counts only with a
 * carrier's own words in the same sentence (您拨打的、请…留言、嘀声) — 「语音信箱怎么设置」 is not one
 */
export const VOICEMAIL_EN = /record your (message|name)|(please )?leave (a|your) message (after|at) the|please leave (a|your) message|after the (tone|beep)|finished recording|reached [^.!?]{0,40}voice ?mail|(person|number|party) you (are calling|have called|dialed) is (not available|unavailable)|(is )?not available to (take|answer)|unable to (take|answer) (your|the|this) call|forwarded to (an automated )?voice ?mail|mailbox is full/i;
export const VOICEMAIL_ZH_KIND = /语音信箱|无法接通|暂时无法接听|不在服务区|留言/;
export const VOICEMAIL_ZH_CARRIER = /您(所)?拨打的|请[^，。！？]{0,8}留言|[嘀哔]声/;
export function isVoicemail(text: string): boolean {
  if (VOICEMAIL_EN.test(text)) return true;
  return text.split(B.forms.speech.sentenceBreak).some((x) => VOICEMAIL_ZH_KIND.test(x) && VOICEMAIL_ZH_CARRIER.test(x));
}
/** #0165: how many of the first lines heard on a dialled call are looked at for a voicemail */
const VOICEMAIL_LINES = 3;
/** #0165: how long after it connects a dialled call is watched for a voicemail */
const VOICEMAIL_MS = 30_000;
/** #0165: after her goodbye has played, the call is hung up this much later, unless he speaks (12-02 00:07: one 「OK，没事。就这样吧」 and he went on) */
export const BYE_GRACE_MS = 2_500;
/** #0165: at the end of the grace, a sound of his this recent puts the hang-up off again */
const BYE_QUIET_MS = 500;
/** 他不出声时她连着自己接几次：他说了话就从头算（#0119） */
const MAX_NUDGES = 2;
/**
 * #0160 (12-01 20:34, 20:37): she said 「那你再随便说两三句」「你接着说，我听着」 and 4.5 s later carried on with a topic of her own;
 * He said: 「你说话的时候自己把自己打断了」, and the second time he started talking just as she did and she was cut half-way.
 * When her last line handed him the floor (asked him something, told him to go on), the quiet before she carries on is this long
 */
const FLOOR_QUIET_MS = 10_000;
/** Her line hands him the floor: a question at its end, or she tells him to say / go on / that she is listening */
export function handsOver(line: string): boolean {
  return B.forms.speech.handsOver.test(line.trim());
}
/** #0157: a bare 「喂」/「hello」 (or a going-along) over her opening: it is the answer to her greeting, not a line to answer */
export function isHello(text: string): boolean {
  return B.forms.speech.hello.test(text.trim()) || goesAlong(text);
}
/** A short going-along of his (#0160, review0160): the whole line is one of the pack's words for it (「不对」「等等」「no」 are not, short as they are) */
export function goesAlong(text: string): boolean {
  return B.forms.speech.backchannel.test(text.trim());
}
/** 24 kHz PCM16 单声道：每毫秒这么多字节 */
const BYTES_PER_MS = 48;
/** 一轮说完、静了这么久，才开始补配一句没存过音的招呼（不跟他的下一句抢配音） */
const TOPUP_QUIET_MS = 1_500;

interface Timing { endAt?: number; sttAt?: number; chunkAt?: number; audioAt?: number; early?: boolean; src?: string; workerMs?: number; stopMs?: number; firstChunk?: number; earMs?: number }
/** What a turn was (#0144): only a turn answering him (reply, or again after a start with no words) is timed from his last sound */
type TurnKind = "reply" | "again" | "report" | "nudge" | "greet" | "voiceLost";
/** His last line's times (his turn judged over, the words in): the turn that answers it takes them, once */
const heardTimes = (t: Timing): Timing => {
  const { endAt, sttAt, early, src, workerMs, stopMs } = t;
  return Object.fromEntries(Object.entries({ endAt, sttAt, early, src, workerMs, stopMs }).filter(([, v]) => v !== undefined)) as Timing;
};

export class VoiceSession {
  private readonly d: SessionDeps;
  private ended = false;
  /** 这一轮在说（交出了第一段到配完最后一段） */
  private speaking = false;
  /** 她还在想的时候他又开口了：交给配音的先存在这里，等看清他是不是真说了（#0099 第 10 步） */
  private hold: { ops: Array<Record<string, unknown>>; clearFirst?: boolean; settling?: boolean } | null = null;
  /** 一个字还没播出来就被一次「开口」撤回了：开口完了又没来字，就重新答（#0099 第 10 步，review0099a r44） */
  private retry: object | null = null;
  /** 电话线这一轮还没回 */
  private thinking = false;
  private texts = new Map<number, string>();
  private announced = -1;
  private played = 0;
  private cancelledAbove = Number.MAX_SAFE_INTEGER;
  private lastChunk = -1;
  /** 工作进程配完到第几段 */
  private doneUpTo = -1;
  private turnDone = true;
  private bye = false;
  /** #0165: the grace after her goodbye: which one is waiting (taken back when he speaks) */
  private byeGen = 0;
  /** When the call was answered */
  private openedAt = 0;
  /** #0165: his lines heard so far (the first few are looked at for a voicemail) */
  private heardLines = 0;
  /** #0165: when he last made a sound (the VAD's start or end): the goodbye's grace waits on it */
  private voiceAt = -Infinity;
  private turnLog: Record<string, unknown> | null = null;
  private said: string[] = [];
  /** His last line: when his turn was judged over, when its words came (the VAD and the transcript set it) */
  private timing: Timing = {};
  /** This turn's own times, made new at each turn's start (#0144: a nudge, a report took the turn before's to the ms) */
  private turnT: Timing & { kind?: TurnKind } = {};
  private lastPing: number;

  constructor(d: SessionDeps) {
    this.d = d;
    this.lastPing = d.now();
    d.worker.onEvent((e) => this.fromWorker(e));
    d.worker.onAudio((chunk, pcm) => this.voiced(chunk, pcm));
  }

  /** 等工作进程载好模型，告诉前端可以说了，开始定时问回报 */
  async start(): Promise<void> {
    this.openedAt = this.d.now();
    // 来电：工作进程载模型的这几秒里，电话线先开起来、预热缓存（#0099 第 3 步）；第一句排在它后面
    const prepared = this.d.prepared ?? this.d.line.prepare({ ...(this.d.test ? { test: true } : {}), ...(this.d.phone ? { phone: true } : {}) }).catch((e: unknown) => { this.d.log.warn("voice: prepare failed", { error: String(e).slice(0, 200) }); });
    // 接通这一刻就放一句提前配好的招呼，不等工作进程、不等模型（#0119：他等了约 6 秒先说了 hello）；她打出去的也放，用外拨那组（#0135）
    const waitFirst = this.d.waitFirstMs;
    if (this.d.greet) this.pickOpener(prepared);
    // 她打出去的：招呼放完 waitFirstMs 他还没出声，电话线才开场；招呼还没配过的，工作进程配完放完再算；没有招呼的，从接通算（#0134）
    const o = this.opener;
    const waited = waitFirst === undefined ? null : new Promise<void>((r) => {
      if (!o) this.d.later(r, waitFirst);
      else if (o.pcm) this.d.later(r, o.pcm.length / BYTES_PER_MS + waitFirst);
      else this.openerOver = () => { this.d.later(r, Math.max(0, this.audioEnd - this.d.now()) + waitFirst); };
    });
    try {
      const r = await this.d.worker.ready;
      if (this.ended) return;
      this.d.client.sendJson({ type: "ready", load_ms: r.load_ms });
      this.d.log.info("voice call ready", { load_ms: r.load_ms });
      // 工作进程载好、电话线也准备好（预热写完）、他还没开口：她先说（第 11 步）。他先说了就照常接他
      // 她打出去的：招呼放完等他（#0134、#0135）；招呼没配过的这就配
      if (this.d.greet && waited) {
        this.voiceOpener(prepared);
        // 招呼迟迟配不完（Fish 卡住、没回 tts_done）：6 秒后当它完了，别让她一直不开场（review0135 ②）
        if (this.openerOver) this.d.later(() => { const f = this.openerOver; if (!f || this.ended) return; this.openerOver = null; this.d.log.warn("voice opener: not done in time, going on", {}); f(); }, OPENER_DONE_MAX_MS);
        void Promise.all([prepared, waited]).then(() => this.greetAfterWait());
      }
      else if (this.d.greet) { this.voiceOpener(prepared); void prepared.then(() => this.greetIfQuiet()); }
    } catch (e) {
      this.d.client.sendJson({ type: "error", code: "worker", detail: e instanceof Error ? e.message : String(e) });
      await this.hangup("error");
      return;
    }
    // 通话中工作进程没了（崩了、被杀了）：告诉前端，挂掉
    void this.d.worker.gone.then(() => {
      if (this.ended) return;
      this.d.client.sendJson({ type: "error", code: "worker", detail: "the voice worker exited" });
      void this.hangup("error");
    });
    const tick = () => { if (this.ended) return; this.tick(); this.d.later(tick, this.d.pollMs); };
    this.d.later(tick, this.d.pollMs);
  }

  /** 定时：心跳断了就挂；空着就问一次回报 */
  tick(): void {
    if (this.ended) return;
    if (this.d.now() - this.lastPing > LOST_MS) { void this.hangup("lost"); return; }
    void this.poll();
  }

  fromClient(data: Buffer | string): void {
    if (this.ended) return;
    if (typeof data !== "string") { this.inMs += data.length / 32; this.d.worker.audio(data); return; }   // 16 kHz PCM16: 32 bytes a ms
    let m: z.infer<typeof ClientMsg>;
    try { m = ClientMsg.parse(JSON.parse(data)); } catch { this.d.log.warn("voice: a frame from the front end not understood", words(this.d.line.logWords(), data, 60, "head")); return; }
    switch (m.type) {
      case "hello": return;
      case "ping": this.lastPing = this.d.now(); return;
      case "played":
        this.played = Math.max(this.played, m.chunk);
        // the turn's first audio to his ear ≈ the page's wait before playing + the way down (half the round trip less that wait)
        if (m.waitMs !== undefined && m.chunk === this.turnT.firstChunk && this.turnT.audioAt !== undefined && this.turnT.earMs === undefined) {
          const rt = this.d.now() - this.turnT.audioAt;
          this.turnT.earMs = Math.round(m.waitMs + Math.max(0, rt - m.waitMs) / 2);
        }
        return;
      case "text": if (m.text.trim()) void this.heard(m.text.trim()); return;
      case "hangup": void this.hangup("far-end"); return;   // #0165: the far end hung up (the page's button); not hh speech --hangup
    }
  }

  private fromWorker(e: WorkerEvent): void {
    if (e.ev === "asr_used") { this.asrUsed(e.seconds, e.estimated === true); return; }   // 挂断时最后那个会话才报：挂了也记账
    if (this.ended) return;
    switch (e.ev) {
      case "vad":
        this.voiceAt = this.d.now();
        if (e.state === "start") {
          this.userSpeaking = true;
          this.silenceGen++;   // 他出声了：沉默重新算
          this.dropVoicing();   // 他开口时正在配的招呼（开场的、补配的）：工作进程会把它掐掉，配出来的是半句，不存（review0118）
          this.d.client.sendJson({ type: "user_speaking" });
          // 她还在想（一段都没交给配音）他又开口：先压着，不撤回（#0099 第 10 步，19:08 连着四次「开口」后面没字，那句就再没人答）。
          // 跟着来了字就撤回、两句一起答（stt 那里）；没字就放出去（vad end 那里）
          if (this.thinking && !this.speaking && !this.hold) { this.hold = { ops: [] }; this.d.line.holding(true); this.d.log.info("voice hold", {}); }
        }
        else {
          this.userSpeaking = false;
          this.armSilence();
          this.armTopUp();   // 他说完了、静下来再接着补配
          this.timing = { endAt: this.d.now(), ...(e.stopMs !== undefined ? { stopMs: e.stopMs } : {}) };
          // 准备好的时候他正在说、没开场：这次开口完了又没来字，就照常开场（review0099a r46）
          if (this.greetWaiting) this.d.later(() => { if (this.greetWaiting && !this.userSpeaking) { this.greetWaiting = false; this.greetIfQuiet(); } }, HOLD_AFTER_END_MS);
          const h = this.hold;
          if (h) this.d.later(() => { if (this.hold === h && !this.ended) this.release(); }, HOLD_AFTER_END_MS);
          const r = this.retry;
          if (r) this.d.later(() => { if (this.retry === r && !this.ended) { this.retry = null; void this.answerAgain(); } }, HOLD_AFTER_END_MS);
        }
        return;
      case "stt":
        if (!e.text.trim()) return;
        this.d.client.sendJson({ type: "user", text: e.text, final: e.final });
        if (e.final) this.retry = null;   // 他真说了：下一轮会一起答，不用重答
        // #0157: only a 「喂」 over her opening, none of it heard yet: it is let go on as it was, and that 「喂」 is not answered on its own
        if (e.final && this.turnT.kind === "greet" && !this.said.length && this.hold && isHello(e.text)) {
          this.d.log.info("voice opening: he said hello over it, it goes on", {});
          this.release();
          return;
        }
        if (e.final && this.hold) {   // 压着的时候他真说了一句：这一轮撤回，他那句（上一句）接到下一轮一起答
          const held = this.hold.ops.filter((o) => o.op === "say").map((o) => String(o.text));
          this.hold = null;
          // 压着的那几段记下来（第 12 步：23:11 开场被撤回，它本来要说什么哪儿都查不到）
          this.d.log.info("voice hold: withdrawn", { pieces: held.length, ...words(this.d.line.logWords(), held.join(""), 80) });
          this.interrupt();
        }
        // #0160 (12-01 20:37:22): one breath of his came as two finals (「呃，就有点不流畅。」「这一段。」); the second came while her answer to
        // the first was still being made, no start between them (so no hold), and both were answered — two replies back to back.
        // Her answer to him not heard yet: withdraw it, the next turn answers both lines (the line carries the first, as for a hold)
        // Not when a barge-in already withdrew it (interrupt leaves thinking on until the line answers), and not for a short going-along
        // of his (「嗯」「对」「OK」, review0160: he says 嗯 a lot, it must not send her back to start over each time)
        else if (e.final && this.thinking && !this.said.length && this.cancelledAbove === Number.MAX_SAFE_INTEGER
          && (this.turnT.kind === "reply" || this.turnT.kind === "again") && !goesAlong(e.text)) {
          this.d.log.info("voice withdrawn: he went on", {});
          this.interrupt();
        }
        if (e.final) { this.timing.sttAt = this.d.now(); this.timing.early = e.early === true; this.timing.src = e.src ?? "whisper"; this.timing.workerMs = e.ms; void this.heard(e.text.trim()); }
        return;

      // 她在说，或者回答还在想、在配、没出声（工作进程只在有回答交给配音时报）：都打断，没出声的那一轮就撤回，他接着说的下一句再问
      case "barge":
        this.dropVoicing();   // 她没在说也会来：工作进程自己把正在配的那句招呼掐了（review0118）
        this.d.log.info("voice barge (worker)", { speaking: this.speaking, thinking: this.thinking, opener: this.openerText !== undefined, hushMs: e.hushMs ?? null });   // #0137：没进 interrupt 的也留一笔
        if (this.holdOpening()) return;
        if (this.speaking || this.thinking) {
          const heardNothing = this.said.length === 0;   // 前端还没收到这一轮的音频
          this.interrupt(e.hushMs);
          if (heardNothing) this.retry = {};
        }
        return;
      // 电话上工作进程当成她自己的回声丢掉的一截（#0135）：只记数，不带字
      case "echo":
        this.d.log.info("voice echo dropped", { why: e.why, chars: e.chars, overlap: e.overlap, afterMs: e.afterMs, final: e.final });
        return;
      case "tts_done":
        if (this.topping && e.chunk === this.topping.id) { this.keepTopUp(); return; }
        if (this.opener && this.capture && e.chunk === this.opener.id) this.keepOpener();
        this.doneUpTo = Math.max(this.doneUpTo, e.chunk);
        if (this.speaking && this.turnDone && this.lastChunk >= 0 && this.doneUpTo >= this.lastChunk) this.botEnd();
        return;
      case "error":
        // 补配招呼出的错：只记一笔，这一通不再试；跟他这一轮没关系，不当成「没出声」
        if (e.code === "tts" && this.topping && !this.speaking && !this.thinking) {
          this.d.log.warn("voice top-up: a greeting line could not be voiced", { error: (e.detail ?? "").slice(0, 120) });
          this.topping = null; this.topFailed = true;
          return;
        }
        // 听写换到了后备（AssemblyAI 连不上、key 停了，#0134：日志里原来看不出来）：记一笔，只带 detail
        if (e.code === "asr") this.d.log.warn("voice: asr fell back to whisper", { detail: (e.detail ?? "").slice(0, 120) });
        if (e.code === "tts") this.ttsLost = true;   // nothing of this turn was voiced: its tts_done follows, then a short line (botEnd)
        this.d.client.sendJson({ type: "error", code: e.code, ...(e.detail ? { detail: e.detail } : {}) });
        return;
      default: return;
    }
  }

  /** AssemblyAI 一个会话的计费秒数进当天的账 */
  private asrUsed(seconds: number, estimated: boolean): void {
    const usd = this.d.line.spendAsr(seconds);
    this.d.log.info("voice asr spend", { seconds, usd: Math.round(usd * 1e5) / 1e5, ...(estimated ? { estimated: true } : {}) });
  }

  /** 他说了一句（听写好的，或者打的字） */
  private async heard(text: string): Promise<void> {
    // #0165: a call she dialled that is answered by a voicemail: hung up at once, nothing said to it
    // the first three lines, within 30 s: a greeting may come in pieces ("Hi, you've reached…" / "…'s voicemail")
    if (this.d.waitFirstMs !== undefined && this.heardLines++ < VOICEMAIL_LINES && this.d.now() - this.openedAt < VOICEMAIL_MS && isVoicemail(text)) {
      this.d.log.info("voice voicemail: hung up", words(this.d.line.logWords(), text, 60));
      void this.hangup("voicemail");
      return;
    }
    if (this.bye) { this.bye = false; this.byeGen++; this.d.log.info("voice bye: taken back, he went on", {}); }   // #0165: he spoke in the grace
    this.heardAny = true;
    this.greetWaiting = false;
    this.silenceGen++;
    this.nudges = 0;
    this.begin("reply");
    this.d.client.sendJson({ type: "thinking" });
    const r = await this.d.line.say(text, { onChunk: (c) => this.chunk(c), ...(this.d.test ? { test: true } : {}) });
    this.after(r, false);
  }

  /** 空当：有主线的回报就说一句 */
  private async poll(): Promise<void> {
    if (this.ended || this.thinking || this.speaking || this.bye) return;   // #0165: not in the grace after her goodbye
    this.begin("report");
    const r = await this.d.line.poll({ onChunk: (c) => this.chunk(c), ...(this.d.test ? { test: true } : {}) });
    if (!r) { this.thinking = false; return; }
    if (r.text) this.d.client.sendJson({ type: "report", text: r.text });
    this.after(r, true);
  }

  /**
   * #0157 (11-30 real call: her opening was made, he said 「喂」, the barge-in threw all of it away and a new one took ~4 s):
   * her opening turn, none of it played yet, is hushed by the worker; keep what was handed to the voice and hold it like a
   * start while she thinks — released if no words come (or only a hello), withdrawn only when he says something real
   */
  private holdOpening(): boolean {
    if (this.turnT.kind !== "greet" || this.hold || this.said.length || !this.turnOps.some((o) => o.op === "say")) return false;
    // the worker only hushed (its stream is still "in a turn", a half piece may still be in the voice): release() clears it first (as bridge.clear does), waits, then hands the pieces again
    this.hold = { ops: [...this.turnOps], clearFirst: true };
    this.d.line.holding(true);
    this.d.log.info("voice barge: her opening is held, not thrown away", { ops: this.hold.ops.length });
    return true;
  }
  /** The ops this turn has handed to the voice, kept to hand them again if the worker hushed them before a sound (#0157) */
  private turnOps: Array<Record<string, unknown>> = [];

  private begin(kind: TurnKind): void {
    this.turnOps = [];
    // a turn answering him takes his line's times (once: typed words later are not timed from it); any other starts bare
    this.turnT = kind === "reply" || kind === "again" ? { ...heardTimes(this.timing), kind } : { kind };
    if (kind === "reply" || kind === "again") this.timing = {};
    this.thinking = true;
    this.turnDone = false;
    this.said = [];
    this.cancelledAbove = Number.MAX_SAFE_INTEGER;
  }

  /** 电话线这一轮回完了 */
  private after(r: SpeechReply, report: boolean): void {
    this.thinking = false;
    this.turnDone = true;
    if (this.ended || r.interrupted) return;
    // 这一轮的话交完了：配音那条流收尾（#0099 第 6 步：一轮一条流，字来了就往里送，不再一段一个上下文）
    if (this.lastChunk >= 0) this.toVoice({ op: "say_end" });
    if (r.tools.includes("hand_off")) this.d.client.sendJson({ type: "handoff" });
    if (r.error && !r.text) this.d.client.sendJson({ type: "error", code: "line", detail: r.error });
    if (r.ended) this.bye = true;
    // 这一轮的日志等说完再记（文字往往在 Fish 回第一包之前就完了，那时还不知道第一声多久）
    this.turnLog = { report, chunks: r.chunks?.length ?? 0, ttftMs: r.ttftMs ?? null, usd: r.usd ?? null };
    // 没交出任何一段（出错、额度），或者最后一段已经配完：这就算说完；不然等最后一段的 tts_done
    if (!this.speaking || this.lastChunk < 0 || this.doneUpTo >= this.lastChunk || r.error) this.botEnd();
  }

  /** 电话线交出一段：给工作进程配 */
  private chunk(c: Chunk): void {
    if (this.ended) return;
    this.texts.set(c.id, c.text);
    this.lastChunk = c.id;
    this.turnT.chunkAt ??= this.d.now();
    if (!this.speaking) {
      this.speaking = true;
      this.toVoice({ op: "speaking", on: true });
    }
    this.toVoice({ op: "say", chunk: c.id, text: c.text });
  }

  /** 工作进程配出的音频：那一段头一回来，先告诉前端是哪一段 */
  private voiced(chunk: number, pcm: Buffer): void {
    if (this.ended || this.dropped.has(chunk)) return;
    if (this.topping && chunk === this.topping.id) { this.topping.parts.push(Buffer.from(pcm)); return; }   // 补配的：只存，不放给他听
    if (chunk > this.cancelledAbove) return;
    this.audioEnd = Math.max(this.audioEnd, this.d.now()) + pcm.length / BYTES_PER_MS;
    if (this.capture && chunk === this.opener?.id) this.capture.push(Buffer.from(pcm));
    if (chunk !== this.announced) {
      if (this.announced < 0 || !this.said.length) this.d.client.sendJson({ type: "bot_start" });
      this.announced = chunk;
      const text = this.texts.get(chunk) ?? "";
      this.said.push(text);
      this.d.client.sendJson({ type: "bot_chunk", chunk, text });
      if (this.turnT.audioAt === undefined) { this.turnT.audioAt = this.d.now(); this.turnT.firstChunk = chunk; }
      this.lostTwice = false;
    }
    this.d.client.sendAudio(pcm);
  }

  /** 这一轮说完了（最后一段配完）：告诉前端；它挂了电话的，这就挂；不然问一次回报 */
  private botEnd(): void {
    if (this.turnLog) {
      const t = this.turnT;
      this.d.log.info("voice turn", {
        ...(t.kind ? { kind: t.kind } : {}), ...this.turnLog, ...(t.endAt !== undefined && t.sttAt !== undefined ? { sttMs: t.sttAt - t.endAt } : {}),
        ...(t.sttAt !== undefined && t.chunkAt !== undefined ? { firstChunkMs: t.chunkAt - t.sttAt } : {}),
        ...(t.chunkAt !== undefined && t.audioAt !== undefined ? { ttsMs: t.audioAt - t.chunkAt } : {}),
        ...(t.endAt !== undefined && t.audioAt !== undefined ? { firstAudioMs: t.audioAt - t.endAt } : {}),
        ...(t.early !== undefined ? { sttEarly: t.early } : {}), ...(t.src !== undefined ? { sttSrc: t.src, sttWorkerMs: t.workerMs } : {}),
        ...(t.stopMs !== undefined ? { stopMs: t.stopMs } : {}), ...(t.earMs !== undefined ? { earMs: t.earMs } : {}),
        ...(this.ttsLost && !this.said.length ? { voiceLost: true } : {}),
      });
      this.turnLog = null;
    }
    const lost = this.ttsLost && !this.said.length;   // nothing of this turn reached him
    this.ttsLost = false;
    if (this.speaking) {
      this.speaking = false;
      this.d.worker.send({ op: "speaking", on: false });
    }
    if (this.said.length) this.d.client.sendJson({ type: "bot_end", said: joinSaid(this.said) });
    this.lastLine = joinSaid(this.said);   // #0160: what he last heard of her decides how long the quiet is before she carries on
    this.said = [];
    this.lastChunk = -1;
    if (this.bye) { this.byeLater(++this.byeGen); return; }
    if (lost) { void this.voiceLost(); return; }
    this.armSilence();
    this.armTopUp();
    void this.poll();
  }

  /** #0165: her goodbye has played: hung up BYE_GRACE_MS later; while he is making a sound it waits; if his words come (heard) it is taken back */
  private byeLater(gen: number, ms = BYE_GRACE_MS): void {
    this.d.later(() => {
      if (this.ended || !this.bye || gen !== this.byeGen) return;
      if (this.userSpeaking || this.d.now() - this.voiceAt < BYE_QUIET_MS) { this.byeLater(gen, BYE_QUIET_MS); return; }   // he is, or was a moment ago, making a sound
      void this.hangup("bye");
    }, ms);
  }

  /** The voice service said nothing of a turn: one short line; lost as well, the call is hung up rather than left silent */
  private async voiceLost(): Promise<void> {
    if (this.lostTwice) { void this.hangup("voice"); return; }
    this.lostTwice = true;
    this.begin("voiceLost");
    const r = await this.d.line.voiceLost({ onChunk: (c) => this.chunk(c), ...(this.d.test ? { test: true } : {}) });
    if (r) this.after(r, false); else this.thinking = false;
  }

  /** 插嘴：电话线截到播到的那一段，工作进程、前端都清掉没播的 */
  /** 交给配音的（说到哪、每一段、这一轮说完了）：压着的时候先存着（#0099 第 10 步） */
  private toVoice(op: Record<string, unknown>): void {
    if (op.op === "say" && typeof op.text === "string") {   // #0152: the voice is given her words without the emoji (the page and central keep them)
      const said = speakable(op.text);
      if (!said) { this.doneUpTo = Math.max(this.doneUpTo, Number(op.chunk)); return; }   // only emoji: nothing to voice, and the turn does not wait for it
      if (said !== op.text) op = { ...op, text: said };
    }
    if (this.turnT.kind === "greet") this.turnOps.push(op);
    if (this.hold) this.hold.ops.push(op);
    else this.d.worker.send(op);
  }

  private heardAny = false;
  /** The worker said this turn's voice failed (nothing of it voiced) */
  private ttsLost = false;
  /** The short line for a lost turn was asked for and nothing has been voiced since: the next loss hangs up */
  private lostTwice = false;
  /** 他正在说（开口了，这次开口还没结束） */
  private userSpeaking = false;
  /** 都准备好了，可他正在说：等这次开口完了再看要不要开场 */
  private greetWaiting = false;

  /** 都准备好了：他没说过话、这会儿也没在说、她不在想不在说，就开场；他正在说就等他说完（review0099a r46：别压着他说） */
  private greetIfQuiet(): void {
    if (this.ended || this.heardAny || this.thinking || this.speaking) { this.greetWaiting = false; return; }
    if (this.userSpeaking) { this.greetWaiting = true; return; }
    void this.greet();
  }

  /** 她打出去的、等够了（#0134）：他还没说过话就开场；正好在问回报（每 pollMs 一次那一下）就稍后再看 */
  private greetAfterWait(): void {
    if (this.ended || this.heardAny) return;
    if (this.thinking && !this.speaking) { this.d.later(() => this.greetAfterWait(), 300); return; }
    this.greetIfQuiet();
  }

  /** 开场：她先说一两句 */
  private async greet(): Promise<void> {
    this.begin("greet");
    this.d.log.info("voice greet", {});
    const r = await this.d.line.greet({ onChunk: (c) => this.chunk(c), ...(this.d.test ? { test: true } : {}) }, this.openerText);
    if (r) this.after(r, false); else this.thinking = false;
  }

  /** 开场那一句招呼：轮到的一句、它的号（跟她说的每一段同一条线上数）、配好的音（#0119） */
  private opener: { text: string; id: number; pcm: Buffer | null } | null = null;
  /** 招呼真放出去（或交给配音）了的那一句：电话线的开场接在它后面，不重复 */
  private openerText: string | undefined;
  /** 她打出去的、招呼由工作进程配的：配完放完了，从这儿起等他（#0135） */
  private openerOver: (() => void) | null = null;
  /** 交给工作进程的上行音频，一共多少毫秒：工作进程那头的麦克风时钟（#0135 echo_ref） */
  private inMs = 0;
  /** 招呼正在由工作进程配：配出来的音攒在这里，配完存下来 */
  private capture: Buffer[] | null = null;
  /** 她的音频在前端大约放到哪个时刻（毫秒）：沉默从这以后算 */
  private audioEnd = 0;
  private silenceGen = 0;
  private nudges = 0;
  /** What he last heard of her (a whole turn's pieces): a line that hands him the floor waits FLOOR_QUIET_MS (#0160) */
  private lastLine = "";

  /** 接通：选一句招呼；有配好的音，这就发给前端（电话线开起来以后记成她说过的） */
  private pickOpener(prepared: Promise<void>): void {
    const g = this.d.greetCache;
    if (!g) return;
    const pick = this.d.waitFirstMs !== undefined ? g.next({ out: true }) : g.next();
    this.opener = { text: pick.text, id: this.d.line.reserveChunk(), pcm: pick.pcm };
    if (!pick.pcm) return;
    const { text, id } = this.opener;
    this.texts.set(id, text);
    this.announced = id;
    this.d.client.sendJson({ type: "bot_start" });
    this.d.client.sendJson({ type: "bot_chunk", chunk: id, text });
    this.d.client.sendAudio(pick.pcm);
    this.d.client.sendJson({ type: "bot_end", said: text });
    // 电话上：这段声音工作进程不知道（不是它配的），告诉它在麦克风的第几毫秒放的，这段的回声别当成他的话（#0135）
    if (this.d.phone) this.d.worker.send({ op: "echo_ref", text, atMs: Math.round(this.inMs), ms: Math.round(pick.pcm.length / BYTES_PER_MS) });
    this.audioEnd = this.d.now() + pick.pcm.length / BYTES_PER_MS;
    this.openerText = text;
    this.d.log.info("voice opener", { kept: true });
    void prepared.then(() => { if (!this.ended) void this.d.line.opener(text, id); });
  }

  /** 工作进程载好了、这句招呼还没配过：马上配（不等模型），配完存下来；他已经先开口了就不配 */
  private voiceOpener(prepared: Promise<void>): void {
    const o = this.opener;
    if (!o || o.pcm || this.heardAny || this.openerText !== undefined) return;
    this.openerText = o.text;
    this.texts.set(o.id, o.text);
    this.capture = [];
    this.toVoice({ op: "say", chunk: o.id, text: o.text });
    this.toVoice({ op: "say_end" });
    this.d.log.info("voice opener", { kept: false });
    void prepared.then(() => { if (!this.ended) void this.d.line.opener(o.text, o.id); });
  }

  /** 招呼配完了：存音，告诉前端这一段说完 */
  private keepOpener(): void {
    const o = this.opener, parts = this.capture;
    this.capture = null;
    if (!o || !parts) return;
    const pcm = Buffer.concat(parts);
    if (this.tooShort(o.text, pcm)) this.d.log.warn("voice opener: its voice too short for its words, not kept", { bytes: pcm.length });
    else this.d.greetCache?.save(o.text, pcm);
    this.d.client.sendJson({ type: "bot_end", said: o.text });
    this.openerOver?.();
    this.openerOver = null;
  }

  /** 正在配的招呼（开场的、补配的）被他开口、插嘴打断了：配出来的是半句，不存 */
  private dropVoicing(): void {
    // 它迟到的音频还会来：按号记下，voiced() 里直接丢，不当成她的话放给他听
    if (this.capture && this.opener) this.dropped.add(this.opener.id);
    if (this.topping) this.dropped.add(this.topping.id);
    // 她打出去的、在等这句招呼放完：它没了，从现在起等他（#0135：不然一次没字的开口就让她再也不开场）
    if (this.capture && this.openerOver) { this.openerOver(); this.openerOver = null; }
    this.capture = null;
    this.topping = null;
  }
  private readonly dropped = new Set<number>();

  /** 配出来的音太短，装不下这句话（每个字至少 60 毫秒）：多半被掐了半截，不存 */
  private tooShort(text: string, pcm: Buffer): boolean {
    return pcm.length < Array.from(text).length * 60 * BYTES_PER_MS;
  }

  /** 正在补配的一句招呼（只存不放）、这一通试过的、出过错就不再试 */
  private topping: { id: number; text: string; parts: Buffer[] } | null = null;
  private readonly topTried = new Set<string>();
  private topFailed = false;

  /** 一轮说完以后安排一次补配：缓存里还有没存过音的招呼，就趁这通电话静下来、用这通已有的工作进程配好存下，下一通起四句都是现成的 */
  private armTopUp(): void {
    if (!this.d.greet || !this.d.greetCache?.missing || this.topFailed || this.ended) return;
    this.d.later(() => this.topUp(), TOPUP_QUIET_MS);
  }

  private topUp(): void {
    const g = this.d.greetCache;
    if (this.ended || this.topFailed || !g?.missing || this.topping || this.capture) return;
    if (this.thinking && !this.speaking) { this.d.later(() => this.topUp(), 500); return; }   // 多半只是每 pollMs 一次问回报的那一下
    if (this.thinking || this.speaking || this.userSpeaking || this.hold || this.retry || this.greetWaiting) return;   // 说完、静下来时会再排
    const text = g.missing().find((t) => !this.topTried.has(t));
    if (!text) return;
    this.topTried.add(text);
    this.topping = { id: this.d.line.reserveChunk(), text, parts: [] };
    this.d.log.info("voice top-up", {});
    this.toVoice({ op: "say", chunk: this.topping.id, text });
    this.toVoice({ op: "say_end" });
  }

  private keepTopUp(): void {
    const t = this.topping;
    this.topping = null;
    if (!t) return;
    const pcm = Buffer.concat(t.parts);
    if (this.tooShort(t.text, pcm)) this.d.log.warn("voice top-up: a line's voice too short for its words, not kept", { bytes: pcm.length });
    else this.d.greetCache?.save(t.text, pcm);
    this.armTopUp();   // 一次只配一句：存好了，静下来再配下一句
  }

  /** 安排一次沉默检查：她的音频放完以后再静 silenceMs；中间他出声、她开口、他说了话，这一次就作废（序号变了） */
  private armSilence(): void {
    const ms = this.d.silenceMs && handsOver(this.lastLine) ? Math.max(this.d.silenceMs, FLOOR_QUIET_MS) : this.d.silenceMs;
    if (!ms || this.ended) return;
    const gen = ++this.silenceGen;
    this.d.later(() => this.silent(gen), Math.max(0, this.audioEnd - this.d.now()) + ms);
  }

  /** 静够了：他没在说、她没在说没在想、没压着回答，也没连着接满，她自己接着往下说 */
  private silent(gen: number): void {
    if (this.ended || gen !== this.silenceGen) return;
    // 在想：多半只是每 pollMs 一次问回报的那一下（没有回报就马上放下）；真在答，答完说完会重新排，这一次的序号就作废了
    if (this.thinking && !this.speaking) { this.d.later(() => this.silent(gen), 300); return; }
    if (this.thinking || this.speaking || this.hold || this.retry || this.userSpeaking || this.greetWaiting || this.nudges >= MAX_NUDGES || this.bye) return;   // #0165: not in the goodbye's grace
    if (this.d.waitFirstMs !== undefined && !this.heardAny) return;   // 她打出去的：他还没说过话，不自己接着说（#0134）
    this.nudges += 1;
    void this.nudge();
  }

  private async nudge(): Promise<void> {
    this.begin("nudge");
    this.d.log.info("voice nudge", { n: this.nudges });
    const r = await this.d.line.nudge({ onChunk: (c) => this.chunk(c), ...(this.d.test ? { test: true } : {}) });
    if (r) this.after(r, false); else this.thinking = false;
  }

  /** 撤回的那一轮重新答（他「开口」完了一直没字） */
  private async answerAgain(): Promise<void> {
    if (this.thinking || this.speaking) return;   // 已经在答别的了
    this.begin("again");
    this.d.log.info("voice answer again", {});
    const r = await this.d.line.again({ onChunk: (c) => this.chunk(c), ...(this.d.test ? { test: true } : {}) });
    if (r) this.after(r, false); else this.thinking = false;
  }

  /** 他「开口」完了一直没字：压着的照原样交给配音 */
  private release(settled = false): void {
    const h = this.hold;
    if (!h) return;
    if (h.settling && !settled) return;   // #0157: cleared, still waiting for the worker: only the settle timer lets the pieces go
    // #0157: the worker's interrupt (Fish drops the connection and reconnects, ~700 ms) has no receipt to wait for: clear, wait, then hand the pieces
    // again (a say that goes in before the interrupt is done is lost); what comes meanwhile stays in the hold
    if (h.clearFirst) {
      h.clearFirst = false;
      h.settling = true;
      this.d.worker.send({ op: "clear" });
      this.d.later(() => { if (this.hold === h && !this.ended) { h.settling = false; this.release(true); } }, CLEAR_SETTLE_MS);
      return;
    }
    this.hold = null;
    this.d.log.info("voice hold: released", { ops: h.ops.length });
    this.d.line.holding(false);   // 压着时说完的那句这时才记成「说了」
    for (const op of h.ops) this.d.worker.send(op);
  }

  private interrupt(hushMs?: number): void {
    this.hold = null;
    this.dropVoicing();
    const said = this.d.line.interrupt(this.played);
    this.cancelledAbove = this.played;
    this.d.worker.send({ op: "clear" });
    this.d.client.sendJson({ type: "clear" });
    this.d.client.sendJson({ type: "interrupted", said });
    this.speaking = false;
    this.d.worker.send({ op: "speaking", on: false });
    this.said = [];
    this.lastChunk = -1;
    this.lastLine = said ?? "";   // #0160: what he heard of her is what was played, not the line before
    this.d.log.info("voice barge-in", { playedUpTo: this.played, ...(hushMs !== undefined ? { hushMs } : {}), ...words(this.d.line.logWords(), said, 40) });
  }

  /**
   * 挂断（只一次）：这一轮马上算完、内核打断；工作进程退出和电话线挂上同时做，前端马上告诉。
   * 不先等电话线：它排在还没回完的那一轮后面（review0099a 2b 的 W6：关机卡住、工作进程不退）
   */
  async hangup(why: string): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    this.hold = null;   // 压着的配音不放了
    this.d.line.cutTurn(this.played);
    this.d.client.sendJson({ type: "hangup", why });
    this.d.client.close(1000);
    await Promise.all([this.d.worker.close(), this.d.line.hangup(why)]);
    this.d.log.info("voice call end", { why });
  }
}

/** 前端字幕用：段和段之间不是标点收尾的留个空格 */
function joinSaid(texts: string[]): string {
  return texts.reduce((out, t) => (!out ? t : /[\p{P}]$/u.test(out) ? out + t : `${out} ${t}`), "");
}
