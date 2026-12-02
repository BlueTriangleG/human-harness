// 语音工作进程（#0099 第 2 步，第 5 步换成 Pipecat 管线）：听写、断句、插嘴、配音都在 Python 里，来电才起，挂断就退——
// whisper 占的一两个 G 内存跟着进程一起还回去。这里是 hhd 这一头：起进程、收发帧（frames.ts）、退。
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger } from "../log.ts";
import type { VoiceCfg } from "../config.ts";
import { B } from "../lang/index.ts";
import { FRAME, FrameReader, decodeAudioDown, encodeAudioUp, encodeJson } from "./frames.ts";

export type WorkerEvent =
  | { ev: "ready"; load_ms: number }
  /** 对方开口 / 说完（VAD） */
  /** end's stopMs: from his last sound (the VAD's stop less its silence) to his turn judged over */
  | { ev: "vad"; state: "start" | "end"; stopMs?: number }
  /** 岚在说话时，对方开口过了严门槛：插嘴。hushMs: from the VAD hearing him start to her audio hushed */
  | { ev: "barge"; hushMs?: number }
  /** early：用的是提前开跑那次听写（2d） */
  | { ev: "stt"; text: string; final: boolean; ms: number; early?: boolean; src?: "assemblyai" | "whisper" }
  /** AssemblyAI 一个会话的计费秒数（Termination 报的；断了没报就是开着的秒数，estimated） */
  | { ev: "asr_used"; seconds: number; estimated?: boolean }
  /**
   * 电话上（echoGuard）当成她自己的回声丢掉的一截（#0135）：why 是 short / overlap / no-cjk，chars 汉字数，overlap 跟她刚说的字重合几成，
   * afterMs 这一截开口时距她停下多少毫秒（负的 = 她还在说），final 是最终字（不是就是这一截第一回丢的 interim）
   */
  | { ev: "echo"; why: string; chars: number; overlap: number; afterMs: number; final: boolean }
  | { ev: "tts_first"; chunk: number; ms: number }
  | { ev: "tts_done"; chunk: number }
  | { ev: "error"; code: string; detail?: string };

export interface VoiceWorker {
  /** 模型载完 */
  readonly ready: Promise<{ load_ms: number }>;
  /** 进程退了（不管为什么） */
  readonly gone: Promise<void>;
  onEvent(fn: (e: WorkerEvent) => void): void;
  /** 配出来的音频（24 kHz PCM16），带它配的那一段的编号 */
  onAudio(fn: (chunk: number, pcm: Buffer) => void): void;
  /** 对方的声音（16 kHz PCM16） */
  audio(pcm: Buffer): void;
  /** say / clear / speaking / bye（计划 §3.2） */
  send(op: Record<string, unknown>): void;
  close(): Promise<void>;
}

/** 工作进程第一帧的配置（speech.voice 里那几样，加语言包里的叫停短词 stopWords，#0175）：Fish、AssemblyAI 的 key 只给文件路径，key 本身由它自己读 */
export function workerConfig(v: VoiceCfg): Record<string, unknown> {
  return { asr: v.asr, asrKeyFile: v.asrKeyFile, asrModel: v.asrModel, asrUrl: v.asrUrl, asrVoiceFocus: v.asrVoiceFocus, sttModel: v.sttModel, sttLanguage: v.sttLanguage, denoise: v.denoise, vadStop: v.vadStop, turnWait: v.turnWait, holdMax: v.holdMax, turnMax: v.turnMax, bargeWords: v.bargeWords, stopWords: B.forms.speech.stopWords.split("|"), fishKeyFile: v.fishKeyFile, fishVoice: v.fishVoice, fishModel: v.fishModel, fishLatency: v.fishLatency, fishOverrun: v.fishOverrun };
}

/** 代码里带的那份工作进程脚本 */
export const WORKER_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "voice_worker.py");

export interface SpawnOpts {
  python: string;
  script?: string;
  /** 第一帧发过去的配置：模型、嗓子、Fish key 文件、VAD 和插嘴门槛 */
  config: Record<string, unknown>;
  log: Pick<Logger, "info" | "warn">;
  /** 载模型最多等多久 */
  readyMs?: number;
  /** speech.logWords: its stderr goes into the log as it is (cut short); otherwise only its kinds and length */
  logWords?: boolean;
}

/**
 * What a stderr chunk is, without its words (the worker's own lines can carry a few of the call's): each line's kind, the
 * worker's by its first word (voice_worker: <kind> …), anything else by its level word
 */
const SEGMENT_RE = /^voice_worker: segment: ms=(\d+) p90_db=(-?[\d.]+) bot=(yes|no)$/gm;
/** #0137 (11-28 21:55, an outbound call nobody heard): who hushed her and with what in hand; audio that came and was not passed on; a turn nothing of which was voiced. Chunk numbers only, no words */
const BARGE_RE = /^voice_worker: barge: busy=(yes|no) bot=(yes|no) pieces=\[([\d,]*)\] chunk=(\S+) quiet=(yes|no)$/gm;
const DROPPED_RE = /^voice_worker: tts: dropped nochunk=(\d+) quiet=(\d+) chunk=(\S+) pieces=\[([\d,]*)\]$/gm;
const LOST_RE = /^voice_worker: tts: nothing voiced chunk=(\S+) pieces=\[([\d,]*)\] quiet=(yes|no)$/gm;
/** #0159: a transcript the barge-in threshold swallowed: which rule, how many words and characters, no words */
const SWALLOW_RE = /^voice_worker: swallowed: rule=(\S+) words=(\d+) chars=(\d+) need=(\d+)$/gm;
const stderrKinds = (s: string): string[] =>
  [...new Set(s.split("\n").filter((l) => l.trim()).map((l) => /^voice_worker: ([a-z]+)/.exec(l)?.[1] ?? /\b(Traceback|CRITICAL|ERROR|WARNING|INFO|DEBUG)\b/.exec(l)?.[1] ?? "other"))];

/** 起一个工作进程。退出（不管为什么）以后 ready 还没好就当失败 */
export function spawnWorker(o: SpawnOpts): VoiceWorker {
  const child = spawn(o.python, [o.script ?? WORKER_SCRIPT], { stdio: ["pipe", "pipe", "pipe"] });
  const reader = new FrameReader();
  let onEv: (e: WorkerEvent) => void = () => {};
  let onAu: (chunk: number, pcm: Buffer) => void = () => {};
  let readyOk: (v: { load_ms: number }) => void = () => {};
  let readyFail: (e: Error) => void = () => {};
  const ready = new Promise<{ load_ms: number }>((res, rej) => { readyOk = res; readyFail = rej; });
  ready.catch(() => {});
  const timer = setTimeout(() => readyFail(new Error("voice worker: not ready in time")), o.readyMs ?? 60_000);
  timer.unref();
  let exited = false;
  const gone = new Promise<void>((res) => child.on("exit", (code, signal) => {
    exited = true;
    clearTimeout(timer);
    readyFail(new Error(`voice worker exited (${code ?? signal})`));
    o.log.info("voice worker exited", { code, signal });
    res();
  }));
  // 进程已经退了还往里写：只记一笔（没有这个，管子断了的 EPIPE 会把整个 hhd 带下去，第一次端到端试打就是这样）
  child.stdin.on("error", (e) => { o.log.warn("voice worker: stdin closed", { error: e.message }); });
  child.on("error", (e) => { readyFail(e); o.log.warn("voice worker failed to start", { error: e.message }); });
  child.stdout.on("data", (data: Buffer) => {
    let frames;
    try { frames = reader.push(data); } catch (e) { o.log.warn("voice worker: bad stream", { error: String(e) }); child.kill("SIGKILL"); return; }
    for (const f of frames) {
      if (f.type === FRAME.audioDown) { const { chunk, pcm } = decodeAudioDown(f.payload); onAu(chunk, pcm); continue; }
      if (f.type !== FRAME.json) continue;
      let e: WorkerEvent;
      try { e = JSON.parse(f.payload.toString("utf8")) as WorkerEvent; } catch { continue; }
      if (e.ev === "ready") { clearTimeout(timer); readyOk({ load_ms: e.load_ms }); }
      onEv(e);
    }
  });
  // its stderr goes only to the log (no audio, never a key); the words in it, cut short, only with speech.logWords on
  child.stderr.on("data", (d: Buffer) => {
    const s = d.toString("utf8");
    o.log.info("voice worker says", o.logWords ? { text: s.slice(0, 300) } : { kinds: stderrKinds(s), chars: s.length });
    // 每截话多长、多响、她当时在不在说（#0135）：没有字，不管 logWords 都记（下一通出事时看是回声还是他）
    for (const m of s.matchAll(SWALLOW_RE)) o.log.info("voice swallowed", { rule: m[1], words: Number(m[2]), chars: Number(m[3]), need: Number(m[4]) });
    // #0159: an ERROR line (07:24:41 on 12-01 could not be read). With speech.logWords off only who (the processor) and what kind (the exception type) —
    // nothing after "error:"; with it on the "says" line above already carries the first 300 chars
    const err = o.logWords ? undefined : s.split("\n").find((l) => /\bERROR\b/.test(l));
    if (err) o.log.info("voice worker error", { processor: /\b([A-Za-z]\w*#\d+)/.exec(err)?.[1] ?? /\b([a-z_]+(?:\.[a-z_0-9]+)+)\b/.exec(err)?.[1] ?? null, errorType: /\b([A-Z]\w*(?:Error|Exception))\b/.exec(err)?.[1] ?? null });
    for (const m of s.matchAll(SEGMENT_RE)) o.log.info("voice segment", { ms: Number(m[1]), p90Db: Number(m[2]), bot: m[3] });
    for (const m of s.matchAll(BARGE_RE)) o.log.info("voice worker hush", { busy: m[1], bot: m[2], pieces: m[3], chunk: m[4], quiet: m[5] });
    for (const m of s.matchAll(DROPPED_RE)) o.log.info("voice tts dropped", { noChunk: Number(m[1]), quiet: Number(m[2]), chunk: m[3], pieces: m[4] });
    for (const m of s.matchAll(LOST_RE)) o.log.info("voice tts lost", { chunk: m[1], pieces: m[2], quiet: m[3] });
  });
  const write = (b: Buffer) => { if (!exited && child.stdin.writable) child.stdin.write(b); };
  write(encodeJson({ op: "config", ...o.config }));
  return {
    ready, gone,
    onEvent: (fn) => { onEv = fn; },
    onAudio: (fn) => { onAu = fn; },
    audio: (pcm) => write(encodeAudioUp(pcm)),
    send: (op) => write(encodeJson(op)),
    close: async () => {
      if (exited) return;
      write(encodeJson({ op: "bye" }));
      child.stdin.end();
      const kill = setTimeout(() => { if (!exited) child.kill("SIGKILL"); }, 3_000);
      await gone;
      clearTimeout(kill);
    },
  };
}
