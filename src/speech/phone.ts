// The phone line's recipes (#0152): what a call runs on. `full` is what it has always been (the whole main prefix and a stretch of
// memory as the opening). `fast` is a short context: her handbook for the phone, a digest of who she is (written by her), and a brief
// made for this call (what it is for, the facts to use) or the standing one made ahead of time. All of it is kept under a budget,
// the brief is the only part that is cut, and nothing of the owner's number is let through. The pieces are put together here;
// the brain makes the region (src/brain.ts) and the line talks to it (src/speech/line.ts).
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type { FastCfg } from "../config.ts";
import type { FastClient } from "../kernel/fast.ts";
import { thinkingFor } from "../kernel/fast.ts";
import { estimateTokens } from "../memory/tokens.ts";
import { B } from "../lang/index.ts";

export type Recipe = "full" | "fast";
export const RECIPES: readonly Recipe[] = ["full", "fast"];
export const isRecipe = (x: unknown): x is Recipe => x === "full" || x === "fast";

/** The fast recipe's reasons for end_call: he can say goodbye, or the errand is done (a nuisance is only for a call made for someone else) */
export const FAST_REASONS = ["bye", "done"] as const;

export interface FastParts { manual: string; persona: string; brief: string }

export interface Assembled {
  /** The first block: handbook and persona (the same on every call, so its cache is shared) */
  prefix: string;
  /** The second block: the brief of this call */
  tail: string;
  /** Estimated tokens of both */
  tokens: number;
  /** The brief was cut to fit the budget */
  trimmed: boolean;
}

const digits = (s: string): string => s.replace(/\D/g, "");

/**
 * Take out of a brief every line that carries one of these (a number is told by its last nine digits, so a number written another
 * way still goes; any other string by itself). A brief is written by a model from her memory: this is what stands between it and
 * the one number that must not be said on a call
 */
const LONG_NUMBER = /\d(?:[ \t\-()]?\d){7,}/g;
const DATE = /^\d{4}[-./]\d{1,2}[-./]\d{1,2}$/;

/** Eight or more digits in a run (spaces, hyphens and brackets between them allowed): a phone number, an order number. A date written 2026-11-30 is not one; times, days, prices and counts are shorter or are broken by their own marks */
export function hasLongNumber(text: string): boolean {
  for (const m of text.matchAll(LONG_NUMBER)) if (!DATE.test(m[0].trim())) return true;
  return false;
}

export function scrub(text: string, hide: readonly string[]): { text: string; removed: number } {
  const nums = hide.map((h) => digits(h).slice(-9)).filter((n) => n.length >= 6);
  const strs = hide.filter((h) => digits(h).length < 6 && h.trim().length >= 3);
  let removed = 0;
  const keep = text.split("\n").filter((line) => {
    const hit = nums.some((n) => digits(line).includes(n)) || strs.some((h) => line.includes(h)) || hasLongNumber(line);   // the owner's number in any way it is written, or any long number (review0152: others' numbers in her memory)
    if (hit) removed += 1;
    return !hit;
  });
  return { text: keep.join("\n"), removed };
}

/** Cut a text at paragraph (then line, then character) boundaries so it fits in `tokens`; the head stays */
export function fit(text: string, tokens: number): string {
  if (estimateTokens(text) <= tokens) return text;
  for (const sep of ["\n\n", "\n"]) {
    const parts = text.split(sep);
    while (parts.length > 1 && estimateTokens(parts.join(sep)) > tokens) parts.pop();
    if (estimateTokens(parts.join(sep)) <= tokens) return parts.join(sep);
  }
  let n = text.length;
  while (n > 0 && estimateTokens(text.slice(0, n)) > tokens) n = Math.floor(n * 0.9);
  return text.slice(0, n);
}

/** Put the pieces together under the budget. Handbook and persona are kept whole (they are hers and written once); the brief gets what is left */
export function assembleFast(p: FastParts, o: { budgetTokens: number; hide?: readonly string[] }): Assembled {
  const prefix = [p.manual.trim(), p.persona.trim()].filter(Boolean).join("\n\n");
  const room = Math.max(0, o.budgetTokens - estimateTokens(prefix));
  const clean = scrub(p.brief.trim(), o.hide ?? []).text;
  const brief = fit(clean, room);
  return { prefix, tail: brief, tokens: estimateTokens(prefix) + estimateTokens(brief), trimmed: brief.length < clean.length };
}

const resolveIn = (dir: string, f: string): string => (isAbsolute(f) ? f : join(dir, f));

/** Her digest of who she is; null when the file is missing or empty (the fast recipe is not run without it) */
export function readPersona(stateDir: string, cfg: Pick<FastCfg, "personaFile">): string | null {
  try { return readFileSync(resolveIn(stateDir, cfg.personaFile), "utf8").replace(/<!--[\s\S]*?-->/g, "").trim() || null; } catch { return null; }   // a note to herself in an HTML comment is not part of the digest the model reads
}

export interface StandingBrief { text: string; madeAt: number | null }

/** The brief made ahead of time: its text and when it was made (the file's own time); null when there is none */
export function readStanding(stateDir: string, cfg: Pick<FastCfg, "briefFile">): StandingBrief | null {
  const f = resolveIn(stateDir, cfg.briefFile);
  try {
    const text = readFileSync(f, "utf8").trim();
    return text ? { text, madeAt: statSync(f).mtimeMs } : null;
  } catch { return null; }
}

/** Write the standing brief (a temporary file, then rename: a call that opens meanwhile reads the old one whole) */
export function writeStanding(stateDir: string, cfg: Pick<FastCfg, "briefFile">, text: string): string {
  const f = resolveIn(stateDir, cfg.briefFile);
  if (!existsSync(dirname(f))) mkdirSync(dirname(f), { recursive: true });
  const tmp = `${f}.tmp`;
  writeFileSync(tmp, text.trim() + "\n");
  renameSync(tmp, f);
  return f;
}

/** #0165: the brief made for the last call, kept next to the standing one (each call writes over it): what the call was given, to read afterwards */
export function writeLastBrief(stateDir: string, cfg: Pick<FastCfg, "briefFile">, text: string): string {
  const f = join(dirname(resolveIn(stateDir, cfg.briefFile)), "brief-last.md");
  if (!existsSync(dirname(f))) mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, text.trim() + "\n");
  return f;
}

/** The brief a call is given: what is made for it (the goal and the facts), else the standing one (with its age), else a line saying there is none */
export function briefFor(o: { clock?: string | undefined; goal?: string | undefined; facts?: string | undefined; made?: string | undefined; standing: StandingBrief | null; now: number; staleMs: number; at: (ms: number) => string }): string {
  const F = B.speech.fast;
  const parts: string[] = [];
  if (o.clock) parts.push(F.nowLine(o.clock));   // first, so it is the last thing a cut takes
  if (o.goal) parts.push(F.goalHead(o.goal));
  if (o.made) parts.push(o.made.trim());
  else if (o.standing) {
    parts.push(o.standing.madeAt !== null ? F.standingHead(o.at(o.standing.madeAt)) : "", o.standing.text);
    if (o.standing.madeAt !== null && o.now - o.standing.madeAt > o.staleMs) parts.push(F.staleNote);
  } else parts.push(F.noBrief);
  if (o.facts?.trim()) parts.push(`${F.factsHead}\n${o.facts.trim()}`);
  return parts.filter(Boolean).join("\n\n");
}

/** What the model that writes a brief is given: her recent memory (the end of the main prefix, where the recent and changing part is), cut to a size */
export function briefMaterial(mainPrefix: string, maxChars: number): string {
  return mainPrefix.length <= maxChars ? mainPrefix : mainPrefix.slice(-maxChars);
}

/**
 * Take out of her memory the lines about the phone system, repairs and helpers (B.forms.speech.briefBehind): a brief is background,
 * and what she is working on behind the scenes is not what a call is about. A heading stays; a line that goes takes the lines indented
 * under it with it. How many lines went is counted
 */
export function cleanMaterial(text: string, behind: RegExp): { text: string; dropped: number } {
  let dropped = 0, skipping = false;
  const keep = text.split("\n").filter((line) => {
    if (/^\s*#{1,6}\s/.test(line)) { skipping = false; return true; }
    if (skipping && /^\s{2,}\S/.test(line)) { dropped += 1; return false; }
    skipping = false;
    if (behind.test(line)) { dropped += 1; skipping = true; return false; }
    return true;
  });
  return { text: keep.join("\n"), dropped };
}

/** The brief writer's material: the end of the prefix, cleaned of the behind-the-scenes lines, then cut to a size (the end, the recent part, is kept) */
export function briefSource(mainPrefix: string, o: { maxChars: number; behind: RegExp }): { text: string; dropped: number } {
  const c = cleanMaterial(briefMaterial(mainPrefix, o.maxChars * 2), o.behind);
  return { text: briefMaterial(c.text, o.maxChars), dropped: c.dropped };
}

/**
 * Write a brief: one call to a model, no tools, no thinking. The result is prose (the rules say so), cut to `maxChars`.
 * Throws when the model says nothing
 */
export async function writeBrief(o: { client: FastClient; model: string; owner: string; goal?: string | undefined; material: string; maxChars: number }): Promise<string> {
  const F = B.speech.fast;
  const system = F.briefRules(o.owner, o.maxChars);
  const ask = [o.goal ? F.briefGoalLine(o.goal) : F.briefStandingLine, "", o.material].join("\n");
  const body = { model: o.model, max_tokens: Math.ceil(o.maxChars * 1.2) + 200, thinking: thinkingFor(o.model, "off"), system, messages: [{ role: "user", content: ask }] } as unknown as Anthropic.MessageStreamParams;
  const stream = o.client.messages.stream(body);
  for await (const _ of stream) { /* only the whole message is wanted */ }
  const msg = await stream.finalMessage();
  const text = msg.content.map((c) => (c.type === "text" ? c.text : "")).join("").trim();
  if (!text) throw new Error("empty brief");
  return text.length > o.maxChars ? text.slice(0, o.maxChars) : text;
}

/**
 * #0103b: a phone number as E.164 for comparing two numbers whole: spaces, dashes and brackets go, 00 becomes +, the trunk 0 written
 * after +61 goes (+61 0412… is +61412…), and a number written locally with a leading 0 is taken as +61 (the role's own line is an
 * Australian one). Only used to tell whether a caller is the number she was given to be the owner's (the last digits are not enough:
 * once anyone may ring in, a foreign number that ends the same way would be the owner)
 */
export function e164(n: string): string {
  let s = n.replace(/[\s().-]/g, "");
  if (s.startsWith("00")) s = `+${s.slice(2)}`;
  else if (/^0\d/.test(s)) s = `+61${s.slice(1)}`;
  else if (/^\d/.test(s)) s = `+${s}`;
  return s.replace(/^\+610/, "+61");
}
