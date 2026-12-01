// What a role needs around it to run, read in one go (hh env, the control command env, the console's environment page):
// one item a thing, in ten groups, each ok, to set up, broken, not known or off (a module the role has not turned on: not
// checked, only what it is for), with what fills its sentence and how to fix it (an action of the app, or a command).
// Light items read files and hhd's status; heavy ones start a process or go to the network, and run only when asked for
// (deep): otherwise they are "unknown". One deep read at a time per role and language, kept a few minutes; how long one
// takes is estimated from the last (deepSeconds). Every sentence is in the language asked for, without switching the pack
// the role reads. A secret's value is never read out, only whether there is one; a person's id only by its last four characters.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { launchdLabels, type Config } from "./config.ts";
import { bridgeSocket, bridgeStatus } from "./channels/bridge.ts";
import { bridgeFile, whatsappAuth } from "./channels/setup.ts";
import { claudeLogin } from "./claude-login.ts";
import { adminAccount } from "./console/owner.ts";
import { fromPack, langCode } from "./lang/index.ts";
import { loadOpenAIKey } from "./memory/events/embed.ts";
import { secretsFile } from "./openai.ts";
import { checkModule, modeOf } from "./modules/doctor.ts";
import { loadModules, moduleText } from "./modules/load.ts";
import { REFLECT_DEFAULTS, readTopics } from "./reflect.ts";
import { builtFromHere, humanFromHere, humanKnowsHh } from "./services/app.ts";
import { REPO, services } from "./services/index.ts";
import { latestOnNpm, newer, upgradable } from "./upgrade.ts";

export type EnvGroup = "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H" | "I" | "J";
export type EnvState = "ok" | "setup" | "broken" | "unknown" | "off";
export interface EnvItem {
  group: EnvGroup;
  /** dotted and stable: claude.login, channel.whatsapp, module.night …; the sentence is B.env[family](state, fill), family the part before the first dot when the rest is a name */
  key: string;
  state: EnvState;
  /** it starts a process or goes to the network: run only when asked for (deep) */
  heavy?: true;
  fill?: Record<string, string | number | boolean>;
  fix?: { app: string } | { command: string };
  text: string;
}
/** deepSeconds: about how long a deep read takes now, from the last one's timings (null: not known yet; each module's own check may take up to 30 s) */
export interface EnvReadout { items: EnvItem[]; checkedAt: number; deep: boolean; deepSeconds: number | null }
/** what a sentence of B.env is made with: a time (ms) in the role's zone, a size in bytes */
export interface EnvFmt { time(ms: number): string; bytes(n: number): string }

/** hhd's status as the control command status answers it (absent: hhd is not answering) */
type Status = { claudeAuth?: { failing: boolean; since?: number; turns?: number }; thinking?: { failing: boolean; kind?: string; code?: string; since?: number; turns?: number }; quotaUsed?: { fiveHour: number | null; sevenDay: number | null }; startedAt?: number } & Record<string, unknown>;

const GB = 1024 ** 3;
const run = (cmd: string, args: string[], ms = 10_000): Promise<string | null> =>
  new Promise((res) => { execFile(cmd, args, { timeout: ms }, (e, out) => res(e ? null : String(out).trim())); });
const size = (p: string): number => {
  try {
    const s = statSync(p);
    return s.isDirectory() ? readdirSync(p).reduce((n, f) => n + size(join(p, f)), 0) : s.size;
  } catch { return 0; }
};
/** a command to type as it is: this HH's own hh with this role's instance config (the role's short command takes only what to say) */
const tilde = (p: string): string => (p.startsWith(`${homedir()}/`) ? `~${p.slice(homedir().length)}` : p);
const hh = (args: string): string => `${process.env.HH_CONFIG ? `HH_CONFIG=${tilde(process.env.HH_CONFIG)} ` : ""}${tilde(join(REPO, "bin", "hh"))} ${args}`;
const mode = (p: string): number | null => { try { return statSync(p).mode & 0o777; } catch { return null; } };
const free = (p: string): number | null => { try { const s = statfsSync(p); return s.bavail * s.bsize; } catch { return null; } };
/** the load guard's lines (load.py): under 25 GB free is tight, under 10 GB dangerous */
const diskState = (bytes: number | null): EnvState => bytes === null ? "unknown" : bytes < 10 * GB ? "broken" : bytes < 25 * GB ? "setup" : "ok";

/** who may write to the role on a bridged channel: how many people in private and in groups, each by the last four characters of the id ("*": anyone) */
function allowed(stateDir: string, name: string): EnvItem["fill"] {
  let f: { allowFrom?: unknown; groupAllowFrom?: unknown };
  try { f = JSON.parse(readFileSync(bridgeFile(stateDir, name), "utf8")) as typeof f; } catch { return {}; }
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
  const tails = (l: string[]): string => l.filter((x) => x !== "*").map((x) => `…${x.slice(-4)}`).join(", ");
  const dm = list(f.allowFrom), group = list(f.groupAllowFrom);
  return { dm: dm.filter((x) => x !== "*").length, dmTails: tails(dm), dmAnyone: dm.includes("*"), group: group.filter((x) => x !== "*").length, groupTails: tails(group), groupAnyone: group.includes("*") };
}

const timingsFile = (stateDir: string): string => join(stateDir, "env-timings.json");
const DEEP_KEEP_MS = 3 * 60_000;
/** the deep reads under way or kept, by role and language: a second asker gets the same one */
const deepRuns = new Map<string, { p: Promise<EnvReadout>; done: number | null }>();

/**
 * The readout. deep: the heavy items too, one run at a time per role and language: an asker while one runs, or within
 * DEEP_KEEP_MS of its end, gets that one (checkedAt says when), unless fresh (then a finished one is not reused).
 * lang: the language of the sentences (the pack in use when unset).
 */
export function envReadout(cfg: Config, o: { deep?: boolean; fresh?: boolean; lang?: string; status?: Status | null; self?: "console" } = {}): Promise<EnvReadout> {
  if (o.deep !== true) return read(cfg, o);
  const key = `${cfg.stateDir}\0${o.lang || langCode()}`;
  const had = deepRuns.get(key);
  if (had && (had.done === null || (!o.fresh && Date.now() - had.done < DEEP_KEEP_MS))) return had.p;
  const mine = { p: read(cfg, o), done: null as number | null };
  deepRuns.set(key, mine);
  mine.p.then(() => { mine.done = Date.now(); }, () => { if (deepRuns.get(key) === mine) deepRuns.delete(key); });
  return mine.p;
}

async function read(cfg: Config, o: { deep?: boolean; lang?: string; status?: Status | null; self?: "console" }): Promise<EnvReadout> {
  const deep = o.deep === true, st = o.status ?? null, lang = o.lang || langCode();
  // the time each heavy part took (ms), and the parts a deep read would run now
  const took: Record<string, number> = {}, heavyParts = ["claude.version", "claude.login", "jobs", "version.npm"];
  const timed = async <T>(part: string, f: () => Promise<T>): Promise<T> => { const t0 = Date.now(); try { return await f(); } finally { took[part] = Date.now() - t0; } };
  const items: Array<Omit<EnvItem, "text">> = [];
  // a command to fix it only when there is something to fix; an app action (a setting to change) always
  const add = (group: EnvGroup, key: string, state: EnvState, fill?: EnvItem["fill"], fix?: EnvItem["fix"], heavy?: true): void => {
    const keep = fix && ("app" in fix || state === "setup" || state === "broken");
    items.push({ group, key, state, ...(heavy ? { heavy } : {}), ...(fill ? { fill } : {}), ...(keep ? { fix } : {}) });
  };
  const exe = cfg.kernel.claudeExecutable;

  // A thinking: Claude Code, its login, the models, its environment's names, the quota
  add("A", "claude.exe", exe && !existsSync(exe) ? "broken" : "ok", { path: exe ?? "" });
  const version = deep ? await timed("claude.version", () => run(exe ?? "claude", ["--version"])) : null;
  add("A", "claude.version", !deep ? "unknown" : version ? "ok" : "broken", version ? { version: version.split(" ")[0]! } : undefined, undefined, true);
  const login = deep ? await timed("claude.login", () => claudeLogin(exe ?? "claude")) : null;
  add("A", "claude.login", !login || login.kind === "unknown" ? "unknown" : login.kind === "none" ? "broken" : "ok",
    login ? { kind: login.kind, ...(login.plan ? { plan: login.plan } : {}) } : undefined, login?.kind === "none" ? { app: "claude-login" } : undefined, true);
  const auth = st?.claudeAuth;
  add("A", "claude.auth", !st ? "unknown" : auth?.failing ? "broken" : "ok", auth?.failing ? { since: auth.since ?? 0, turns: auth.turns ?? 0 } : undefined, auth?.failing ? { app: "claude-login" } : undefined);
  const stuck = st?.thinking?.failing && st.thinking.kind === "error" ? st.thinking : null;
  add("A", "thinking", !st ? "unknown" : stuck ? "broken" : "ok", stuck ? { code: stuck.code ?? "", since: stuck.since ?? 0, turns: stuck.turns ?? 0 } : undefined, stuck ? { app: "config" } : undefined);
  for (const tier of ["opus", "sonnet", "haiku"] as const) add("A", `models.${tier}`, "ok", { tier, model: cfg.models[tier] }, { app: "config" });
  if (cfg.models.byRole && Object.keys(cfg.models.byRole).length) add("A", "models.byRole", "ok", { roles: Object.keys(cfg.models.byRole).join(", ") });
  if (cfg.models.providers && Object.keys(cfg.models.providers).length) add("A", "models.providers", "ok", { names: Object.keys(cfg.models.providers).join(", ") });
  add("A", "kernel.env", "ok", { names: Object.keys(cfg.kernel.env).join(", ") }, { app: "config" });
  const q = st?.quotaUsed;
  add("A", "quota", q && (q.fiveHour !== null || q.sevenDay !== null) ? "ok" : "unknown", q ? { fiveHour: q.fiveHour ?? -1, sevenDay: q.sevenDay ?? -1 } : undefined);

  // B memory and learning
  add("B", "openai.key", loadOpenAIKey(cfg.stateDir) ? "ok" : "setup", undefined, { app: "openai" });
  add("B", "learning.daily", "ok", { usd: cfg.learning.dailyUsd });

  // C channels: a bridge's status over its socket (no process)
  if (!Object.keys(cfg.channels).length) add("C", "channels", "setup", undefined, { command: hh("channels add whatsapp") });
  for (const [name, c] of Object.entries(cfg.channels)) {
    if (c.via !== "bridge") { add("C", `channel.${name}`, "unknown", { name, via: c.via }); continue; }
    const s = await bridgeStatus(bridgeSocket(cfg.stateDir, name), 2_000);
    add("C", `channel.${name}`, !s ? "broken" : s.connected ? "ok" : "broken", { name, ...allowed(cfg.stateDir, name), ...(s ? { since: s.since, ...(s.lastOut ? { lastOut: s.lastOut * 1000 } : {}), ...(s.down ? { down: s.down } : {}) } : {}) },
      s?.connected ? undefined : { command: hh(`channels restart ${name}`) });
    // its file and a WhatsApp login's folder hold the login: the role's account alone reads them
    const file = bridgeFile(cfg.stateDir, name), auth = whatsappAuth(cfg.stateDir, name);
    const fm = mode(file), am = mode(auth);
    const open = [...(fm !== null && fm & 0o077 ? [`chmod 600 ${file}`] : []), ...(am !== null && am & 0o077 ? [`chmod 700 ${auth}`] : [])];
    if (fm !== null) add("C", `bridgefile.${name}`, open.length ? "broken" : "ok", { name }, open.length ? { command: open.join(" && ") } : undefined);
  }

  // D the computer's permissions: only the role's app can tell (its permissions page); whether there is one, here
  add("D", "perm.app", cfg.launchd?.app && existsSync(cfg.launchd.app) ? "ok" : "setup", undefined, cfg.launchd?.app ? { app: "grants" } : { command: hh("modules app") });
  for (const p of ["fda", "screen", "ax"]) add("D", `perm.${p}`, cfg.launchd?.app ? "unknown" : "setup", { which: p }, { app: "grants" });

  // E programs and tools, and F modules: the light part of hh modules doctor (files only); deep, each module's own check too
  const ownNode = join(REPO, "node", "bin", "node");
  const pin = (() => { try { return /^version=(.+)$/m.exec(readFileSync(join(REPO, "bin", "node.pin"), "utf8"))?.[1] ?? ""; } catch { return ""; } })();
  add("E", "node.own", "ok", { own: existsSync(ownNode), pin, running: process.versions.node });
  add("E", "tools.swiftc", existsSync("/Library/Developer/CommandLineTools/usr/bin/swiftc") || existsSync("/Applications/Xcode.app") ? "ok" : "setup", undefined, { command: "xcode-select --install" });
  add("E", "tools.python", existsSync(cfg.tools.python) ? "ok" : "broken", { path: cfg.tools.python }, { command: hh("modules install") });
  // a module that is off is not checked: what it is for (its own words, else its summary)
  try {
    const mods = await loadModules(cfg);
    for (const f of mods.found) {
      const m = modeOf(cfg, f);
      if (m === "off") {
        const about = moduleText(f.dir, lang)("wizardAbout");
        add("F", `module.${f.name}`, "off", { name: f.name, mode: m, about: about === "wizardAbout" ? f.spec?.summary ?? "" : about });
        continue;
      }
      const own = Boolean(f.spec?.check);
      if (own) heavyParts.push(`module.${f.name}`);
      const r = await checkModule(cfg, mods, f, { own: deep, lang });
      if (deep && own) took[`module.${f.name}`] = r.ms;
      const say = (ok: boolean): string => r.items.filter((i) => (i.status === "ok") === ok).map((i) => i.text).join(" / ");
      add("F", `module.${f.name}`, r.status, { name: f.name, mode: m, ...(say(false) ? { problems: say(false) } : {}), ...(say(true) ? { notes: say(true) } : {}) },
        r.items.some((i) => i.install) ? { command: hh("modules install") } : undefined, deep && own ? true : undefined);
    }
  } catch (e) { add("F", "modules", "broken", { error: String(e).slice(0, 200) }); }

  // G services: hhd from its status; the rest from the service manager (it starts launchctl or systemctl)
  // hhd not answering cannot restart itself once calm: the service manager's command that starts it again
  add("G", "service.hhd", st ? "ok" : "broken", st?.startedAt ? { since: st.startedAt } : undefined, st ? undefined : { command: services().restartCommand(launchdLabels(cfg).hhd) });
  if (o.self === "console") add("G", "service.console", "ok");
  if (deep) {
    const jobs = await timed("jobs", () => services().list(`ai.hh.${cfg.id}.`).catch(() => []));
    for (const j of jobs) {
      const here = j.program.some((x) => x.startsWith(`${REPO}/`));
      add("G", `job.${j.label}`, here ? "ok" : "broken", { label: j.label }, here ? undefined : { command: hh("modules install") }, true);
    }
  } else add("G", "jobs", "unknown", undefined, undefined, true);

  // H version and updates
  const mine = (() => { try { return (JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { version: string }).version; } catch { return ""; } })();
  add("H", "version.hh", "ok", { version: mine });
  // npx: the app can upgrade it (npx installed this HH and the owner's npx is there to run it); previous: the version a rollback
  // puts back. A role whose code repair deploys is updated by its deploys: npm is not asked, and no upgrade is offered
  const u = upgradable({ stateDir: cfg.stateDir });
  if (u.deploy) {
    heavyParts.splice(heavyParts.indexOf("version.npm"), 1);
    add("H", "version.npm", "ok", { deploy: true, npx: false });
  } else {
    const latest = deep ? await timed("version.npm", latestOnNpm) : null;
    const behind = Boolean(latest && newer(latest, mine));
    add("H", "version.npm", !deep || !latest ? "unknown" : behind ? "setup" : "ok",
      { npx: u.npx && u.runner !== null, ...(u.previous ? { previous: u.previous } : {}), ...(latest ? { latest } : {}) }, behind ? { command: "npx human-harness" } : undefined, true);
  }
  // the apps: there, and built from this HH's sources (setup: older ones; unknown: built before an app said which)
  const rebuild = cfg.launchd?.app ? { command: hh("modules app --rebuild") } : undefined;
  if (cfg.launchd?.app) {
    const there = existsSync(cfg.launchd.app), from = there ? builtFromHere(cfg.launchd.app) : null;
    add("H", "app.role", !there ? "broken" : from === false ? "setup" : from === null ? "unknown" : "ok", undefined, !there ? { command: hh("modules install") } : from === false ? rebuild : undefined);
  }
  // Human.app is the owner's, built under an account that administers the machine
  if (adminAccount()) {
    const knows = humanKnowsHh(), from = knows ? humanFromHere() : null;
    add("H", "app.human", !knows || from === false ? "setup" : from === null ? "unknown" : "ok", { there: knows }, !knows || from === false ? rebuild : undefined);
  }

  // I basic settings
  add("I", "names", "ok", { me: cfg.names.me, owner: cfg.names.owner });
  add("I", "schedule.timezone", "ok", { timezone: cfg.schedule.timezone }, { app: "config" });
  add("I", "lang", "ok", { lang: cfg.lang ?? "" }, { app: "config" });
  add("I", "schedule.day", "ok", { nightSleep: cfg.schedule.nightSleep, focusSlots: cfg.schedule.focusSlots.join(", "), wander: cfg.schedule.wanderEveryMinutes }, { app: "config" });
  // the evening reflection: its switch and minutes, and its list in the workspace (how many topics, never what they say)
  const rf = { ...REFLECT_DEFAULTS, ...cfg.schedule.reflect };
  add("I", "schedule.reflect", "ok", { on: rf.enabled === true, lead: rf.leadMinutes, minutes: rf.minutes }, { app: "config" });
  const list = join(cfg.workspace, rf.file);
  add("I", "reflect.topics", "ok", { file: rf.file, there: existsSync(list), n: readTopics(list).length }, { app: "config" });

  // J storage and backup
  const sys = free("/"), ws = free(cfg.workspace);
  add("J", "disk.system", diskState(sys), sys !== null ? { free: sys } : undefined);
  if (ws !== null && statSync(cfg.workspace).dev !== statSync("/").dev) add("J", "disk.workspace", diskState(ws), { free: ws });
  add("J", "state.size", "ok", { db: size(join(cfg.stateDir, "hh.db")), logs: size(join(cfg.stateDir, "logs")) });
  const sm = mode(secretsFile(cfg.stateDir));
  if (sm !== null) add("J", "secrets.mode", sm === 0o600 ? "ok" : "broken", { mode: sm.toString(8) }, sm === 0o600 ? undefined : { command: `chmod 600 ${secretsFile(cfg.stateDir)}` });

  const fmt: EnvFmt = {
    time: (ms) => new Date(ms).toLocaleString("en-CA", { timeZone: cfg.schedule.timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).replace(",", ""),
    bytes: (n) => n >= GB ? `${(n / GB).toFixed(1)} GB` : n >= 1024 ** 2 ? `${Math.round(n / 1024 ** 2)} MB` : `${Math.round(n / 1024)} KB`,
  };
  // how long a deep read takes: the last timings of each part it would run; not known while one has never run
  let timings: Record<string, number> = {};
  try { timings = JSON.parse(readFileSync(timingsFile(cfg.stateDir), "utf8")) as Record<string, number>; } catch { /* none yet */ }
  if (deep) { timings = { ...timings, ...took }; try { writeFileSync(timingsFile(cfg.stateDir), `${JSON.stringify(timings)}\n`); } catch { /* an estimate only */ } }
  const deepSeconds = heavyParts.every((k) => typeof timings[k] === "number") ? Math.max(1, Math.ceil(heavyParts.reduce((n, k) => n + timings[k]!, 0) / 1000)) : null;

  const env = fromPack(lang, (p) => p.brain.env) as unknown as Record<string, ((s: EnvState, f: NonNullable<EnvItem["fill"]>, fmt: EnvFmt) => string) | undefined> & { other: (s: EnvState) => string };
  const text = (i: Omit<EnvItem, "text">): string => (env[i.key] ?? env[i.key.split(".")[0]!] ?? env.other)(i.state, i.fill ?? {}, fmt);
  return { items: items.map((i) => ({ ...i, text: text(i) })), checkedAt: Date.now(), deep, deepSeconds };
}
