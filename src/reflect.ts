// The evening reflection (schedule.reflect): a short stretch of focus before the night's sleep in which the role goes
// through its own list of topics, looks back at what the last reflection said to do next, and writes the day's page.
// What does not need the brain lives here: the window, the list file, the last page, counting next steps, the text.
// The brain starts it like any focus (startWork) and ends it; the night's material takes the day's page.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReflectConfig, Schedule } from "./config.ts";
import { nightOf, nightWindow } from "./brainstem/clock.ts";
import { B, P, fromEveryPack } from "./lang/index.ts";

export const REFLECT_DEFAULTS = { leadMinutes: 15, minutes: 10, minMinutes: 3, file: "reflect/topics.md" } as const;
/** where the day's pages go: next to the list, one file per day */
const DAY_PAGE = /^(\d{4}-\d{2}-\d{2})\.md$/;

/** schedule.reflect with its defaults filled in; null when it is off or missing (code default: off) */
export function reflectOf(s: Pick<Schedule, "reflect">): Required<ReflectConfig> | null {
  return s.reflect?.enabled ? { ...REFLECT_DEFAULTS, ...s.reflect, enabled: true } : null;
}

/** tonight's window: from leadMinutes before the night's sleep to the sleep itself; night is nightOf, the once-a-night key */
export function reflectWindow(now: number, tz: string, nightSleep: string, leadMinutes: number): { night: string; start: number; sleep: number } {
  const night = nightOf(now, tz);
  const sleep = nightWindow(night, tz, nightSleep).from;
  return { night, start: sleep - leadMinutes * 60_000, sleep };
}

/** the day's page, relative to the workspace: in the list's folder, named by the day being reflected on */
export const dayPage = (file: string, day: string): string => join(dirname(file), `${day}.md`);

/** The list's topics: its "- " lines, without the mark; other lines (headings, notes, blanks) are not topics */
export function readTopics(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").map((l) => /^\s*[-*+]\s+(.+?)\s*$/.exec(l)?.[1] ?? "").filter(Boolean);
}

/** Writes the default list when there is none. An existing file is never touched (the role's and the owner's own list) */
export function ensureTopics(path: string): boolean {
  if (existsSync(path)) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, P.REFLECT.defaultList);
  return true;
}

/** The owner replaces the whole list (hh reflect topics --set, or the app's settings: src/console/routes/config.ts); the role edits the file itself */
export function writeTopics(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text.endsWith("\n") ? text : `${text}\n`);
}

/** The newest earlier day's page (relative to the workspace), or null: the reflection starts by looking at its next steps */
export function lastPage(workspace: string, file: string, day: string): string | null {
  const dir = join(workspace, dirname(file));
  let names: string[];
  try { names = readdirSync(dir); } catch { return null; }
  const days = names.map((n) => DAY_PAGE.exec(n)?.[1]).filter((d): d is string => !!d && d < day).sort();
  return days.length ? join(dirname(file), `${days.at(-1)}.md`) : null;
}

/** How many next steps a day's page has: lines starting with "Next step:" in any language pack (counted, never read out) */
export function countNextSteps(text: string): number {
  const marks = fromEveryPack((p) => p.brain.forms.reflectNextStep);
  return text.split("\n").filter((l) => marks.some((m) => m.test(l))).length;
}

/** How many items name their ledger lines ("Ledger: line 3") and how many say none does, in any language pack (counted, never read out) */
export function countCites(text: string): { cited: number; none: number } {
  const cite = fromEveryPack((p) => p.brain.forms.reflectCite), none = fromEveryPack((p) => p.brain.forms.reflectCiteNone);
  const lines = text.split("\n");
  return { cited: lines.filter((l) => cite.some((m) => m.test(l))).length, none: lines.filter((l) => none.some((m) => m.test(l))).length };
}

/** What the waking text needs; has says which of the places the role can write to are on (an off module is not named) */
export interface ReflectParts {
  minutes: number;
  /** when it ends, local "HH:MM" */
  end: string;
  /** the list and the day's page, relative to the workspace */
  file: string;
  page: string;
  last: string | null;
  topics: string[];
  /** today's ledger: one fact a line, numbered here (reflectLedger in the brain) */
  ledger: string[];
  has: { notebook: boolean; goals: boolean; bugs: boolean };
}

/** The day's ledger, numbered: laid out once, in the waking text; each item names the lines that bear on it */
export const ledgerText = (lines: string[]): string =>
  lines.length ? [P.REFLECT.ledgerHead, ...lines.map((l, i) => `${i + 1}. ${l}`)].join("\n") : P.REFLECT.ledgerNone;

/**
 * The text that wakes her: the list, today's ledger once, then one thing a turn. With a last page, its next steps come
 * first (a turn of their own, done ones with their evidence), else item 1 of N; then how an item is done (the ledger lines
 * it rests on, or none; what could be better; next steps) and where things go. The items after it come one at a time
 * (reflectNext), whether or not the turn before did anything.
 */
export function reflectText(o: ReflectParts): string {
  const R = P.REFLECT;
  const outs = [o.has.notebook && R.outputs.notebook, o.has.bugs && R.outputs.bugs, o.has.goals && R.outputs.goals].filter((x): x is string => !!x);
  return [R.head(o.minutes, o.end), R.list(o.file, o.topics.length), "", ledgerText(o.ledger), "",
    o.last ? R.last(o.last) : R.item(1, o.topics.length, o.topics[0] ?? ""), R.how(o.page), R.land(outs)].join("\n");
}

/** The nudge for item k of N (after each reflection turn, done or not) */
export const reflectNext = (k: number, topics: string[], end: string, page: string): string => P.REFLECT.next(k, topics.length, topics[k - 1] ?? "", end, page);

/** A night that ran out of time left the item it stopped at (from): the next night starts there, the rest after it */
export function rotateTopics(topics: string[], from: string | null | undefined): string[] {
  const i = from ? topics.indexOf(from) : -1;
  return i > 0 ? [...topics.slice(i), ...topics.slice(0, i)] : topics;
}

/** Tools that look something up (counted as reads for each item): reading, recalling, listing goals, a read-only command */
const READS = new Set(["Read", "Grep", "Glob", "remember", "recall", "recall_event", "recall_period", "recall_person", "my_likes"]);
const READ_VERB = /^(cat|head|tail|less|grep|rg|ls|find|wc|jq|sed\s+-n|git\s+(log|show|diff|status|grep)|goals\s+(ls|list|show))\b/;
// a redirect into a file (2>&1, 2>/dev/null are not), tee, sed -i
const WRITES = /(?:^|[^\d&<-])>>?\s*(?!\/dev\/null\b)[^\s&]|^tee\b|^sed\s+-i/;

/** A command cut at &&, ||, ;, | and newlines outside quotes, before any heredoc (its body is not the command), quoted text blanked */
function segments(cmd: string): string[] {
  const s = cmd.split("<<")[0]!;
  const out: string[] = [];
  let cur = "", q = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (q) { if (c === q) q = ""; cur += c; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (s.startsWith("&&", i) || s.startsWith("||", i)) { out.push(cur); cur = ""; i++; continue; }
    if (c === ";" || c === "|" || c === "\n") { out.push(cur); cur = ""; continue; }
    cur += c;
  }
  return [...out, cur].map((x) => x.replace(/'[^']*'|"[^"]*"/g, "''").trim()).filter(Boolean);
}

/** One tool call looks something up: a reading tool, goals ls, or a command with a reading part and no part that writes a
 *  file (`cd … && grep …` is a read; `grep … && cat >> page` reads and writes, and is not) */
export function readTool(tool: string, input: unknown): boolean {
  const i = (input ?? {}) as { command?: unknown; args?: unknown };
  if (READS.has(tool)) return true;
  if (tool === "goals") return Array.isArray(i.args) && /^(ls|list|show)$/.test(String(i.args[0] ?? ""));
  if (tool !== "Bash" || typeof i.command !== "string") return false;
  const segs = segments(i.command);
  return segs.some((x) => READ_VERB.test(x)) && !segs.some((x) => WRITES.test(x));
}

/** hh reflect topics [--set <file>]: the list as it is, or replaced whole with the file's text (the owner's way in; the
 *  app's settings use readTopics / writeTopics the same way). Works without hhd: it is a file in the workspace */
export function reflectCommand(cfg: { workspace: string; schedule: Pick<Schedule, "reflect"> }, args: string[]): string {
  if (args[0] !== "topics") throw new Error(B.brain.reflectUsage);
  const path = join(cfg.workspace, cfg.schedule.reflect?.file ?? REFLECT_DEFAULTS.file);
  const i = args.indexOf("--set");
  if (i >= 0) {
    const from = args[i + 1];
    if (!from) throw new Error(B.brain.reflectUsage);
    writeTopics(path, readFileSync(from, "utf8"));
    return B.brain.reflectListSet(path, readTopics(path).length);
  }
  return existsSync(path) ? readFileSync(path, "utf8").trimEnd() : B.brain.reflectNoList(path);
}
