// The runner's call (#0136, step 1): a call she sends someone else to make. The mouth on it is given a task card and a short set
// of rules and nothing else: no persona, no memory, no central tail, no recall, no hand_off. It is its own Region over an empty
// central of its own, so the persona, the memory and what the other regions did cannot get in by any road (the prefix, the opening,
// the new records a wake carries, the tool results). What it says and what is said to it go into the real central as the runner's;
// when the call is over a receipt is written from the words and main is told.
// Step 1 calls only the owner's own number (the rule is here, not in the phone's allow list).
import { z } from "zod";
import type { SpeechCfg } from "../config.ts";
import type { Logger } from "../log.ts";
import type { KernelDriver, KernelEvent } from "../kernel/types.ts";
import type { Kind } from "../memory/central.ts";
import { CentralMemory } from "../memory/central.ts";
import { estimateTokens } from "../memory/tokens.ts";
import { openDb } from "../store/db.ts";
import { Region } from "../regions/region.ts";
import type { RegionSpec } from "../regions/specs.ts";
import { B } from "../lang/index.ts";
import { SpeechLine, turnCost } from "./line.ts";
import type { Ledger } from "./ledger.ts";

/** The card: who to call, what to get done, how far to give way, what never to say, what name and phone to leave, how long, what language */
const Text = z.string().trim().min(1).max(400);
const Card = z.object({
  to: z.object({ name: Text, number: z.string().trim().regex(/^\+[\d\s()-]{6,24}$/, "to.number must be a number with + and its country code") }).strict(),
  for: Text,
  goal: Text,
  giveWay: Text,
  never: z.array(Text).min(1).max(20),
  leave: z.object({ name: Text, phone: Text.nullable() }).strict(),
  doneWhen: Text,
  maxMinutes: z.number().int().min(1).max(10),
  lang: z.literal("zh", { message: "step 1 is Chinese only (lang: \"zh\")" }),
}).strict();
export type Card = z.infer<typeof Card>;

export const digits = (s: string): string => s.replace(/\D/g, "");
/** The last nine digits are what a number is told by (written with its country code, or with a 0 in front) */
export const numberIn = (text: string, number: string): boolean => {
  const n = digits(number).slice(-9);
  return n.length >= 6 && digits(text).includes(n);
};
const same = (a: string, b: string): boolean => a.replace(/[\s()-]/g, "") === b.replace(/[\s()-]/g, "");

/**
 * Check a card. `owner` is the owner's number as the people list has it. The one rule of step 1 is here: the card's number must
 * be the owner's; nothing in the phone's allow list can widen that. The owner's number written anywhere else in the card (goal,
 * give-way, a name) is refused too, or it would be put in front of the mouth
 */
export function parseCard(raw: unknown, owner: string | null): { ok: true; card: Card } | { ok: false; error: string } {
  const R = B.speech.runner;
  const p = Card.safeParse(raw);
  if (!p.success) return { ok: false, error: R.badCard(p.error.issues.map((i) => `${i.path.join(".") || "(card)"}: ${i.message}`).join("; ")) };
  const card = p.data;
  if (!owner || !same(card.to.number, owner)) return { ok: false, error: R.notOwner };
  const texts = [card.to.name, card.for, card.goal, card.giveWay, card.doneWhen, card.leave.name, card.leave.phone ?? "", ...card.never];
  if (texts.some((t) => numberIn(t, owner))) return { ok: false, error: R.badCard("the owner's number is written in the card (it is not given to the mouth; the card's number is only dialled)") };
  return { ok: true, card };
}

const view = (c: Card) => ({ who: c.to.name, forWhom: c.for, goal: c.goal, giveWay: c.giveWay, doneWhen: c.doneWhen, leaveName: c.leave.name, leavePhone: c.leave.phone, never: c.never, maxMinutes: c.maxMinutes });
/** What the mouth is given to start from (its system prompt): the rules and the card, the number is not in it */
export const runnerPrefix = (c: Card): string => B.speech.runner.rules(view(c));

/** Everything the model is given for one call, for `--dry`: the same text the session is opened with */
export function runnerDry(c: Card): string {
  return [`# system\n${runnerPrefix(c)}`, "# tools\nend_call", `# when the call connects and he has not spoken\n${B.speech.runner.greetCue}`, ""].join("\n\n");
}

/** What the brain gives the runner's line to be made */
export interface RunnerEnv {
  cfg: () => SpeechCfg;
  driver: KernelDriver;
  /** The speech region's spec: the model's tier, its outlet and the like (its role text and its tools are not kept) */
  spec: RegionSpec;
  model: string;
  fallbackModel?: string;
  region: { cwd: string; permissionMode: string; render: { maxItemChars: number; timezone: string } };
  ledger: Ledger;
  /** Into the real central, as the runner's */
  record: (kind: Kind, text: string, meta: Record<string, unknown>) => void;
  /** Tell main (after its turn, not cutting in) */
  tell: (text: string) => void;
  owner: () => string;
  /** The owner's number: a line handed to the runner with it in it is not handed over */
  ownerNumber: string;
  now: () => number;
  later: (fn: () => void, ms: number) => void;
  log: Logger;
  /** The call is over: the brain lets go of the line */
  closed: () => void;
}

/** A Region that has nothing but what it is given: its own empty central, no labels */
function bare(env: RunnerEnv, id: string, prefix: string, tools: ReturnType<SpeechLine["tools"]>, onEvent: (ev: KernelEvent) => void, spokenCount?: () => number): Region {
  const { fallbackNote: _fn, introFromMain: _ifm, ...rest } = env.spec;
  const spec: RegionSpec = { ...rest, id, label: "", roleText: "", tools: tools.map((t) => t.name), introInSystem: true };
  return new Region(spec, {
    driver: env.driver, central: new CentralMemory(openDb(":memory:"), env.now), labeler: () => "",
    render: { maxItemChars: env.region.render.maxItemChars, timezone: env.region.render.timezone },
    model: env.model, ...(env.fallbackModel ? { fallbackModel: env.fallbackModel } : {}),
    cwd: env.region.cwd, permissionMode: env.region.permissionMode,
    tools, prefix: () => prefix, tailTokens: 0, now: env.now,
    ...(spokenCount ? { spokenCount } : {}),
    onEvent: (_r, ev) => { onEvent(ev); },
    log: env.log.child("runner"),
  });
}

/** The runner's phone line for one card */
export function makeRunnerLine(card: Card, env: RunnerEnv): SpeechLine {
  const R = B.speech.runner;
  const prefix = runnerPrefix(card);
  const words: Array<{ by: "runner" | "them"; text: string }> = [];
  let region: Region;
  const line = new SpeechLine({
    cfg: env.cfg, region: () => region, model: () => env.model, owner: env.owner,
    record: (kind, text, meta) => {
      if (kind === "say") words.push({ by: "runner", text });
      if (kind === "input") words.push({ by: "them", text });
      env.record(kind, kind === "input" ? R.heardAs(card.to.name, text) : text, meta);
    },
    handOff: () => false, callEnded: () => {}, whatsapp: async () => ({ ok: false, out: "runner" }),
    ledger: env.ledger, prefixTokens: () => estimateTokens(prefix), tokensFrom: () => 0,
    now: env.now, later: env.later, log: env.log.child("speech"),
    runner: {
      who: card.to.name, startNote: R.startNote(card.to.name, card.goal), maxMs: card.maxMinutes * 60_000,
      checkHint: (text) => (numberIn(text, env.ownerNumber) ? R.hintBlocked : null),
      onEnd: (e) => {
        env.closed();
        void receipt(e).catch((err: unknown) => { env.log.warn("speech runner: receipt failed", { error: String(err).slice(0, 200) }); });
      },
    },
  });
  region = bare(env, "runner", prefix, line.tools(), (ev) => { line.intercept(ev); }, () => line.spokenCount());

  const talk = (): string => words.map((w) => `${w.by === "runner" ? R.receiptSaid : R.receiptHeard}：${w.text}`).join("\n");

  /** After the call: a receipt from the words, by a writer that is given the card's goal and the words and nothing else */
  async function receipt(e: { call: number; why: string; minutes: number; lines: number }): Promise<void> {
    const cfg = env.cfg();
    const said: string[] = [];
    let end: Extract<KernelEvent, { type: "turn-end" }> | null = null;
    let finish!: () => void;
    const over = new Promise<void>((r) => { finish = r; });
    const writer = bare(env, "runner-receipt", R.receiptRules(view(card)), [], (ev) => {
      if (ev.type === "say") said.push(ev.text);
      if (ev.type === "turn-end") { end = ev; finish(); }
    });
    env.later(finish, RECEIPT_WAIT_MS);
    const body = talk();
    let why = "";
    try { writer.wake(body); await over; } catch (err) { why = String(err).slice(0, 120); }
    await writer.close().catch(() => {});
    const t = end as Extract<KernelEvent, { type: "turn-end" }> | null;
    if (t?.total) env.ledger.add(turnCost(cfg.prices[env.model] ?? cfg.prices[cfg.fallbackModel]!, t.total), 0);
    const text = said.join("").trim();
    const foot = R.receiptFoot(e.minutes, e.lines, R.endWhy[e.why] ?? R.endWhy.other!);
    const out = t?.ok && text ? `${text}\n${foot}` : `${R.receiptFailed(why || t?.error || "no answer")}\n${body}\n${foot}`;
    env.record("note", out, { runner: true, receipt: true, call: e.call });
    env.tell(R.doneWake(card.to.name, out));
  }

  return line;
}

/** The receipt writer is given this long to answer */
const RECEIPT_WAIT_MS = 30_000;
