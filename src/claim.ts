// 发出去的话里的原因、完成类断言（#0117）：词表、什么算查证、「这一轮」从哪算起。拦下和放行在 brain 里（claimCheck、sendFinalReply）
import type { CentralMemory, Entry } from "./memory/central.ts";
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

/**
 * 命中的断言：checks 有是原因类（列这一轮查过的），空是这一轮没查过。文案见 lang 的 claimNote（lessons 是对上的教训原文，没有是空串）。
 * #0125：facts 是话里没找到出处的数和奖项词，fixed 是对主人说了「修好了」；level 是 "hint" 的照发、事后提示（没写就是拦）
 */
export interface ClaimHit { words: string[]; who: string | null; checks: string[]; facts?: string[]; fixed?: boolean; level?: "hold" | "hint" }
/** 话发给谁：owner = 主人；wx = 微信里别的人和群；other = 不核事实 */
export type Audience = "owner" | "wx" | "other";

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
export function findClaim(central: CentralMemory, now: number, regionId: string, target: string, text: string, person: { name: string } | null, o: { aud?: Audience; causeOnly?: boolean } = {}): ClaimHit | null {
  const base = wordClaim(central, now, regionId, target, text, person, o.causeOnly === true);
  const f = o.aud && o.aud !== "other" ? factsOf(central, now, regionId, text, person, o.aud) : null;
  if (!f) return base;
  return { ...(base ?? { words: [], who: null, checks: [] }), facts: f.facts, ...(f.fixed ? { fixed: true } : {}), level: base || f.hold ? "hold" : "hint" };
}

function wordClaim(central: CentralMemory, now: number, regionId: string, target: string, text: string, person: { name: string } | null, causeOnly: boolean): ClaimHit | null {
  const low = text.toLowerCase();
  const cause = fromEveryPack((p) => p.brain.forms.claimCause).flat().filter((w) => low.includes(w));
  const done = causeOnly ? [] : fromEveryPack((p) => p.brain.forms.claimDone).flat().filter((w) => low.includes(w));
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

// ---- #0125: 话里顺口说出的事实（数、奖项词、对主人说「修好了」）这几小时查过的东西里有没有出处 ----
const FACT_MS = 6 * 3600_000;   // 出处往回看多久（14 天真数据：每来一条就重新算会碰上 7%，6 小时不到 0.5%）
const SEEN_MS = 30 * 60_000;    // 看过图（图里的数结果文本里读不到）算多久
const FACT_ROWS = 3000;
const CN = "零一二两三四五六七八九十百千万";
const DIGIT: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const MULT: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };
// 钟点、日期、编号、提交号、网址、路径、电话号码、版本号：不是要核的事实
const NOT_FACT = [/`[^`]*`/g, /https?:\/\/\S+/g, /(?:~|\.{0,2})\/[\w.\-/]+/g, /#\d+/g, /\bBV\w+/g, /\d{4}-\d{1,2}-\d{1,2}/g, /\b[0-9a-f]{7,}\b/gi, /\b0\d[\d ]{6,}\d\b|\+\d[\d ]{7,}/g,
  /\d{1,2}[-/]\d{1,2}\b/g, /\d+(?:\.\d+){2,}/g,
  /\b\w+\.(?:ts|js|mjs|tsx|py|md|json|sh):\d+/g, /\b(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|[\w-]+(?:\.[\w-]+)+):\d{2,5}\b/g,   // file:line, host:port
  /\b(?:opus|sonnet|haiku|claude|gpt|gemini|qwen|llama|python|node|ios|macos|android|chrome|v)[ -]?\d+(?:\.\d+)*|[A-Za-z]\d+(?:\.\d+)+/gi];   // versions: Opus 5.5, v2, gpt4.1

/** 中文数字换成数：一百一十、四十万；两千五（末位直接跟在千、百、万后面是它的十分之一） */
function cnNumber(s: string): number {
  let total = 0, section = 0, digit = 0;
  for (const ch of s) {
    if (ch in DIGIT) digit = DIGIT[ch]!;
    else if (ch in MULT) { section += (digit || 1) * MULT[ch]!; digit = 0; }
    else if (ch === "万") { total += (section + digit) * 10000; section = 0; digit = 0; }
  }
  const prev = s.at(-2) ?? "";
  if (digit && (s.at(-1) ?? "") in DIGIT && (prev in MULT || prev === "万") && prev !== "十") digit *= prev === "千" ? 100 : prev === "百" ? 10 : 1000;
  return total + section + digit;
}

interface Tok { word: string; value?: number; tol?: number; approx: boolean }   // tol：写出来的那几位小数的半个单位（101 对 101.4、1.8万 对 18xxx）
const forms = <T>(pick: (f: typeof B.forms) => T): T[] => fromEveryPack((p) => [pick(p.brain.forms)]).flat() as T[];
const esc = (w: string): string => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 一句话里要核的记号：数（三位以上、带小数、或后面有单位）、中文数字加单位、奖项词；写了「我记得」这类的整句不算 */
function tokensOf(sentence: string): Tok[] {
  let s = sentence;
  for (const re of [...NOT_FACT, ...forms((f) => f.factSkip)]) s = s.replace(re, " ");
  const low = s.toLowerCase();
  if (forms((f) => f.factGuess).flat().some((w) => low.includes(w))) return [];
  const approx = forms((f) => f.factApprox).some((re) => re.test(low));
  const unit = forms((f) => f.factUnits).flat().map(esc).join("|");
  const out: Tok[] = forms((f) => f.factAwards).flat().filter((w) => low.includes(w)).map((word) => ({ word, approx }));
  for (const m of s.matchAll(new RegExp(`(?<![A-Za-z_\\d.,])(\\d{1,3}(?:,\\d{3})+|\\d+)(\\.\\d+)?\\s?(${unit})?`, "gi"))) {
    const whole = m[1]!.replace(/,/g, "");
    if (whole.length < 3 && !m[2] && !m[3]) continue;
    const scale = Number(forms((f) => f.factScale).flat().find(([u]) => u === m[3]?.toLowerCase())?.[1] ?? 1);
    out.push({ word: m[1]! + (m[2] ?? ""), value: Number(whole + (m[2] ?? "")) * scale, tol: 0.5 * 10 ** -((m[2]?.length ?? 1) - 1) * scale, approx });
  }
  for (const m of s.matchAll(new RegExp(`([${CN}]{2,})([多来])?\\s?(${unit})`, "g"))) {
    const value = cnNumber(m[1]!);
    if (value >= 10) out.push({ word: m[0], value, tol: 0.5, approx: approx || !!m[2] });
  }
  return out;
}

const SEEN_IMAGE = /\.(?:png|jpe?g|webp)\b|"action":"screenshot"|phone(?:\.py)? +shot/i;

/** 这几小时查过的东西：出处里所有的数、全文（小写）、看过图没有、主人说过的话 */
function evidenceOf(central: CentralMemory, now: number, regionId: string, draft: string, person: { name: string } | null): { nums: Set<number>; low: string; seenImage: boolean; said: string[] } {
  const rows = central.sourcesSince(regionId, now - FACT_MS, now, FACT_ROWS, "外界");
  const skip = new Set<string>();   // 发消息的调用：它们的结果回显她自己的话，拦截提示也在里面，不能替下一稿作证
  let seenImage = false;
  for (const e of rows) {
    if (e.kind !== "act") continue;
    const tool = String(e.meta?.tool ?? e.text.split(" ")[0]);
    if (/(?:^|_)message$/.test(tool) || e.text.includes("wx_send")) skip.add(String(e.meta?.id ?? tool));
    if (now - e.ts < SEEN_MS && (tool === "Read" || tool === "browser" || tool === "Bash") && SEEN_IMAGE.test(e.text)) seenImage = true;
  }
  const echoes = (e: Entry): boolean => draft.length >= 6 && e.text.includes(draft);
  const src: string[] = [], said: string[] = [];
  for (const e of rows) {
    if (e.kind === "result" ? e.meta?.error === true || skip.has(String(e.meta?.id ?? "")) : e.kind !== "input") continue;
    if (echoes(e)) continue;
    src.push(e.text);
    if (e.kind === "input" && person && e.meta?.from === person.name) said.push(e.text);
  }
  const all = src.join("\n");
  const nums = new Set<number>();
  for (const m of all.matchAll(/\d[\d,]*(?:\.\d+)?/g)) nums.add(Number(m[0].replace(/,/g, "")));
  for (const m of all.matchAll(new RegExp(`[${CN}]{2,}`, "g"))) nums.add(cnNumber(m[0]));
  return { nums, low: all.toLowerCase(), seenImage, said };
}

/**
 * 话里的事实有没有出处（#0125）。owner：数、奖项词、「修好了」都拦（看过图的数只提示）；wx：奖项词拦、数只提示；
 * 没有记号就不碰数据库。出处不算她自己的话、出错的结果、发消息的结果、回显了这句草稿的
 */
function factsOf(central: CentralMemory, now: number, regionId: string, text: string, person: { name: string } | null, aud: Audience): { facts: string[]; fixed: boolean; hold: boolean } | null {
  const toks: Tok[] = [];
  let fixed = false;
  for (const s of text.split(B.forms.speech.sentenceEnd)) {
    toks.push(...tokensOf(s));
    const low = s.toLowerCase();
    if (aud === "owner" && forms((f) => f.fixedWords).flat().some((w) => low.includes(w)) && !forms((f) => f.fixedLater).some((re) => re.test(low))) fixed = true;
  }
  if (!toks.length && !fixed) return null;
  const ev = evidenceOf(central, now, regionId, text, person);
  if (fixed) {
    const ids = text.match(/#\d{3,4}/g) ?? [];
    const sure = forms((f) => f.factConfirm).flat(), not = forms((f) => f.factConfirmNot);
    if (ev.said.some((x) => sure.some((w) => x.includes(w)) && !not.some((re) => re.test(x)) && (!ids.length || ids.some((id) => x.includes(id))))) fixed = false;
  }
  const backed = (v: number, tol: number, rel: number): boolean => ev.nums.has(v) || [...ev.nums].some((n) => Math.abs(n - v) <= Math.max(tol, v * rel));
  const lost = toks.filter((t) => (t.value === undefined ? !ev.low.includes(t.word) : !backed(t.value, t.tol ?? 0, t.approx ? 0.15 : 0)));
  const awards = lost.filter((t) => t.value === undefined).map((t) => t.word);
  const nums = lost.filter((t) => t.value !== undefined).map((t) => t.word);
  const facts = [...new Set([...awards, ...nums])];
  if (!facts.length && !fixed) return null;
  return { facts, fixed, hold: fixed || awards.length > 0 || (aud === "owner" && nums.length > 0 && !ev.seenImage) };
}

/** Bash 命令里每一条 phone wx_send 发的话：名字和话；变量、$(…)、heredoc 这类认不出的跳过（照放行） */
export function wxSendsOf(command: string): Array<{ to: string; text: string }> {
  const bare = (x: string): string => (x[0] === '"' ? x.slice(1, -1).replace(/\\(.)/g, "$1") : x[0] === "'" ? x.slice(1, -1) : x);
  const out: Array<{ to: string; text: string }> = [];
  for (const m of command.matchAll(/(?:phone|phone\.py)\s+wx_send\s+("(?:[^"\\]|\\.)*"|'[^']*'|[^\s"']+)\s+("(?:[^"\\]|\\.)*"|'[^']*')/g)) {
    if (m[2]![0] === '"' && /\$[\w({]|`/.test(m[2]!)) continue;
    out.push({ to: bare(m[1]!), text: bare(m[2]!) });
  }
  return out;
}
