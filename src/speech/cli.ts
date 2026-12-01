// hh speech（#0099 第 1c 步）：命令行里跟电话那一路说话。
// - hh speech call --runner <任务卡.json> [--dry]：派跑腿的打电话（#0136）；hh speech --hint "话"：递给在通的跑腿电话
// - hh speech "话"：说一句，等它回完打出来（回的话，下一行是首字多久、花了多少、调了什么）
// - hh speech --poll：主线有没有回报要它在空当说一句；--hangup：挂电话
// - hh speech（后面什么都不写）：在终端里打电话，一行一句；每句前后、空闲时每隔一会儿问一次有没有回报，有就插一句；
//   /bye、/hangup 或输入结束（Ctrl-D）挂电话
import { readFileSync } from "node:fs";
import type { SpeechRequest } from "../control.ts";
import { UsageError } from "../control.ts";
import type { SpeechReply } from "./line.ts";
import { B } from "../lang/index.ts";

export function speechRequest(rest: string[], read: (file: string) => string = (f) => readFileSync(f, "utf8")): SpeechRequest {
  if (rest[0] === "--poll") return { cmd: "speech", action: "poll" };
  if (rest[0] === "--hangup") return { cmd: "speech", action: "hangup" };
  if (rest[0] === "--hint") {   // #0136
    const text = rest.slice(1).join(" ").trim();
    if (!text) throw new UsageError(B.speech.runner.usage);
    return { cmd: "speech", action: "hint", text };
  }
  if (rest[0] === "brief") {   // #0152
    let goal: string | undefined, refresh = false;
    for (let i = 1; i < rest.length; i++) {
      if (rest[i] === "--refresh") refresh = true;
      else if (rest[i] === "--goal" && rest[i + 1] !== undefined) goal = rest[++i]!.trim();
      else throw new UsageError(B.speech.fast.usage);
    }
    if (refresh && goal !== undefined) throw new UsageError(B.speech.fast.usage);
    return { cmd: "speech", action: "brief", ...(goal ? { goal } : {}), ...(refresh ? { refresh: true } : {}) };
  }
  if (rest[0] === "call" && rest.includes("--recipe")) {   // #0152: hh speech call --recipe fast|full [--goal …] [--facts <file>] [--dry] [number]
    let recipe: string | undefined, goal: string | undefined, facts: string | undefined, to: string | undefined, dry = false;
    for (let i = 1; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--dry") dry = true;
      else if (a === "--recipe" && rest[i + 1] !== undefined) recipe = rest[++i];
      else if (a === "--goal" && rest[i + 1] !== undefined) goal = rest[++i]!.trim();
      else if (a === "--facts" && rest[i + 1] !== undefined) {
        const file = rest[++i]!;
        try { facts = read(file); } catch { throw new UsageError(B.speech.runner.cardUnreadable(file)); }
      } else if (/^\+\d{6,15}$/.test(a) && to === undefined) to = a;
      else throw new UsageError(B.speech.fast.usage);
    }
    if (recipe !== "fast" && recipe !== "full") throw new UsageError(B.speech.fast.badRecipe);
    if (recipe === "full" && (goal !== undefined || facts !== undefined)) throw new UsageError(B.speech.fast.goalNeedsFast);
    return { cmd: "speech", action: "call", recipe, ...(goal ? { goal } : {}), ...(facts !== undefined ? { facts } : {}), ...(to ? { to } : {}), ...(dry ? { dry: true } : {}) };
  }
  if (rest[0] === "call" && (rest.includes("--runner") || rest.includes("--dry"))) {   // #0136: the card is read here, hhd is given its content
    const [, flag, file, dry, ...more] = rest;
    if (flag !== "--runner" || !file || more.length || (dry !== undefined && dry !== "--dry")) throw new UsageError(B.speech.runner.usage);
    let raw: string;
    try { raw = read(file); } catch { throw new UsageError(B.speech.runner.cardUnreadable(file)); }
    let card: unknown;
    try { card = JSON.parse(raw); } catch { throw new UsageError(B.speech.runner.cardNotJson(file)); }
    return { cmd: "speech", action: "call", runner: card, ...(dry ? { dry: true } : {}) };
  }
  if (rest[0] === "call") {   // #0133：普通电话打过去；后面只认一个 + 开头的号码
    if (rest.length > 2 || (rest[1] !== undefined && !/^\+\d{6,15}$/.test(rest[1]))) throw new UsageError(B.speech.callUsage);
    return { cmd: "speech", action: "call", ...(rest[1] ? { to: rest[1] } : {}) };
  }
  if (rest[0] === "link") {
    const flags = rest.slice(1);
    if (new Set(flags).size !== flags.length || flags.some((f) => f !== "--test" && f !== "--public")) throw new UsageError(B.speech.linkUsage);
    return { cmd: "speech", action: "link", ...(flags.includes("--test") ? { test: true } : {}), ...(flags.includes("--public") ? { public: true } : {}) };   // 别的一律不认：不能当成主人说的一句话（review0099a）
  }
  const text = rest.join(" ").trim();
  if (!text) throw new UsageError(B.speech.noText);
  return { cmd: "speech", action: "say", text };
}

/** 回的话，下一行括号里是首字多久、花了多少、调了什么、补的、滤掉的、挂没挂；没说成就说为什么；没有回（poll 时没事）是空的 */
export function formatReply(r: SpeechReply | string | null | undefined): string {
  if (typeof r === "string") return r;   // hh speech link
  if (!r) return "";
  if (r.error && !r.text) return B.speech.notSaid(r.error);
  const parts = [
    ...(r.ttftMs !== undefined ? [B.speech.ttft((r.ttftMs / 1000).toFixed(1))] : []),
    ...(r.usd !== undefined ? [`$${r.usd.toFixed(4)}`] : []),
    ...r.tools,
    ...(r.filler ? [B.speech.fillerMark] : []),
    ...(r.filtered ? [B.speech.filteredMark(r.filtered)] : []),
    ...(r.ended ? [B.speech.endedMark] : []),
  ];
  return parts.length ? `${r.text}\n  （${parts.join(" · ")}）` : r.text;
}

export interface ChatIo {
  lines: AsyncIterable<string>;
  print(s: string): void;
  ask(r: SpeechRequest): Promise<unknown>;
  /** 隔多久问一次有没有回报 */
  pollMs: number;
}

/** 在终端里打电话：问话和问回报排着一个一个来（不撞车）；结束时挂电话（电话已经被它挂了就不再挂） */
export async function chat(io: ChatIo): Promise<void> {
  let chain: Promise<unknown> = Promise.resolve();
  let ended = false;
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
  /** 问一次有没有回报，有就插一句（问不到就下次再问） */
  const pollNow = (): Promise<void> => serial(async () => {
    if (ended) return;
    const r = await io.ask({ cmd: "speech", action: "poll" }) as SpeechReply | null;
    if (r?.text) io.print(B.speech.cutIn(formatReply(r)));
  }).catch(() => {});
  const timer = setInterval(() => { void pollNow(); }, io.pollMs);
  io.print(B.speech.callHelp);
  try {
    for await (const raw of io.lines) {
      const text = raw.trim();
      if (!text) continue;
      if (text === "/bye" || text === "/hangup") break;
      await pollNow();   // 他开口前，先把等着念的念掉
      const r = await serial(() => io.ask({ cmd: "speech", action: "say", text })) as SpeechReply;
      io.print(formatReply(r));
      if (r?.ended) { ended = true; break; }
      await pollNow();
    }
  } finally {
    clearInterval(timer);
    if (!ended) { ended = true; await serial(() => io.ask({ cmd: "speech", action: "hangup" })).catch(() => {}); }
  }
}
