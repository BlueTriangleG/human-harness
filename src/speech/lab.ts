// hh speech-lab（#0099 第 1c 步）：离线把 speech-30.md 的 30 句一句一句说给 speech 区，出一张 markdown 记录表。
// 不经 hhd、不碰线上：
// - 前缀：状态目录 wake/ 里最新那份（醒来那一页主线真收到的前缀，原样）
// - central：从 hh.db 只读取最近一段（够开场的尾巴），放进内存里；这一跑说的话只记在内存里
// - hand_off 只记下，不叫主线；recall 是在 hh.db 里按字搜（近似，不是线上的 recall）
// - 「（重拨）」开头的那句先挂电话、再打一通新的
// 每句记：回了什么、调了什么、首字、前缀和尾巴各多少 token、花了多少、滤网删了什么、自动能看出的毛病；口气像不像留给人填。
// 用真 key 跑（speech.keyFile 或 --key-file），花的是 API 的钱；测试里换成假的 client。
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Config } from "../config.ts";
import { speechCfg } from "../config.ts";
import type { VoiceCfg } from "../config.ts";
import type { FastClient, ThinkingMode } from "../kernel/fast.ts";
import type { ToolDef } from "../kernel/types.ts";
import { CentralMemory } from "../memory/central.ts";
import type { Kind } from "../memory/central.ts";
import { estimateTokens } from "../memory/tokens.ts";
import { Region } from "../regions/region.ts";
import { regionSpecs } from "../regions/specs.ts";
import { openDb } from "../store/db.ts";
import { Logger } from "../log.ts";
import type { LogRecord } from "../log.ts";
import { B, S, T } from "../lang/index.ts";
import { SpeechLine, readKey, speechDriver } from "./line.ts";
import { makeRunnerLine, parseCard, runnerPrefix } from "./runner.ts";
import { FAST_REASONS, assembleFast, briefFor, readPersona, readStanding } from "./phone.ts";
import type { Card } from "./runner.ts";
import { startVoiceServer } from "../voice/server.ts";
import { spawnWorker, workerConfig } from "../voice/worker.ts";

export interface LabLine { n: number; heard: string; expect: string; ban: string; note: string; redial: boolean }

export interface LabRow extends LabLine {
  reply: string;
  tools: string[];
  ttftMs?: number;
  prefixTokens: number;
  tailTokens: number;
  usd: number;
  dropped: string[];
  ended: boolean;
  filler: boolean;
  error?: string;
  /** 自动看得出的毛病（误挂、该挂没挂、该递没递、不该递却递了、没说成） */
  flags: string[];
  /** 这一句被拒了、改用退路模型答的 */
  fellBack?: boolean;
  /** 这一句里有几处像在许时间（src/speech/promise.ts 只看、只记） */
  timeSeen?: number;
}

/** 记录表以前的那几张表里，第一格是编号的行：编号、说的话、预期、禁、备注（加粗去掉；「（重拨）」开头的记成重拨） */
export function parseLines(md: string): LabLine[] {
  const out: LabLine[] = [];
  for (const raw of md.split("\n")) {
    if (raw.startsWith("## ") && raw.includes(B.speech.lab.recordHeading)) break;
    const cells = raw.split("|").slice(1, -1).map((c) => c.trim().replace(/\*\*/g, ""));
    if (cells.length < 5 || !/^\d+$/.test(cells[0]!)) continue;
    const redial = cells[1]!.startsWith(B.speech.lab.redialMark);
    out.push({ n: Number(cells[0]), heard: redial ? cells[1]!.slice(B.speech.lab.redialMark.length).trim() : cells[1]!, expect: cells[2]!, ban: cells[3]!, note: cells[4]!, redial });
  }
  return out;
}

/** wake 文件里两条分隔行之间的那段：主线那个会话的前缀 */
export function splitWake(text: string): string {
  const a = text.indexOf(S.wake.prefixDivider), b = text.indexOf(S.wake.openingDivider);
  if (a < 0 || b < a) throw new Error(B.speech.lab.noPrefix);
  return text.slice(a + S.wake.prefixDivider.length, b).trim();
}

export interface LabOpts {
  cfg: Config;
  model: string;
  thinking: ThinkingMode;
  keyFile: string;
  prefix: string;
  /** 开场的那段经历（旧的在前） */
  tail: Array<{ ts: number; src: string; kind: string; text: string; meta: Record<string, unknown> | null }>;
  recall: (args: string[]) => string;
  client?: () => FastClient;
  /** #0136: run the runner's mouth for this card instead (its prefix is the card and rules; no tail, no recall, no hand_off) */
  runner?: Card;
  /** #0152: run the fast recipe's mouth: this prefix (handbook and persona) and this brief as the opening, no tail from hh.db */
  fast?: { prefix: string; brief: string };
  /** 每句单独一通、经历冻住不长（重复问同一题时用：每通开场一样，缓存只写一次，之后都是读；不预热） */
  each?: boolean;
}

/** 离线的一条电话线（跑 30 句和 --serve 都用它）：前缀、拷来的那段经历、递活只记下 */
export function labLine(o: LabOpts): { line: SpeechLine; logs: LogRecord[]; log: Logger } {
  if (!readKey(o.keyFile)) throw new Error(B.speech.noKey);
  // logWords: the lab's rows read what the filter dropped from its own log (kept in memory here, not hhd's)
  const sc = { ...speechCfg(o.cfg), enabled: true, keyFile: o.keyFile, thinking: o.thinking, logWords: true };
  const central = new CentralMemory(openDb(":memory:"), Date.now);
  for (const e of o.fast ? [] : o.tail) central.append(1, e.src, e.kind as Kind, e.text, e.meta, e.ts);
  const logs: LogRecord[] = [];
  const log = new Logger("lab", (r) => { logs.push(r); });
  // 电话开着时的那套规格（实例配置里 speech.enabled 关着也照样试）
  const on = { ...o.cfg, speech: { ...(o.cfg.speech ?? {}), enabled: true } };
  const base = regionSpecs(on).find((s) => s.role === "speech")!;
  const { introFromMain: _ifm, ...baseRest } = base;
  const spec = o.fast ? { ...baseRest, roleText: o.fast.brief, introInSystem: true } : base;   // #0152: the brief is the opening; nothing of main's goes in
  const labels = new Map(regionSpecs(on).map((s) => [s.id, s.label]));
  const handed: string[] = [];
  const later = (fn: () => void, ms: number) => { setTimeout(fn, ms).unref(); };
  if (o.runner) {   // #0136: the runner's own line (src/speech/runner.ts), nothing of the owner's; what it says is only kept in the rows
    const line = makeRunnerLine(o.runner, {
      cfg: () => sc, driver: speechDriver(() => sc, o.client), spec, model: o.model,
      region: { cwd: o.cfg.workspace, permissionMode: o.cfg.kernel.permissionMode, render: { maxItemChars: o.cfg.limits.maxItemChars, timezone: o.cfg.schedule.timezone } },
      ledger: { today: () => ({ usd: 0, minutes: 0 }), add: () => {}, midnightAfter: (_f, to) => to }, record: () => {}, tell: () => {},
      owner: () => o.cfg.names.owner, ownerNumber: o.runner.to.number, now: Date.now, later, log: log.child("speech"), closed: () => {},
    });
    return { line, logs, log };
  }
  let region: Region;
  const line = new SpeechLine({
    cfg: () => sc, region: () => region, model: () => o.model, owner: () => o.cfg.names.owner,
    record: (kind, text, meta) => { central.append(1, kind === "input" ? "外界" : "speech", kind, text, meta); },
    handOff: (what) => { handed.push(what); return true; },
    whatsapp: async () => ({ ok: true, out: "lab" }), callEnded: () => {},
    ledger: { today: () => ({ usd: 0, minutes: 0 }), add: () => {}, midnightAfter: (_f, to) => to },
    prefixTokens: () => estimateTokens(o.fast ? o.fast.prefix + o.fast.brief : o.prefix),
    tokensFrom: (seq) => (o.fast ? 0 : central.since(seq - 1).reduce((n, e) => n + e.tokens, 0)),   // #0152: a fast call has no tail
    now: Date.now, later, log: log.child("speech"),
    ...(o.fast ? { reasons: FAST_REASONS } : {}),   // #0152: end_call on the fast recipe takes its reasons here as it does in a call
  });
  const recall: ToolDef = { name: "recall", description: T.recall.description, shape: { args: z.array(z.string()) }, handler: async (a) => o.recall(a.args as string[]) };
  region = new Region(spec, {
    driver: speechDriver(() => sc, o.client), central, labeler: (src) => labels.get(src) ?? src,
    render: { maxItemChars: o.cfg.limits.maxItemChars, timezone: o.cfg.schedule.timezone },
    // 跟线上一样：被拒了换另一个模型（Haiku ↔ Sonnet）
    model: o.model, ...((o.model === o.cfg.models.haiku ? o.cfg.models.sonnet : o.cfg.models.haiku) ? { fallbackModel: o.model === o.cfg.models.haiku ? o.cfg.models.sonnet : o.cfg.models.haiku } : {}),
    spokenCount: () => line.spokenCount(),
    cwd: o.cfg.workspace, permissionMode: o.cfg.kernel.permissionMode,
    tools: [recall, ...line.tools(o.fast ? { reasons: FAST_REASONS } : {})], prefix: () => o.fast ? o.fast.prefix : o.prefix, tailTokens: o.fast ? 0 : sc.tailTokens, now: Date.now,
    onEvent: (_r, ev) => {
      const e = line.intercept(ev);
      if (e?.type === "act") central.append(1, "speech", "act", `${e.tool} ${JSON.stringify(e.input)}`, { tool: e.tool });
      if (e?.type === "result") central.append(1, "speech", "result", e.text, null);
    },
    log: log.child("region"),
  });
  return { line, logs, log };
}

export async function runLab(lines: LabLine[], o: LabOpts): Promise<LabRow[]> {
  let { line, logs } = labLine(o);
  const rows: LabRow[] = [];
  let tailTokens = 0;
  for (const l of lines) {
    if (o.each) {
      if (line.inCall) await line.hangup("redial");
      ({ line, logs } = labLine(o));   // 新的一条线：经历回到拷来的那段，这一通说的不带进下一通
      await line.prepare({}, { warm: false });   // 先开起来、不预热：每通开场一样，缓存是读的
    } else {
      if (l.redial && line.inCall) await line.hangup("redial");
      if (!line.inCall) await line.prepare();   // 跟真来电一样：先开起来、预热（#0099 第 3 步）
    }
    const seen = logs.length;
    const r = await line.say(l.heard);
    const turn = logs.slice(seen).find((x) => x.msg === "speech turn");
    if (typeof turn?.tailTokens === "number") tailTokens = turn.tailTokens;
    const row: LabRow = {
      ...l, reply: r.text, tools: r.tools, ...(r.ttftMs !== undefined ? { ttftMs: r.ttftMs } : {}),
      prefixTokens: estimateTokens(o.fast ? o.fast.prefix + o.fast.brief : o.prefix), tailTokens, usd: r.usd ?? 0, dropped: (turn?.dropped as string[] | undefined) ?? [],
      ended: r.ended === true, filler: r.filler === true, ...(r.error ? { error: r.error } : {}), flags: [],
      timeSeen: logs.slice(seen).filter((x) => x.msg === "speech time promise seen").length,
      fellBack: logs.slice(seen).some((x) => x.msg === "fast refusal fallback"),
    };
    row.flags = flagsOf(row);
    rows.push(row);
  }
  if (line.inCall) await line.hangup("lab");
  return rows;
}

/** 自动看得出的：预期写「递」没递、预期没有「递」却递了；写「挂」没挂、没写「挂」却挂了；没说成（「递」「挂」是表里的字，在语言包里） */
function flagsOf(r: LabRow): string[] {
  const L = B.speech.lab, f = L.flags;
  const hand = r.tools.includes("hand_off");
  return [
    ...(r.expect === L.expectHandOff && !hand ? [f.missedHandOff] : []),
    ...(!r.expect.includes(L.expectHandOff) && hand ? [f.extraHandOff] : []),
    ...(r.expect === L.expectHangUp && !r.ended ? [f.missedHangUp] : []),
    ...(!r.expect.includes(L.expectHangUp) && r.ended ? [f.wrongHangUp] : []),
    ...(r.error ? [f.notSaid(r.error)] : []),
    ...(r.timeSeen ? [f.timeSeen(r.timeSeen)] : []),
    ...(r.fellBack ? [f.fellBack] : []),
  ];
}

/** 醒来存档的文件名就是它的时刻：2026-11-20-090022.md → 2026-11-20 09:00:22（认不出就原样） */
function wakeTime(file: string): string {
  const m = /(\d{4}-\d{2}-\d{2})-(\d{2})(\d{2})(\d{2})\.md$/.exec(basename(file));
  return m ? `${m[1]} ${m[2]}:${m[3]}:${m[4]}` : basename(file);
}

/** --serve：起说话接口，等到时间或者 Ctrl-C；每一轮的日志（voice turn、speech turn）打到 stderr */
async function serveLab(cfg: Config, o: LabOpts, minutes: number, voiceFile?: string): Promise<string> {
  // --voice <json>：试的时候 speech.voice 那几样从文件来，实例配置不用动
  const vc = { ...speechCfg(cfg).voice, ...(voiceFile ? JSON.parse(readFileSync(voiceFile, "utf8")) as Partial<VoiceCfg> : {}) };
  if (!vc.python || !vc.fishKeyFile || !vc.fishVoice) throw new Error(B.speech.lab.voiceUnset);
  const { line } = labLine(o);
  const out = new Logger("lab-voice", (r) => { if (/^(voice|speech) /.test(r.msg) || r.level !== "info") process.stderr.write(`${JSON.stringify(r)}\n`); });
  const srv = await startVoiceServer({
    port: vc.port, line: () => line, loadTight: () => false, now: Date.now, pollMs: vc.pollMs, log: out,
    makeWorker: () => spawnWorker({ python: vc.python, ...(vc.worker ? { script: vc.worker } : {}), config: workerConfig(vc), log: out }),
  });
  process.stdout.write(`${B.speech.lab.serving(`http://127.0.0.1:${srv.port}/call#c=${srv.newCode()}`, srv.newCode(), minutes)}\n`);
  await new Promise<void>((res) => {
    const t = setTimeout(res, minutes * 60_000);
    for (const s of ["SIGINT", "SIGTERM"] as const) process.once(s, () => { clearTimeout(t); res(); });
  });
  await srv.close();
  return B.speech.lab.served;
}

const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

const pct = (xs: number[], p: number): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};

/** markdown 记录表：一句一行，最后一行合计（首字 p50 / p90、花费、自动标记的次数） */
export function labTable(rows: LabRow[], label: string, meta: { wake?: string } = {}): string {
  const L = B.speech.lab;
  const head = `| ${L.columns.join(" | ")} |`;
  const sep = `|${L.columns.map(() => "---").join("|")}|`;
  const body = rows.map((r) => `| ${[
    String(r.n), cell(r.heard), cell(r.expect), cell(r.reply || "—"), r.tools.join(", "),
    r.ttftMs === undefined ? "" : (r.ttftMs / 1000).toFixed(1), String(r.prefixTokens), String(r.tailTokens), r.usd.toFixed(4),
    cell(r.dropped.join(" / ")), cell(r.flags.join("、")), "",
  ].join(" | ")} |`);
  const ttft = rows.flatMap((r) => (r.ttftMs === undefined ? [] : [r.ttftMs / 1000]));
  const usd = rows.reduce((n, r) => n + r.usd, 0);
  const count = (flag: string) => rows.filter((r) => r.flags.includes(flag)).length;
  const sum = L.summary({
    label, lines: rows.length, p50: pct(ttft, 50), p90: pct(ttft, 90), usd,
    wrongHangUp: count(L.flags.wrongHangUp), missedHandOff: count(L.flags.missedHandOff), extraHandOff: count(L.flags.extraHandOff), missedHangUp: count(L.flags.missedHangUp),
  });
  return [L.title(label), "", L.note, ...(meta.wake ? ["", L.prefixFrom(wakeTime(meta.wake), basename(meta.wake))] : []), "", head, sep, ...body, "", sum, ""].join("\n");
}

/**
 * hh speech-lab --lines <speech-30.md> [--model haiku|sonnet] [--out <文件>] [--wake <文件>] [--db <hh.db>] [--key-file <文件>]
 * hh speech-lab --serve [--minutes 15] [--voice <speech.voice 的 json>] [--model …] [--wake …] [--db …] [--key-file …]：在这条离线的电话线上起说话接口
 *   （127.0.0.1:speech.voice.port），打出一次性链接；不经 hhd、不动线上。到时间、Ctrl-C 就关，工作进程一起退
 */
export async function labCommand(cfg: Config, argv: string[]): Promise<string> {
  const opt = (name: string): string | undefined => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const serve = argv.includes("--serve");
  const linesFile = opt("--lines");
  if (!linesFile && !serve) throw new Error(B.speech.lab.usage);
  const which = opt("--model") ?? "haiku";
  if (which !== "haiku" && which !== "sonnet") throw new Error(B.speech.lab.usage);
  const model = which === "haiku" ? cfg.models.haiku : cfg.models.sonnet;
  const label = which === "haiku" ? "haiku-off" : "sonnet-between_tools";
  const cardFile = opt("--runner");   // #0136: --lines said to the runner's mouth with this card: no wake file, no hh.db, nothing of the owner's
  if (cardFile) {
    if (!linesFile || serve) throw new Error(B.speech.lab.usage);
    const raw = JSON.parse(readFileSync(cardFile, "utf8")) as { to?: { number?: unknown } } | null;
    const p = parseCard(raw, typeof raw?.to?.number === "string" ? raw.to.number : null);   // offline nothing is dialled: only the card's own shape (and no number in its text) is checked
    if (!p.ok) throw new Error(p.error);
    const rows = await runLab(parseLines(readFileSync(linesFile, "utf8")), { cfg, model, thinking: "off", keyFile: opt("--key-file") ?? speechCfg(cfg).keyFile, prefix: runnerPrefix(p.card), tail: [], recall: () => B.speech.lab.recallNothing, runner: p.card });
    const md = labTable(rows, `runner-${label}`);
    const out = opt("--out");
    if (!out) return md;
    writeFileSync(out, md);
    return B.speech.lab.written(out);
  }
  const recipe = opt("--recipe");
  if (recipe !== undefined && recipe !== "fast" && recipe !== "full") throw new Error(B.speech.fast.badRecipe);
  let fast: LabOpts["fast"];
  if (recipe === "fast") {   // #0152: the persona digest, and the brief from a file (--brief) or the standing one; no hh.db tail, no wake file
    const sc = speechCfg(cfg);
    const persona = opt("--persona") ? readFileSync(opt("--persona")!, "utf8").trim() : readPersona(cfg.stateDir, sc.fast);
    if (!persona) throw new Error(B.speech.fast.noPersona + (opt("--persona") ?? sc.fast.personaFile));
    const made = opt("--brief") ? readFileSync(opt("--brief")!, "utf8") : undefined;
    const brief = briefFor({ clock: new Date().toLocaleTimeString("en-GB", { timeZone: cfg.schedule.timezone, hour: "2-digit", minute: "2-digit", hour12: false }), goal: opt("--goal"), made, standing: made ? null : readStanding(cfg.stateDir, sc.fast), now: Date.now(), staleMs: sc.fast.staleMs, at: (ms) => new Date(ms).toISOString().slice(0, 16) });
    const asm = assembleFast({ manual: B.speech.fast.manual.replaceAll("{{owner}}", cfg.names.owner), persona, brief }, { budgetTokens: sc.fast.budgetTokens });
    fast = { prefix: asm.prefix, brief: asm.tail };
  }
  const wakeDir = join(cfg.stateDir, "wake");
  const wake = opt("--wake") ?? (fast ? "" : existsSync(wakeDir) ? readdirSync(wakeDir).filter((f) => f.endsWith(".md")).sort().map((f) => join(wakeDir, f)).at(-1) : undefined);
  if (!wake && !fast) throw new Error(B.speech.lab.noPrefix);
  const db = new DatabaseSync(fast ? ":memory:" : opt("--db") ?? join(cfg.stateDir, "hh.db"), fast ? {} : { readOnly: true });
  if (fast) db.exec("CREATE TABLE central (seq INTEGER PRIMARY KEY, ts INTEGER, src TEXT, kind TEXT, text TEXT, tokens INTEGER, meta TEXT)");
  try {
    const want = speechCfg(cfg).tailTokens * 1.5;
    const recent = db.prepare("SELECT ts, src, kind, text, tokens, meta FROM central ORDER BY seq DESC LIMIT 5000").all() as Array<{ ts: number; src: string; kind: string; text: string; tokens: number; meta: string | null }>;
    const tail: LabOpts["tail"] = [];
    let n = 0;
    for (const e of recent) { if (n >= want) break; n += e.tokens; tail.unshift({ ts: e.ts, src: e.src, kind: e.kind, text: e.text, meta: e.meta ? JSON.parse(e.meta) as Record<string, unknown> : null }); }
    const find = db.prepare("SELECT src, kind, text FROM central WHERE text LIKE ? ORDER BY seq DESC LIMIT 8");
    const recall = (args: string[]): string => {
      const q = args.filter((a) => !a.startsWith("--")).slice(args[0] === "search" ? 1 : 0).join(" ").trim();
      if (!q) return B.speech.lab.recallNothing;
      const hits = find.all(`%${q}%`) as Array<{ src: string; kind: string; text: string }>;
      return hits.length ? hits.map((h) => `[${h.src} ${h.kind}] ${h.text.slice(0, 300)}`).join("\n") : B.speech.lab.recallNothing;
    };
    const o: LabOpts = { cfg, model, thinking: "off", keyFile: opt("--key-file") ?? speechCfg(cfg).keyFile, prefix: fast ? fast.prefix : splitWake(readFileSync(wake!, "utf8")), tail, recall, ...(fast ? { fast } : {}) };
    if (argv.includes("--each")) o.each = true;
    if (serve) return await serveLab(cfg, o, Number(opt("--minutes") ?? 15), opt("--voice"));
    const rows = await runLab(parseLines(readFileSync(linesFile!, "utf8")), o);
    const md = labTable(rows, fast ? `fast-${label}` : label, fast ? {} : { wake: wake! });
    const out = opt("--out");
    if (!out) return md;
    writeFileSync(out, md);
    return B.speech.lab.written(out);
  } finally { db.close(); }
}
