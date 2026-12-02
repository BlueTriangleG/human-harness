// 直连 Messages API 的内核（#0099 电话那一路）：不经 Claude Code，少一层进程、能流式、首字快。
// 跟 SDK 驱动报一样的事件（say / act / result / turn-end），Region 和 Brain 不用认两种内核；另外边出字边报 say-part。
// - 一个会话 = 一通电话：消息记在内存里，每句接着往后发；HH 前缀（systemAppend）打一个缓存断点，最新一条 user 消息再打一个（按句往后滑）
// - 工具：handler 在 HH 进程里跑，前后走同样的钩子；noFollowUp 里的（递活、挂电话）跑完这一轮就结束、不再调一次，
//   结果放进下一句的开头（省掉一次调用的等待）；别的（翻记忆）接着调，拿结果说话；一轮最多 maxCalls 次调用，最后一次不给调工具，一定开口
// - 一轮里出了任何岔子（API 报错、被拒、空回、钩子或事件回调抛错、工具输入被截断、被打断），历史整段退回这一轮开始前，
//   上一轮留给这一轮的工具结果放回去：发出去的历史永远是 API 收的样子，不靠它合并连着的两条 user、也不留没回的 tool_use（review0099a 1、2）
// - 关掉、打断是会话级的：每次调用前、每个工具前后都看一眼，关掉以后不再调、不再报事件（review0099a 3）
// - 花的是 API 的钱，不是订阅额度；key 每次请求现取（SDK 收一个函数），不存在会话上、不打印、不进日志、不进错误
import { randomUUID } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { KernelDriver, KernelSession, KernelEvent, SessionSpec, ToolDef, TurnTotal, FirstCall, TurnTiming } from "./types.ts";

export type ThinkingMode = "off" | "adaptive";

/** 用到的那一点 SDK：stream() 返回能逐个事件读、最后拿整条消息的流（真 SDK 的 MessageStream 就是这样） */
export interface FastStream extends AsyncIterable<Anthropic.MessageStreamEvent> { finalMessage(): Promise<Anthropic.Message> }
export interface FastClient {
  messages: {
    stream(body: Anthropic.MessageStreamParams, opts?: { signal?: AbortSignal }): FastStream;
    /** 不流式的一次（预热用：max_tokens 0 不能跟流式一起） */
    create?(body: Anthropic.MessageCreateParamsNonStreaming): Promise<{ usage: Anthropic.Usage }>;
  };
}

export interface FastOptions {
  /** 每轮、每次请求现取；没有就这一轮不调、报 no-key */
  apiKey: () => string | null;
  thinking: () => ThinkingMode;
  /** 跑完就结束这一轮的工具 */
  noFollowUp?: readonly string[];
  maxTokens?: number;
  /** #0157: said instead when the token cap cuts a tool call off (nothing is run); without it that turn fails with "max_tokens" */
  truncatedLine?: string;
  maxCalls?: number;
  /** 测试换掉它；不给就用官方 SDK（defaultClient） */
  client?: () => FastClient;
  /** 官方 SDK 连哪（测试用本机的假服务）；不给就是默认的 */
  baseURL?: string;
  /**
   * 一轮被退回时，这一轮里 handler 真跑过的工具（递活这种退不回去的；钩子拦下、参数不对的没跑，不算）：返回一句话，接在下一句前面，免得模型再做一遍；
   * 不给、返回 undefined 就不接
   */
  rolledBack?: (done: Array<{ name: string; input: unknown; result: string; isError: boolean }>) => string | undefined;
  now?: () => number;
}

/** 官方 SDK 的 client：key 给的是函数，每次请求才取，client 身上不留 key 的字符串 */
export function defaultClient(apiKey: () => string | null, baseURL?: string): FastClient {
  return new Anthropic({ apiKey: async () => apiKey() ?? "", maxRetries: 1, ...(baseURL ? { baseURL } : {}) }) as unknown as FastClient;
}

/** 关思考：Haiku 和别的是 disabled；Sonnet 5.5 不收 disabled，关思考要用 between_tools */
export function thinkingFor(model: string, mode: ThinkingMode): Anthropic.ThinkingConfigParam {
  if (mode === "adaptive") return { type: "adaptive" };
  return /sonnet-5-5/i.test(model) ? { type: "between_tools" } : { type: "disabled" };
}

const EPHEMERAL = { type: "ephemeral" } as const;

function toTool(def: ToolDef): Anthropic.Tool {
  const { $schema: _drop, ...schema } = z.toJSONSchema(z.object(def.shape)) as Record<string, unknown>;
  return { name: def.name, description: def.description, input_schema: schema as Anthropic.Tool.InputSchema };
}

/** 这一轮没走完的原因：抛出来，turn 里统一退回历史 */
class TurnStop extends Error {
  readonly why: { ok: boolean; error?: string; refused?: string; stopped?: boolean; quiet?: boolean };
  constructor(why: TurnStop["why"]) { super(why.error ?? "stop"); this.why = why; }
}

const ZERO = (): TurnTotal => ({ calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });

class FastSession implements KernelSession {
  readonly id: string;
  readonly sessionId = null;
  dead = false;
  private readonly spec: SessionSpec;
  private readonly o: FastOptions;
  private readonly now: () => number;
  private readonly tools: Anthropic.Tool[];
  private client: FastClient | null = null;
  private history: Anthropic.MessageParam[] = [];
  /** 上一轮跑完就结束的工具的结果：放进下一句的开头 */
  private pending: Anthropic.ToolResultBlockParam[] = [];
  /** 被退回的那一轮的话（他说的那句、已经递出去的活）：接在下一句前面，不丢（被拒的那句不接，接了还会被拒；之前接下来的照留） */
  private carry: string[] = [];
  private queue: string[] = [];
  private running = false;
  /** 这一轮被打断了（下一轮开始时清掉） */
  private cut = false;
  private abort: AbortController | null = null;

  constructor(spec: SessionSpec, o: FastOptions) {
    this.id = spec.id;
    this.spec = spec;
    this.o = o;
    this.now = o.now ?? Date.now;
    this.tools = spec.tools.map(toTool);
  }

  get busy(): boolean { return this.running; }

  send(text: string): string {
    const id = randomUUID();
    if (this.dead) return id;
    this.queue.push(text);
    if (!this.running) { this.running = true; void this.drain(); }
    return id;
  }

  private async drain(): Promise<void> {
    try {
      while (this.queue.length && !this.dead) await this.turn(this.queue.shift()!);
    } finally { this.running = false; }
  }

  async interrupt(): Promise<void> {
    if (!this.running) return;
    this.cut = true;
    this.abort?.abort();
  }

  async close(): Promise<void> {
    this.dead = true;
    this.queue = [];
    this.abort?.abort();
  }

  /** 每次请求都一样的那几样：模型、思考、系统提示（前缀一块；有 systemTail 再一块，各自一个缓存断点）、工具 */
  private shape(model = this.spec.model): Pick<Anthropic.MessageStreamParams, "model" | "thinking" | "system" | "tools"> {
    const system = [this.spec.systemAppend, this.spec.systemTail].filter((t): t is string => Boolean(t)).map((text) => ({ type: "text" as const, text, cache_control: EPHEMERAL }));
    return {
      model, thinking: thinkingFor(model, this.o.thinking()),
      ...(system.length ? { system } : {}),
      ...(this.tools.length ? { tools: this.tools } : {}),
    };
  }

  async warm(): Promise<{ input: number; cacheRead: number; cacheWrite: number; output: number } | null> {
    if (this.dead || !this.o.apiKey()) return null;
    try {
      this.client ??= this.o.client ? this.o.client() : defaultClient(this.o.apiKey, this.o.baseURL);
      if (!this.client.messages.create) return null;
      // 只读不写历史：一条占位的 user 消息（不打断点），前面的系统提示和工具跟下一轮一模一样
      const r = await this.client.messages.create({ ...this.shape(), max_tokens: 0, messages: [{ role: "user", content: "." }] } as Anthropic.MessageCreateParamsNonStreaming);
      const u = r.usage;
      return { input: u.input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, output: u.output_tokens ?? 0 };
    } catch (e) {
      this.spec.log?.("fast warm failed", { error: String(e).slice(0, 200) });
      return null;
    }
  }

  /** 关了、打断了：这一轮到此为止 */
  private check(): void {
    if (this.dead) throw new TurnStop({ ok: false, error: "closed", quiet: true });
    if (this.cut) throw new TurnStop({ ok: false, error: "interrupted" });
  }

  /** 缓存断点只留在最新一条 user 消息的最后一块上（最多 4 个断点；旧的挪走不影响已写的缓存） */
  private markTail(): void {
    for (const m of this.history) if (Array.isArray(m.content)) for (const b of m.content) delete (b as { cache_control?: unknown }).cache_control;
    const last = this.history.at(-1);
    if (last?.role === "user" && Array.isArray(last.content) && last.content.length) Object.assign(last.content.at(-1)!, { cache_control: EPHEMERAL });
  }

  private async turn(text: string): Promise<void> {
    const ev = (e: KernelEvent) => { if (!this.dead) this.spec.onEvent(e); };
    const t0 = this.now();
    const total = ZERO();
    const byModel = new Map<string, TurnTotal>();
    let first: FirstCall | undefined;
    let last = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
    let firstTextMs: number | undefined;
    let firstBlockMs: number | undefined;
    const end = (extra: { ok: boolean; error?: string; refused?: string; stopped?: boolean }) => {
      const timing: TurnTiming = { ms: this.now() - t0, ...(firstTextMs !== undefined ? { firstTextMs } : {}), ...(firstBlockMs !== undefined ? { firstBlockMs } : {}) };
      ev({
        type: "turn-end", ...extra, timing,
        usage: { contextTokens: last.input + last.cacheRead + last.cacheWrite, cacheRead: last.cacheRead, cacheWrite: last.cacheWrite, output: last.output },
        ...(total.calls ? { total: { ...total } } : {}), ...(first ? { first } : {}),
        ...(byModel.size ? { byModel: [...byModel].map(([m, t]) => ({ model: m, total: { ...t } })) } : {}),
      });
    };
    this.cut = false;
    // 这一轮开始前的样子：出了岔子就退回这里
    const base = this.history.length;
    const pendingBefore = this.pending;
    const lines = [...this.carry, text];
    const done: Array<{ name: string; input: unknown; result: string; isError: boolean }> = [];
    let finished = false;
    let model = this.spec.model;
    let fellBack = false;
    const maxCalls = this.o.maxCalls ?? 3;
    /** 这次调用已经报出来的用量（message_start、message_delta）：被打断、出错时拿它记上 */
    let seen: typeof last | null = null;
    const count = (u: typeof last) => {
      last = u;
      first ??= { input: u.input, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite };
      total.calls += 1; total.input += u.input; total.cacheRead += u.cacheRead; total.cacheWrite += u.cacheWrite; total.output += u.output;
    };
    try {
      if (!this.o.apiKey()) throw new TurnStop({ ok: false, error: "no-key" });
      this.client ??= this.o.client ? this.o.client() : defaultClient(this.o.apiKey, this.o.baseURL);
      this.history.push({ role: "user", content: [...this.pending, ...lines.map((t) => ({ type: "text" as const, text: t }))] });
      this.pending = [];
      this.carry = [];
      for (;;) {
        this.check();
        this.markTail();
        const n = total.calls + 1;
        const body: Anthropic.MessageStreamParams = {
          ...this.shape(model), max_tokens: this.o.maxTokens ?? 4096,
          // 退路模型顶替：同样关着想（主人 11-21：快脑一律不开思考），后面加一条只给这一次的提醒，不进历史
          messages: fellBack && this.spec.fallbackNote ? [...this.history, { role: "system", content: this.spec.fallbackNote } as unknown as Anthropic.MessageParam] : this.history,
          ...(this.tools.length && n >= maxCalls ? { tool_choice: { type: "none" } } : {}),   // 最后一次：一定开口
        };
        const c0 = this.now();
        const voicedAt = this.spec.hooks.spokenCount?.();   // 这次调用开始时已经说出去几段
        let callText: number | undefined;
        let callStart: number | undefined;   // 回话开始（message_start）：之前是发请求、排队，之后是出字（#0099 第 11 步，首字 4 s 拆不开）
        this.abort = new AbortController();
        const stream = this.client.messages.stream(body, { signal: this.abort.signal });
        seen = null;
        for await (const e of stream) {
          if (e.type === "message_start") {
            callStart ??= this.now() - c0;
            const u = e.message.usage;
            seen = { input: u.input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, output: u.output_tokens ?? 0 };
          }
          if (e.type === "message_delta" && seen) seen = { ...seen, output: e.usage.output_tokens ?? seen.output };
          if (e.type === "content_block_start" && firstBlockMs === undefined) firstBlockMs = this.now() - t0;
          if (e.type === "content_block_delta" && e.delta.type === "text_delta") {
            if (firstTextMs === undefined) firstTextMs = this.now() - t0;
            callText ??= this.now() - c0;
            if (e.delta.text) ev({ type: "say-part", text: e.delta.text });   // 边出边报：电话那一路拿去边配音
          }
        }
        const msg = await stream.finalMessage();
        const u = msg.usage;
        seen = null;
        const used = { input: u.input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, output: u.output_tokens ?? 0 };
        count(used);
        const mt = byModel.get(model) ?? ZERO();
        mt.calls += 1; mt.input += used.input; mt.cacheRead += used.cacheRead; mt.cacheWrite += used.cacheWrite; mt.output += used.output;
        byModel.set(model, mt);
        this.spec.log?.("fast call", { n, model, ...last, stop: msg.stop_reason, ms: this.now() - c0, ...(callStart !== undefined ? { startMs: callStart } : {}), ...(callText !== undefined ? { firstTextMs: callText } : {}) });
        this.check();
        if (msg.stop_reason === "refusal") {
          const category = msg.stop_details?.category ?? "unknown";
          // 拒了、这次还一个字没出：同样的历史、同样的系统提示，换退路模型再问一次（#0099 第 3 步：电话里 Sonnet 会拒）。出过字的不再问：说出去的收不回来
          // 这一次调用在电话里真说出去了没有（hooks.spokenCount；不设就看这次出没出过字）：说出去了不再问；出了字但还压着的，作废（say-reset）
          const said = voicedAt !== undefined ? this.spec.hooks.spokenCount!() > voicedAt : callText !== undefined;   // 只看这一次调用
          if (!fellBack && this.spec.fallbackModel && !said) {
            if (callText !== undefined) ev({ type: "say-reset" });
            this.spec.log?.("fast refusal fallback", { n, from: model, to: this.spec.fallbackModel, category, held: callText !== undefined });
            model = this.spec.fallbackModel;
            fellBack = true;
            continue;
          }
          throw new TurnStop({ ok: false, error: "refusal", refused: category, stopped: true });
        }
        if (!msg.content.length) throw new TurnStop({ ok: true });   // 空回：这一轮什么都没有，不算失败
        const uses = msg.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
        const cut = msg.stop_reason === "max_tokens";
        if (cut) this.spec.log?.("fast truncated", { n, tools: uses.length, output: used.output });
        if (cut && uses.length) {
          // 工具输入可能被截断了：不跑。有固定的一句就说它（#0157：不能沉默），这一轮算说完；没有就照旧失败
          const line = this.o.truncatedLine;
          if (!line) throw new TurnStop({ ok: false, error: "max_tokens" });
          const kept = msg.content.filter((b): b is Anthropic.TextBlock => b.type === "text");
          const before = kept.map((b) => b.text).join("");
          const said = (before.trim() && !"。！？!?，,.;；".includes(before.trimEnd().slice(-1)) ? "，" : "") + line;
          this.history.push({ role: "assistant", content: [...kept, { type: "text", text: said }] as Anthropic.ContentBlockParam[] });
          ev({ type: "say-part", text: said });
          ev({ type: "say", text: before + said });
          finished = true; end({ ok: true, error: "truncated" });
          return;
        }
        this.history.push({ role: "assistant", content: msg.content as Anthropic.ContentBlockParam[] });
        const says: string[] = [];
        for (const b of msg.content) {
          if (b.type === "thinking" && b.thinking.trim()) ev({ type: "think", text: b.thinking });
          else if (b.type === "text" && b.text.trim()) says.push(b.text);
        }
        if (says.length) ev({ type: "say", text: says.join("") });
        if (!uses.length) { finished = true; end(cut ? { ok: true, error: "truncated" } : { ok: true }); return; }   // 截断的纯文本：电话那头念到最后一个完整分句（句号或逗号）为止，丢掉后面被截的字（line.ts finishStream）
        const results: Anthropic.ToolResultBlockParam[] = [];
        for (const use of uses) {
          this.check();
          ev({ type: "act", tool: use.name, input: use.input, id: use.id });
          const r = await this.runTool(use);
          if (r.ran) done.push({ name: use.name, input: use.input, result: r.text, isError: r.isError });
          this.check();
          const extra = this.spec.hooks.afterTool();
          const content = extra ? `${r.text}\n\n${extra}` : r.text;
          results.push({ type: "tool_result", tool_use_id: use.id, content, ...(r.isError ? { is_error: true } : {}) });
          ev({ type: "result", tool: use.id, text: r.text, isError: r.isError });
        }
        if (uses.every((x) => this.o.noFollowUp?.includes(x.name)) || total.calls >= maxCalls) { this.pending = results; finished = true; end({ ok: true }); return; }
        this.history.push({ role: "user", content: results });
      }
    } catch (e) {
      if (finished) return;   // 这一轮成了，是报结束的回调抛的：不退回、不再报一次
      // 退回这一轮开始前；被打断、出错的那次调用已经报出来的用量也记上；他的话和已经递出去的活接在下一句前面
      this.history.length = base;
      this.pending = pendingBefore;
      if (seen) count(seen);
      const refused = e instanceof TurnStop && e.why.refused !== undefined;
      let note: string | undefined;
      try { note = done.length ? this.o.rolledBack?.(done) : undefined; } catch { /* 那句话没写成：照样收尾 */ }
      this.carry = capCarry([...(refused ? lines.slice(0, -1) : lines), ...(note ? [note] : [])]);
      const why = e instanceof TurnStop ? e.why
        : this.dead ? { ok: false, error: "closed", quiet: true }
        : this.cut ? { ok: false, error: "interrupted" }
        : { ok: false, error: e instanceof Anthropic.APIError ? `api_error:${e.status ?? "?"}` : "error" };   // 不带 SDK 的原话：只记种类和状态码
      if ("quiet" in why && why.quiet) return;
      const { quiet: _q, ...out } = why as TurnStop["why"];
      try { end(out); } catch { /* 收尾的回调又抛了：这一轮已经退回，不再管 */ }
    } finally { this.abort = null; }
  }

  /** ran：handler 真跑了（钩子拦下、参数不对的没跑） */
  private async runTool(use: Anthropic.ToolUseBlock): Promise<{ text: string; isError: boolean; ran: boolean }> {
    const deny = this.spec.hooks.beforeTool(use.name, use.input);
    if (deny) return { text: deny, isError: true, ran: false };
    const def = this.spec.tools.find((t) => t.name === use.name);
    if (!def) return { text: `unknown tool: ${use.name}`, isError: true, ran: false };
    const parsed = await z.object(def.shape).safeParseAsync(use.input);
    if (!parsed.success) return { text: `Input validation error: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`, isError: true, ran: false };
    try { return { text: await def.handler(parsed.data as Record<string, unknown>), isError: false, ran: true }; }
    catch (e) { return { text: e instanceof Error ? e.message : String(e), isError: true, ran: true }; }
  }
}

/** 接下去的话最多 CARRY_LINES 句、CARRY_CHARS 字：超了丢最旧的（一直失败时不越积越长） */
const CARRY_LINES = 3;
const CARRY_CHARS = 2000;
function capCarry(lines: string[]): string[] {
  const out = lines.slice(-CARRY_LINES);
  while (out.length > 1 && out.reduce((n, t) => n + t.length, 0) > CARRY_CHARS) out.shift();
  return out;
}

export class FastDriver implements KernelDriver {
  private readonly o: FastOptions;
  constructor(o: FastOptions) { this.o = o; }
  open(spec: SessionSpec): KernelSession { return new FastSession(spec, this.o); }
}
