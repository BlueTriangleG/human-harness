// The owner's app's hands on a role's bridged channels (WhatsApp, QQ): the console's channel routes call these, behind the
// owner's token. Nothing on hhd's control socket or in the role's tools, so the role has no call for them (as
// src/config-write.ts). They run what hh channels runs (src/channels/setup.ts), the config written the app's way
// (writeConfigFile: a backup, the mode, a repair log line of keys, never values, and hhd restarting once calm).
// What goes back: never a secret (QQ's app secret and WhatsApp's login are written, never read back); the owner's ids
// and numbers by their last four only; the pairing code in startPairing's answer only (not logged, kept or read back);
// of a bridge, times only (never who or what).
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { launchdLabels, type Config } from "../config.ts";
import { writeConfigFile } from "../config-write.ts";
import { R } from "../lang/index.ts";
import { install } from "../modules/doctor.ts";
import { loadModules } from "../modules/load.ts";
import { appendEvent } from "../repair/log.ts";
import { services, type ServiceManager } from "../services/index.ts";
import { unlink, type Connect } from "../../bridge/whatsapp/link.ts";
import { bridgeSocket, bridgeStatus } from "./bridge.ts";
import { addChannel, BRIDGE_APPS, pairWhatsApp, restartBridge, takeChannel, whatsappLinked, type AddOptions, type ConfigPut } from "./setup.ts";

type No = { ok: false; why: string };
const now = (): string => new Date().toISOString();
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** An id or a number as the page gets it: its last four */
export const lastFour = (id: string): string => (id.length > 4 ? `…${id.slice(-4)}` : id);
/** text with each id by its last four and each secret gone */
const hide = (text: string, ids: readonly string[], secrets: readonly string[] = []): string =>
  secrets.filter(Boolean).reduce((t, s) => t.split(s).join("…"), ids.filter((i) => i.length > 4).reduce((t, i) => t.split(i).join(lastFour(i)), text));
const configFile = (): string | undefined => process.env.HH_CONFIG;
/** A channel's name goes into paths and labels: letters, digits, _ and - only, or the call is refused before anything */
const badName = (name: string | undefined): No | null => (name === undefined || /^[A-Za-z0-9_-]+$/.test(name) ? null : { ok: false, why: "a channel's name is letters, digits, _ and - only" });
const putApp = (cfg: Config, by: string): ConfigPut => (file, raw, keys) => writeConfigFile(cfg, file, raw, { by, keys }).backup;
const prefix = (cfg: Pick<Config, "launchd">): string => launchdLabels(cfg).hhd.replace(/\.hhd$/, "");
/** the role's channels as its config file says now (the console's own cfg is from its start) */
const channelsNow = (): Record<string, { via?: string }> => {
  try { return (JSON.parse(readFileSync(configFile() ?? "", "utf8")) as { channels?: Record<string, { via?: string }> }).channels ?? {}; } catch { return {}; }
};

/** A connect's install (hh modules install's: the bridge's packages, its job started), one at a time per role */
export interface Install { state: "installing" | "done" | "failed"; startedAt: string; endedAt?: string; lines: string[] }
const installs = new Map<string, Install>();
export const installState = (cfg: Pick<Config, "stateDir">): Install | null => installs.get(cfg.stateDir) ?? null;
type Installer = { reload: () => Config; install?: () => Promise<{ lines: string[]; failed: boolean }> };

/**
 * hh modules install, started and not waited for (installState says how it goes). connectChannel starts it; after a
 * WhatsApp pairing the console starts it again, since a bridge's job is made only once its device is linked.
 * reload: the role's config as it is now (the console's loadConfig), for the install to see the channel's module on.
 */
export function startInstall(cfg: Pick<Config, "stateDir">, x: Installer, clean: (t: string) => string = (t) => t): { ok: true; install: "installing" } | No {
  if (installState(cfg)?.state === "installing") return { ok: false, why: "an install is running: wait for it to end" };
  const job: Install = { state: "installing", startedAt: now(), lines: [] };
  installs.set(cfg.stateDir, job);
  const run = x.install ?? (async () => { const c = x.reload(); return install(c, await loadModules(c)); });
  void run().then((res) => { job.lines = res.lines.map(clean); job.state = res.failed ? "failed" : "done"; }, (e: unknown) => { job.lines = [clean(msg(e))]; job.state = "failed"; })
    .finally(() => { job.endedAt = now(); });
  return { ok: true, install: "installing" };
}

/**
 * Connect a channel: the bridge's file, the role's config, the owner's id in the people list (hh channels add), then the
 * install started (startInstall). o.appSecret is QQ's, from the page. WhatsApp's bridge starts only once a device is
 * linked: connect, wait for the install (it brings the packages pairing needs), pair, then startInstall again.
 */
export function connectChannel(cfg: Config, appName: string, o: AddOptions, x: { by: string } & Installer): { ok: true; channel: string; done: string[]; todo: string[]; install: "installing" } | No {
  const app = BRIDGE_APPS[appName];
  const file = configFile();
  if (!app) return { ok: false, why: `HH has no bridge for ${appName}` };
  if (!file) return { ok: false, why: "no config file (HH_CONFIG)" };
  const named = badName(o.name);
  if (named) return named;
  if (installState(cfg)?.state === "installing") return { ok: false, why: "an install is running: wait for it to end" };
  const clean = (t: string): string => hide(t, [...o.allow, ...o.groupAllow, ...(o.ownerId ? [o.ownerId] : [])], o.appSecret ? [o.appSecret] : []);
  let r: { done: string[]; todo: string[] };
  try { r = addChannel(cfg, file, app, o, putApp(cfg, x.by)); } catch (e) { return { ok: false, why: clean(msg(e)) }; }
  startInstall(cfg, x, clean);
  return { ok: true, channel: o.name ?? app.channel, done: r.done.map(clean), todo: r.todo.map(clean), install: "installing" };
}

/** A WhatsApp pairing: one per channel at a time, given up after 10 minutes, or when stopped. The code is not in it */
export interface Pairing { state: "waiting" | "linked" | "failed" | "stopped"; startedAt: string; endedAt?: string; phone: string; why?: string }
const pairings = new Map<string, Pairing & { stop: AbortController }>();
const PAIR_MS = 10 * 60_000;
const pairKey = (cfg: Pick<Config, "stateDir">, channel?: string): string => `${cfg.stateDir}\0${channel ?? BRIDGE_APPS.whatsapp!.channel}`;

/** Start linking WhatsApp by pairing code: the answer has the code (8 characters) once WhatsApp gives it; the wait goes on */
export function startPairing(cfg: Pick<Config, "stateDir">, phone: string, o: { name?: string; connect?: Connect; settleMs?: number; limitMs?: number } = {}): Promise<{ ok: true; code: string; channel: string; phone: string } | No> {
  const named = badName(o.name);
  if (named) return Promise.resolve(named);
  const channel = o.name ?? BRIDGE_APPS.whatsapp!.channel;
  if (pairings.get(pairKey(cfg, channel))?.state === "waiting") return Promise.resolve({ ok: false, why: "a pairing is waiting already: stop it first" });
  const p: Pairing & { stop: AbortController } = { state: "waiting", startedAt: now(), phone: lastFour(phone.replace(/\D/g, "")), stop: new AbortController() };
  pairings.set(pairKey(cfg, channel), p);
  const limit = setTimeout(() => { p.why = "not linked within 10 minutes"; p.stop.abort(); }, o.limitMs ?? PAIR_MS);
  return new Promise((resolve) => {
    pairWhatsApp(cfg.stateDir, channel, phone, {
      onCode: (code) => resolve({ ok: true, code, channel, phone: p.phone }), stop: p.stop.signal,
      ...(o.connect ? { connect: o.connect } : {}), ...(o.settleMs === undefined ? {} : { settleMs: o.settleMs }),
    }).then(() => { p.state = "linked"; }, (e: unknown) => {
      p.state = p.stop.signal.aborted ? "stopped" : "failed";
      p.why ??= hide(msg(e), [phone, phone.replace(/\D/g, "")]);
      resolve({ ok: false, why: p.why });
    }).finally(() => { clearTimeout(limit); p.endedAt = now(); });
  });
}
/** How the pairing goes (none: never started here), and whether the channel has a login now */
export function pairingState(cfg: Pick<Config, "stateDir">, name?: string): Omit<Partial<Pairing>, "state"> & { state: Pairing["state"] | "none"; linked: boolean } {
  if (badName(name)) return { state: "none", linked: false };
  const p = pairings.get(pairKey(cfg, name));
  const linked = whatsappLinked(cfg.stateDir, name ?? BRIDGE_APPS.whatsapp!.channel);
  if (!p) return { state: "none", linked };
  return { state: p.state, startedAt: p.startedAt, phone: p.phone, ...(p.endedAt ? { endedAt: p.endedAt } : {}), ...(p.why ? { why: p.why } : {}), linked };
}
export function stopPairing(cfg: Pick<Config, "stateDir">, name?: string): boolean {
  if (badName(name)) return false;
  const p = pairings.get(pairKey(cfg, name));
  if (p?.state !== "waiting") return false;
  p.why = "stopped by the owner";
  p.stop.abort();
  return true;
}

/** hh channels restart: launchd starts the bridge again (restarted false: none was running) */
export function restartChannel(cfg: Pick<Config, "stateDir">, name: string): { ok: true; restarted: boolean | null } | No {
  const named = badName(name);
  if (named) return named;
  if (channelsNow()[name]?.via !== "bridge") return { ok: false, why: `${name} is not a channel of this role that goes over a bridge` };
  return { ok: true, restarted: restartBridge(cfg.stateDir, name) };
}

/**
 * Disconnect: hh channels remove. Nothing is deleted: what the channel kept moves to keptIn. login: where WhatsApp's login
 * is now (the phone still lists this device), secret: where QQ's bridge file with its app secret is now.
 */
export async function disconnectChannel(cfg: Config, name: string, x: { by: string; svc?: ServiceManager }): Promise<{ ok: true; done: string[]; keptIn: string | null; login: string | null; secret: string | null; phoneStillLinked: boolean } | No> {
  const named = badName(name);
  if (named) return named;
  const file = configFile();
  if (!file) return { ok: false, why: "no config file (HH_CONFIG)" };
  const linked = whatsappLinked(cfg.stateDir, name);
  const qq = Object.values(BRIDGE_APPS).some((a) => a.app === "qq" && ((cfg.modules?.[a.module] as { channel?: string } | undefined)?.channel ?? a.channel) === name);
  try {
    const t = await takeChannel(cfg, file, name, x.svc ?? services(), putApp(cfg, x.by));
    const moved = (f: string): string | null => (t.moved.includes(f) ? join(t.to, f) : null);
    return { ok: true, done: t.done, keptIn: t.moved.length ? t.to : null, login: linked ? moved(basename(t.auth)) ?? t.auth : null, secret: qq ? moved(`${name}.json`) : null, phoneStillLinked: linked };
  } catch (e) { return { ok: false, why: msg(e) }; }
}

/**
 * Log out and delete a disconnected channel's login: WhatsApp's device logged out first (the phone drops it; when that
 * cannot be done, phoneStillLinked), then <stateDir>/channels/<name>.auth, its bridge file (QQ's secret is in it) and
 * what earlier disconnects left of it in removed-*. Every path is checked to be under <stateDir>/channels once links are
 * resolved, or nothing at all is done. A login a bridge file names outside the state directory is left: left says where.
 */
export async function deleteLogin(cfg: Config, name: string, x: { by: string; connect?: Connect; ms?: number }): Promise<{ ok: true; deleted: number; loggedOut: number; phoneStillLinked: boolean; left: string[] } | No> {
  const named = badName(name);
  if (named) return named;
  if (channelsNow()[name] || await bridgeStatus(bridgeSocket(cfg.stateDir, name), 2_000)) return { ok: false, why: `${name} is still connected: disconnect it first` };
  const dir = join(cfg.stateDir, "channels");
  if (!existsSync(dir)) return { ok: true, deleted: 0, loggedOut: 0, phoneStillLinked: false, left: [] };
  const there = (p: string): boolean => { try { lstatSync(p); return true; } catch { return false; } };
  const ours = (f: string): boolean => f.startsWith(`${name}.`) || f.startsWith(`${prefix(cfg)}.bridge.${name}.`);
  const removed = readdirSync(dir).filter((f) => /^removed-\d{14}$/.test(f)).map((f) => join(dir, f));
  const targets = [...[`${name}.auth`, `${name}.json`].map((f) => join(dir, f)).filter(there), ...removed.flatMap((d) => readdirSync(d).filter(ours).map((f) => join(d, f)))];
  const base = realpathSync(dir) + sep;
  for (const t of targets) {
    let real = "";
    try { real = realpathSync(t); } catch { /* a link to nothing: not to be told */ }
    if (!real.startsWith(base)) return { ok: false, why: `${t} is not under ${dir} once its links are resolved: nothing was deleted` };
  }
  const left = targets.filter((t) => t.endsWith(`${name}.json`)).flatMap((t) => {
    try { const auth = (JSON.parse(readFileSync(t, "utf8")) as { auth?: unknown }).auth; return typeof auth === "string" && !auth.startsWith(join(cfg.stateDir, "channels") + sep) ? [auth] : []; } catch { return []; }
  });
  let loggedOut = 0, failed = 0;
  for (const t of targets.filter((p) => p.endsWith(".auth") && existsSync(join(p, "creds.json")))) {
    if (await unlink({ auth: t, ...(x.connect ? { connect: x.connect } : {}), ...(x.ms === undefined ? {} : { ms: x.ms }) })) loggedOut++; else failed++;
  }
  for (const t of targets) rmSync(t, { recursive: true, force: true });
  for (const d of removed) if (!readdirSync(d).length) rmdirSync(d);
  appendEvent(cfg.stateDir, { kind: "channel", by: x.by, to: name, items: targets, text: R.cli.channelLoginDeleted(name) });
  return { ok: true, deleted: targets.length, loggedOut, phoneStillLinked: failed > 0, left: [...new Set(left)] };
}

/** The last "bridge: in" and sent "bridge: out" times in the last 64 KB of the bridge's job log; null: not found there */
function lastTimes(file: string): { lastIn: string | null; lastOut: string | null } {
  const out = { lastIn: null as string | null, lastOut: null as string | null };
  let text = "";
  try {
    const fd = openSync(file, "r");
    try { const size = fstatSync(fd).size, n = Math.min(size, 65_536), b = Buffer.alloc(n); readSync(fd, b, 0, n, size - n); text = b.toString("utf8"); if (n < size) text = text.slice(text.indexOf("\n") + 1); }
    finally { closeSync(fd); }
  } catch { return out; }
  for (const line of text.split("\n").reverse()) {
    if (out.lastIn && out.lastOut) break;
    if (!line.includes('"bridge: ')) continue;
    try {
      const r = JSON.parse(line) as { t?: string; msg?: string; ok?: boolean };
      if (r.msg === "bridge: in") out.lastIn ??= r.t ?? null;
      if (r.msg === "bridge: out" && r.ok === true) out.lastOut ??= r.t ?? null;
    } catch { /* not a record */ }
  }
  return out;
}

/**
 * Each channel over a bridge (and each one whose earlier disconnects left copies): connected (null: its bridge does not
 * answer), since when its bridge serves, the last message in and out (null: not known), whether WhatsApp has a login, how
 * many copies earlier disconnects left and the oldest one's date. Times only.
 */
export async function channelsState(cfg: Config): Promise<Array<{ name: string; app: string | null; connected: boolean | null; down?: string; since: string | null; lastIn: string | null; lastOut: string | null; linked?: boolean; removed: number; oldestRemoved: string | null }>> {
  const dir = join(cfg.stateDir, "channels");
  const removed = existsSync(dir) ? readdirSync(dir).filter((f) => /^removed-\d{14}$/.test(f)).sort() : [];
  const left = (name: string): string[] => removed.filter((d) => readdirSync(join(dir, d)).some((f) => f.startsWith(`${name}.`)));
  const bridged = Object.entries(channelsNow()).filter(([, c]) => c.via === "bridge").map(([n]) => n);
  const names = [...new Set([...bridged, ...removed.flatMap((d) => readdirSync(join(dir, d)).filter((f) => /^[\w-]+\.json$/.test(f)).map((f) => f.slice(0, -5)))])];
  return Promise.all(names.map(async (name) => {
    const app = Object.values(BRIDGE_APPS).find((a) => ((cfg.modules?.[a.module] as { channel?: string } | undefined)?.channel ?? a.channel) === name)?.app ?? null;
    const st = bridged.includes(name) ? await bridgeStatus(bridgeSocket(cfg.stateDir, name), 2_000) : null;
    const copies = left(name);
    const stamp = copies[0]?.slice("removed-".length);
    return {
      name, app, connected: st ? st.connected : null, ...(st?.down ? { down: st.down } : {}), since: st?.since ?? null,
      ...lastTimes(join(cfg.stateDir, "logs", `${prefix(cfg)}.bridge.${name}.log`)),
      ...(app === "whatsapp" ? { linked: whatsappLinked(cfg.stateDir, name) } : {}),
      removed: copies.length, oldestRemoved: stamp ? `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}` : null,
    };
  }));
}
