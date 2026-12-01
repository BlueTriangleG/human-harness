// 发出去的话里的原因、完成类断言（#0117）：词表、什么算查证、「这一轮」从哪算起。拦下和放行在 brain 里（claimCheck、sendFinalReply）
import type { CentralMemory } from "./memory/central.ts";
import { targetKey } from "./persona/people.ts";
import { B, fromEveryPack } from "./lang/index.ts";

// 原因类：不管这一轮查没查过都拦一次（11-25 查了隧道、没查拒接，照样说「多半是」）。挑得精，闲聊里常见的（应该是）不放。
// 完成类：这一轮没有查证类的调用才拦。The words are the language packs' (brain.forms claimCause / claimDone; every pack's is
// read, a role may write either language); this file says only what a check is and where a turn starts
/** 查证类的调用：这些工具整个算；browser、hands 只算读的动作；B站只读的接口算，会写东西的不算 */
const TOOLS = new Set(["Bash", "Read", "Grep", "Glob", "recall", "recall_event", "WebFetch", "WebSearch", "watch_video"]);
const ACTIONS: Record<string, ReadonlySet<string>> = { browser: new Set(["snapshot", "evaluate", "screenshot", "tabs", "status"]), hands: new Set(["show", "ls"]) };
const BILI_WRITES = new Set(["dm_send", "reply", "post_dynamic", "like", "comment_like", "comment_delete", "upload_video", "auth_sync"]);
const ROUND_MS = 2 * 3600_000;      // 找对方最近一条往回看多久
const FALLBACK_MS = 30 * 60_000;    // 找不到对方的消息（她主动找人）：这一轮从这么久以前算

/** 命中的断言：checks 有是原因类（列这一轮查过的），空是这一轮没查过。文案见 lang 的 claimNote（lessons 是对上的教训原文，没有是空串） */
export interface ClaimHit { words: string[]; who: string | null; checks: string[] }

/** The sentences of a message that say a cause or that something is done (every pack's word lists, like findClaim), for
 *  the evening reflection's ledger: her own words, shown only to her */
export function claimSentences(text: string): string[] {
  const words = fromEveryPack((p) => [...p.brain.forms.claimCause, ...p.brain.forms.claimDone]).flat();
  return text.split(B.forms.speech.sentenceEnd).map((x) => x.trim()).filter((x) => words.some((w) => x.toLowerCase().includes(w)));
}

/** 拦下过的话：窗口里原样再发给同一个人就放行（重新计时） */
export class ResendGate {
  private readonly at = new Map<string, number>();
  /** 第一次见返回 true（该拦）；窗口里原样再发返回 false */
  first(key: string, now: number, windowMs: number): boolean {
    for (const [k, t] of this.at) if (now - t >= windowMs) this.at.delete(k);
    const seen = this.at.has(key);
    this.at.set(key, now);
    return !seen;
  }
}

/** 一次调用（中央记忆里的 act：「工具 JSON」）是不是查证；是就给一行截短的样子（Bash 给命令，Read 给路径） */
function checkOf(tool: string, text: string): string | null {
  let input: Record<string, unknown> = {};
  try { input = JSON.parse(text.slice(tool.length + 1)) as Record<string, unknown>; } catch { /* 读不出就当没有参数 */ }
  const bili = tool.startsWith("mcp__bili__") ? tool.slice("mcp__bili__".length) : null;
  if (!(TOOLS.has(tool) || (bili !== null && !BILI_WRITES.has(bili)) || ACTIONS[tool]?.has(String(input.action ?? "")) === true)) return null;
  const arg = typeof input.command === "string" ? input.command : typeof input.file_path === "string" ? input.file_path : text.slice(tool.length + 1);
  const one = `${tool} ${arg.replace(/\s+/g, " ").trim()}`;
  return [...one].length > 100 ? `${[...one].slice(0, 100).join("")}…` : one;
}

/**
 * 话里的断言要不要拦：「这一轮」从对方最近一条消息起（按名单认人，渠道号和名字都算；找不到就是最近半小时），只看这个脑区的调用。
 * 原因类：有就拦，带上这一轮查过的（最近五条）；完成类：这一轮一条查证都没有才拦。不拦是 null
 */
export function findClaim(central: CentralMemory, now: number, regionId: string, target: string, text: string, person: { name: string } | null): ClaimHit | null {
  const low = text.toLowerCase();
  const cause = fromEveryPack((p) => p.brain.forms.claimCause).flat().filter((w) => low.includes(w));
  const done = fromEveryPack((p) => p.brain.forms.claimDone).flat().filter((w) => low.includes(w));
  if (!cause.length && !done.length) return null;
  const key = targetKey(target);
  const from = central.chatSince(now - ROUND_MS).filter((e) => {
    if (e.kind !== "input" || e.src !== "外界") return false;
    const to = (e.meta?.replyTo as { target?: unknown } | null | undefined)?.target;
    return (person !== null && e.meta?.from === person.name) || (typeof to === "string" && targetKey(to) === key);
  }).at(-1);
  const checks = central.ownedSince(regionId, from ? from.ts : now - FALLBACK_MS)
    .filter((e) => e.kind === "act" && e.src === regionId && (!from || e.seq > from.seq))
    .flatMap((e) => { const c = checkOf(String(e.meta?.tool ?? e.text.split(" ")[0]), e.text); return c ? [c] : []; });
  const who = from ? (person?.name ?? target) : null;
  if (cause.length) return { words: cause, who, checks: checks.slice(-5) };
  return checks.length ? null : { words: done, who, checks: [] };
}
