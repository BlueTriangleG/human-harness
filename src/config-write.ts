// The one way the owner's app changes a role's instance config (the console's POST /api/config, behind the owner's token;
// nothing on hhd's control socket or in hh, so the role has no call for it): keys of the allowed list, one or a few that
// go together, each checked; the file kept as it was beside it (stamped, its mode), the new one written whole to a file of
// the same mode and renamed into place; a line in the repair log (who, when, which keys, the new file's hash; never a
// value); and a mark that has hhd restart once she is calm to take it up (src/hhd.ts), as a changed OpenAI key does.
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { kernelEnv, type Config } from "./config.ts";
import type { AskOpts } from "./kernel/types.ts";
import { R } from "./lang/index.ts";
import { discover, moduleRoots } from "./modules/load.ts";
import { appendEvent } from "./repair/log.ts";
import { REPO } from "./services/index.ts";

/** what hhd watches: written after a change, newer than its start means restart once calm */
export const configChangedMark = (stateDir: string): string => join(stateDir, "config-changed");
/** the same for a restart the owner asks for in the app with nothing changed (askRestart) */
export const restartAskedMark = (stateDir: string): string => join(stateDir, "restart-asked");

/** The owner asks in the app for hhd to restart once she is calm (the console, behind the owner's token; nothing the role can call) */
export function askRestart(stateDir: string): void { writeFileSync(restartAskedMark(stateDir), `${new Date().toISOString()}\n`); }

const HM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
/** the keys the app may change, each with its check; a module's switch and its declared settings are found per module (moduleCheck) */
const ALLOWED: Record<string, z.ZodTypeAny> = {
  "models.opus": z.string().min(1), "models.sonnet": z.string().min(1), "models.haiku": z.string().min(1),
  "schedule.timezone": z.string().refine((t) => { try { new Intl.DateTimeFormat("en", { timeZone: t }); return true; } catch { return false; } }, "not a time zone"),
  // the organizer counts a day done only after 02:00 (docs/contracts/instance-config.md): a night from then until noon
  "schedule.nightSleep": HM.refine((v) => v >= "02:00" && v < "12:00", "between 02:00 and 12:00"),
  "schedule.focusSlots": z.array(HM),
  "schedule.focusMinutes": z.number().int().min(5).max(240),
  "schedule.wanderEveryMinutes": z.number().int().min(5),
  // the evening reflection (src/reflect.ts): its length is cut to what is left before the sleep, so the two need no check together
  "schedule.reflect.enabled": z.boolean(),
  "schedule.reflect.leadMinutes": z.number().int().min(3).max(120),
  "schedule.reflect.minutes": z.number().int().min(3).max(60),
  lang: z.enum(["zh", "en"]),
};

/** one variable of kernel.env by its name (the page sees names only, so it sets or removes one, never the whole table): a string sets it, null removes it */
const ENV_VAR = /^kernel\.env\.([A-Za-z_][A-Za-z0-9_]*)$/;

/** the models the app offers (a name may be typed too): the tiers' defaults, the role's own, and those HH was tried on */
export function knownModels(cfg: Config): string[] {
  let defaults: string[] = [];
  try { defaults = Object.values((JSON.parse(readFileSync(join(REPO, "config", "default.json"), "utf8")) as { models: Record<string, string> }).models); } catch { /* the role's own then */ }
  return [...new Set([...defaults, cfg.models.opus, cfg.models.sonnet, cfg.models.haiku, "claude-fable-5-2"])];
}

/** modules.<name>.enabled (not a module every role keeps), or a setting the module declares (its config shape) */
async function moduleCheck(cfg: Config, key: string): Promise<z.ZodTypeAny | null> {
  const [top, name, field, ...rest] = key.split(".");
  if (top !== "modules" || !name || !field || rest.length) return null;
  const spec = (await discover(moduleRoots(cfg), cfg.lang ?? "")).find((f) => f.name === name)?.spec;
  if (!spec) return null;
  if (field === "enabled") return spec.required ? null : z.boolean();
  return (spec.config?.shape[field] as z.ZodTypeAny | undefined) ?? null;
}

/**
 * the instance config written whole, as the app writes it (writeConfig, and whatever else the console changes in it, like
 * a channel added or removed): the old file kept beside it (stamped, its mode), the new one written to a file of the same
 * mode and renamed into place, a line in the repair log (who, which keys, the new file's hash; never a value), and the
 * mark that has hhd restart once she is calm. raw: the whole new config; keys: the names of what changed, for the log
 */
export function writeConfigFile(cfg: Config, file: string, raw: Record<string, unknown>, o: { by: string; keys: string[] }): { backup: string } {
  const mode = statSync(file).mode & 0o777;
  const now = new Date();
  const backup = `${file}.bak-${now.toISOString().replace(/[-:T]/g, "").slice(0, 14)}-app`;
  copyFileSync(file, backup);
  chmodSync(backup, mode);
  const text = `${JSON.stringify(raw, null, 2)}\n`;
  writeFileSync(`${file}.new`, text, { mode });
  chmodSync(`${file}.new`, mode);
  renameSync(`${file}.new`, file);
  appendEvent(cfg.stateDir, { kind: "config", by: o.by, to: file, keys: o.keys, sha256: createHash("sha256").update(text).digest("hex"), text: R.cli.configWritten(o.keys.join(", ")) });
  writeFileSync(configChangedMark(cfg.stateDir), `${JSON.stringify({ keys: o.keys, at: now.toISOString() })}\n`);
  return { backup };
}

export type WriteResult = { ok: true; keys: string[]; restart: "calm" } | { ok: false; why: "not-allowed" | "invalid" | "no-config" | "model-failed"; key?: string; detail?: string };

/**
 * changes: { key: value } for one key or a few that go together; all checked before anything is written. by: who
 * (owner-app). A model of a tier is tried first with a one-off call (as the role thinks: its login, its environment;
 * it costs a little): written only when it answers, else its error back, nothing written. ask: the call (tests give theirs)
 */
export async function writeConfig(cfg: Config, changes: Record<string, unknown>, o: { by: string; file?: string; ask?: (opts: AskOpts) => Promise<unknown> }): Promise<WriteResult> {
  const file = o.file ?? process.env.HH_CONFIG;
  if (!file) return { ok: false, why: "no-config" };
  const keys = Object.keys(changes);
  if (!keys.length) return { ok: false, why: "invalid" };
  const values: Record<string, unknown> = {};
  for (const key of keys) {
    const check = ENV_VAR.test(key) ? z.string().nullable() : ALLOWED[key] ?? (await moduleCheck(cfg, key));
    if (!check) return { ok: false, why: "not-allowed", key };
    const r = check.safeParse(changes[key]);
    if (!r.success) return { ok: false, why: "invalid", key, detail: r.error.issues[0]?.message ?? "" };
    values[key] = r.data;
  }
  for (const key of keys.filter((k) => /^models\.(opus|sonnet|haiku)$/.test(k))) {
    const ask = o.ask ?? (async (a: AskOpts) => new (await import("./kernel/sdk.ts")).SdkDriver().ask(a));
    try {
      await ask({ model: String(values[key]), system: "Reply with the word OK.", prompt: "OK?", cwd: cfg.workspace, env: kernelEnv(cfg), claudeExecutable: cfg.kernel.claudeExecutable, timeoutMs: 60_000 });
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e);
      return { ok: false, why: "model-failed", key, detail: /api_error:(\w+)/.exec(msg)?.[1] ?? msg.replace(/^ask failed: /, "").slice(0, 200) };
    }
  }
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  for (const [key, v] of Object.entries(values)) {
    const path = key.split(".");
    let at = raw;
    for (const p of path.slice(0, -1)) at = (at[p] = typeof at[p] === "object" && at[p] !== null && !Array.isArray(at[p]) ? at[p] : {}) as Record<string, unknown>;
    if (v === null) delete at[path.at(-1)!]; else at[path.at(-1)!] = v;
  }
  writeConfigFile(cfg, file, raw, { by: o.by, keys });
  return { ok: true, keys, restart: "calm" };
}
