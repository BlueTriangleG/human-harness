// Setting a bridged channel up for a role, and saying what is still missing. The two bridge modules (modules/whatsapp,
// modules/qq) check their channel through channelCheck; `hh channels add` writes what a person would otherwise write by
// hand (docs/new-role.md step 4). Operator text (what hh channels prints): plain English, not pack text; what is still
// missing is a module's check line, shown on the console's page too, so it is in the language pack (B.modules.channel).
// The owner's app runs the same functions (src/channels/manage.ts), writing the config its own way (put).
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { launchdLabels, type Config } from "../config.ts";
import type { ServiceManager } from "../services/index.ts";
import { B, type LangPack } from "../lang/index.ts";
import type { CheckItem } from "../modules/api.ts";
import { LAYOUT as layout } from "../persona/layout.ts";
import { ownerSenders } from "../repair/instances.ts";
import { GUARD_DIR } from "../repair/machine.ts";
import { bridgeRecord, stopRecorded } from "../repair/restart.ts";
import { link, type Connect } from "../../bridge/whatsapp/link.ts";
import { graph, placeOf, scopesFor, signIn, type Fetch } from "../../bridge/teams/graph.ts";
import { bridgeSocket, bridgeStatus, type BridgeStatus } from "./bridge.ts";

/** A chat app HH has a bridge for: its directory under bridge/, its module, the channel name it goes by, how its sender ids look */
export interface BridgeApp { app: string; module: string; channel: string; sender: RegExp; idHint: string }
export const BRIDGE_APPS: Record<string, BridgeApp> = {
  whatsapp: { app: "whatsapp", module: "whatsapp", channel: "whatsapp", sender: /^\+\d{6,15}$/, idHint: "a phone number, + and digits" },
  qq: { app: "qq", module: "qq", channel: "qqbot", sender: /^[A-Za-z0-9_-]{8,64}$/, idHint: "the sender's openid" },
  teams: { app: "teams", module: "teams", channel: "teams", sender: /^[^@\s]+@[^@\s]+\.[^@\s]+$/, idHint: "a Microsoft 365 sign-in name (name@company)" },
};

/** The bridge's own file: the app's login, the allow lists, a media directory. It holds secrets: 0600 */
export const bridgeFile = (stateDir: string, name: string): string => join(stateDir, "channels", `${name}.json`);

/** Where a WhatsApp channel's login is: what its bridge file names, or <stateDir>/channels/<name>.auth */
export function whatsappAuth(stateDir: string, name: string): string {
  try {
    const auth = (JSON.parse(readFileSync(bridgeFile(stateDir, name), "utf8")) as { auth?: unknown }).auth;
    if (typeof auth === "string" && auth) return auth;
  } catch { /* no bridge file yet: the default */ }
  return join(stateDir, "channels", `${name}.auth`);
}
/** Where a Teams channel's login (its refresh token) is: what its bridge file names */
export const teamsAuth = (stateDir: string, name: string): string => whatsappAuth(stateDir, name);
/** Has this WhatsApp channel a login (a linked device)? */
export const whatsappLinked = (stateDir: string, name: string): boolean => existsSync(join(whatsappAuth(stateDir, name), "creds.json"));

const registryOf = (workspace: string): Record<string, unknown> => {
  try { return JSON.parse(readFileSync(join(workspace, layout.registry), "utf8")) as Record<string, unknown>; } catch { return {}; }
};
const isEntry = (e: unknown): e is { privacy?: string; senders?: unknown[] } => typeof e === "object" && e !== null && !Array.isArray(e);
const ownersOf = (reg: Record<string, unknown>): Array<[string, { privacy?: string; senders?: unknown[] }]> =>
  Object.entries(reg).filter((kv): kv is [string, { privacy?: string; senders?: unknown[] }] => !kv[0].startsWith("_") && isEntry(kv[1]) && kv[1].privacy === "owner");

export interface CheckDeps { status(socket: string): Promise<BridgeStatus | null>; ownerIds(stateDir: string): Record<string, string[]> }
const realDeps: CheckDeps = {
  status: (socket) => bridgeStatus(socket),
  ownerIds: (stateDir) => { try { return ownerSenders(GUARD_DIR, stateDir, process.getuid?.() ?? 0); } catch { return {}; } },
};

/** The sentences channelCheck says, in the language they are shown in (the module context's: the role's, or a page's) */
export type ChannelSay = LangPack["brain"]["modules"]["channel"];

/** What a role's bridged channel still lacks, most basic first; one "ok" line when nothing */
export async function channelCheck(cfg: Pick<Config, "stateDir" | "workspace" | "channels">, name: string, app: BridgeApp, deps: CheckDeps = realDeps, say: ChannelSay = B.modules.channel): Promise<CheckItem[]> {
  const file = bridgeFile(cfg.stateDir, name);
  if (!existsSync(file)) return [{ status: "setup", text: say.notSetUp(name, file, app.app) }];
  const items: CheckItem[] = [];
  if (statSync(file).mode & 0o077) items.push({ status: "broken", text: say.fileOpen(file) });
  const auth = app.app === "qq" ? "" : whatsappAuth(cfg.stateDir, name);
  if (auth && existsSync(auth) && statSync(auth).mode & 0o077) items.push({ status: "broken", text: say.authOpen(auth) });
  if (cfg.channels[name]?.via !== "bridge") items.push({ status: "setup", text: say.notVia(name) });
  const unlinked = app.app === "whatsapp" ? !whatsappLinked(cfg.stateDir, name) : app.app === "teams" && !existsSync(auth);
  const st = await deps.status(bridgeSocket(cfg.stateDir, name));
  if (unlinked) items.push({ status: "setup", text: app.app === "teams" ? say.teamsUnlinked(name) : say.unlinked });
  else if (!st) items.push({ status: "broken", text: say.noAnswer(name) });
  else if (st.down) items.push({ status: "setup", text: say.down(name, st.down, app.app) });
  else if (!st.connected) items.push({ status: "broken", text: say.notConnected(name) });
  const owners = ownersOf(registryOf(cfg.workspace));
  if (!owners.some(([, e]) => (e.senders ?? []).some((s) => app.sender.test(String(s).replace(/^qqbot:c2c:/i, "")))))
    items.push({ status: "setup", text: say.noOwner(name, layout.registry, app.app) });
  if (!(deps.ownerIds(cfg.stateDir)[name] ?? []).length) items.push({ status: "setup", text: say.noMachineOwner(name) });
  return items.length ? items : [{ status: "ok", text: say.ok(name, st!.inbox) }];
}

/** How a channel change reaches the role's config: the whole file, the keys it changed; returns the backup kept beside it */
export type ConfigPut = (file: string, raw: Record<string, unknown>, keys: string[]) => string;
/** hh channels' own way: a copy beside it (.bak-<time>-channel, 0600), then the file written in place */
const putByHand: ConfigPut = (file, raw) => {
  const backup = `${file}.bak-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}-channel`;
  copyFileSync(file, backup);
  chmodSync(backup, 0o600);
  writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
  return backup;
};

export interface AddOptions {
  name?: string; allow: string[]; groupAllow: string[]; ownerId?: string;
  /** WhatsApp: the login directory (default <stateDir>/channels/<name>.auth) */
  auth?: string;
  /** QQ: the app id, and the secret (read from stdin by the CLI, never an argument) */
  appId?: string; appSecret?: string;
  /** Teams: the channel's link ("Get link to channel": it names the tenant, the team and the channel) and the Entra app's client id */
  link?: string; clientId?: string;
}

/**
 * Write the bridge's own file, point the role's config at the bridge and turn the app's module on, and add the owner's
 * sender id to the people list. Returns what was done and what a person still has to do. It does not install or start
 * anything (hh modules install does), does not turn tools.sendDryRun off, and does not touch the machine's side.
 */
export function addChannel(cfg: Pick<Config, "stateDir" | "workspace">, configFile: string, app: BridgeApp, o: AddOptions, put: ConfigPut = putByHand): { done: string[]; todo: string[] } {
  const name = o.name ?? app.channel;
  const bad = [...o.allow, ...o.groupAllow, ...(o.ownerId ? [o.ownerId] : [])].find((x) => x !== "*" && !app.sender.test(x));
  if (bad !== undefined) throw new Error(`"${bad}" is not ${app.idHint} (nor *)`);
  // a Teams channel is a group: who may be heard there is --group-allow; private chats are not watched (yet)
  if (app.app === "teams" ? !o.groupAllow.length : !o.allow.length) throw new Error(app.app === "teams"
    ? "give at least one --group-allow: in a Teams channel the bridge hears only the people on it (their sign-in names, or *)"
    : "give at least one --allow: with an empty list the bridge takes nobody's private messages");
  if (app.app === "qq" && (!o.appId || !o.appSecret)) throw new Error("QQ needs --app-id, and the app secret on standard input");
  const place = app.app === "teams" ? placeOf(o.link ?? "") : null;
  if (app.app === "teams" && (!place || !o.clientId)) throw new Error("Teams needs --link (the channel's \"Get link to channel\") and --client-id (the Entra app's)");
  const done: string[] = [];
  const file = bridgeFile(cfg.stateDir, name);
  if (existsSync(file)) throw new Error(`${file} is there already: this channel is set up (hh channels remove ${name} first, or edit the file)`);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const low = (ids: string[]): string[] => (app.app === "teams" ? ids.map((x) => x.toLowerCase()) : ids);
  const own = app.app === "qq"
    ? { appId: o.appId, appSecret: o.appSecret, allowFrom: o.allow, groupAllowFrom: o.groupAllow }
    : { ...(place ? { ...place, clientId: o.clientId } : {}), auth: o.auth ?? join(cfg.stateDir, "channels", `${name}.auth`), allowFrom: low(o.allow), groupAllowFrom: low(o.groupAllow) };
  writeFileSync(file, `${JSON.stringify(own, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  done.push(`wrote ${file} (0600): ${o.allow.length} allowed in private, ${o.groupAllow.length} in groups`);

  const raw = JSON.parse(readFileSync(configFile, "utf8")) as { channels?: Record<string, { via: string }>; modules?: Record<string, Record<string, unknown>> };
  raw.channels = { ...raw.channels, [name]: { via: "bridge" } };
  raw.modules = { ...raw.modules, [app.module]: { ...raw.modules?.[app.module], enabled: true, ...(name === app.channel ? {} : { channel: name }) } };
  const backup = put(configFile, raw, [`channels.${name}`, `modules.${app.module}`]);
  done.push(`${configFile}: channels.${name}.via = "bridge", modules.${app.module}.enabled = true (backup ${backup})`);

  const todo: string[] = [];
  const regFile = join(cfg.workspace, layout.registry);
  const reg = registryOf(cfg.workspace);
  const owner = ownersOf(reg)[0];
  if (o.ownerId && owner) {
    owner[1].senders = [...new Set([...(owner[1].senders ?? []).map(String), app.app === "teams" ? o.ownerId.toLowerCase() : o.ownerId])];
    writeFileSync(regFile, `${JSON.stringify(reg, null, 2)}\n`);
    done.push(`${layout.registry}: the owner's entry has this channel's sender id`);
    todo.push(`the owner approves it: hh people approve ${owner[0]}    (hhd takes the owner's entry from what was approved, not from the file: until then the owner is a stranger on ${name})`);
  } else {
    todo.push(o.ownerId ? `the people list (${regFile}) has no entry with "privacy": "owner": add one with "senders": ["<the id>"], or the role will not know its owner on ${name}`
      : `add the owner's sender id on ${name} to the owner's entry in ${regFile} ("senders"), or run this again with --owner-id`);
  }
  if (app.app === "whatsapp" && !whatsappLinked(cfg.stateDir, name))
    todo.push(`WhatsApp is not linked yet: hh channels link whatsapp --phone <the account's number>${name === app.channel ? "" : ` --name ${name}`}    (or put an existing login directory at ${(own as { auth: string }).auth})`);
  if (app.app === "teams" && !existsSync((own as { auth: string }).auth))
    todo.push(`sign the role's own Microsoft 365 account in: hh channels link teams${name === app.channel ? "" : ` --name ${name}`}    (a person does it, with the account's multi-factor step)`);
  todo.push("hh modules install    (the bridge's packages and its launchd job; the bridge starts)");
  todo.push("restart hhd, then: hh channels    (the channel should be connected) and hh modules doctor");
  todo.push(`for the owner's /cc: the machine's account adds this channel to the role's owner-senders file (docs/contracts/machine.md)`);
  todo.push("tools.sendDryRun is not changed here: turn it off in the config when the role may really send");
  return { done, todo };
}

/**
 * Take a bridged channel away from a role: its job is stopped and unloaded, channels.<name> and its module's
 * entry leave the role's config (a backup is kept), and everything the channel kept in <stateDir>/channels — its file,
 * its login, its inbox — moves to <stateDir>/channels/removed-<time>/, with the job's file. Nothing is deleted.
 */
export async function removeChannel(cfg: Pick<Config, "stateDir" | "launchd">, configFile: string, name: string, svc: ServiceManager): Promise<string[]> {
  return (await takeChannel(cfg, configFile, name, svc)).done;
}

/** What removeChannel did: its lines, the folder it moved the channel's files to (moved: their names), where the login is */
export interface Taken { done: string[]; to: string; moved: string[]; auth: string }
export async function takeChannel(cfg: Pick<Config, "stateDir" | "launchd">, configFile: string, name: string, svc: ServiceManager, put: ConfigPut = putByHand): Promise<Taken> {
  const raw = JSON.parse(readFileSync(configFile, "utf8")) as { channels?: Record<string, { via: string }>; modules?: Record<string, Record<string, unknown>> };
  const dir = join(cfg.stateDir, "channels");
  const mine = existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith(`${name}.`)) : [];
  if (raw.channels?.[name]?.via !== "bridge" && !mine.length) throw new Error(`${name} is not a channel of this role that goes over a bridge`);
  const done: string[] = [];
  const label = `${launchdLabels(cfg).hhd.replace(/\.hhd$/, "")}.bridge.${name}`;
  const out = await svc.stop(label);
  done.push(out.code === 0 ? `stopped and unloaded ${label}` : `${label} was not loaded`);
  const auth = whatsappAuth(cfg.stateDir, name);
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const app = Object.values(BRIDGE_APPS).find((a) => (raw.modules?.[a.module]?.["channel"] ?? a.channel) === name);
  if (raw.channels?.[name] || (app && raw.modules?.[app.module])) {
    delete raw.channels?.[name];
    if (app) delete raw.modules?.[app.module];
    const backup = put(configFile, raw, [`channels.${name}`, ...(app ? [`modules.${app.module}`] : [])]);
    done.push(`${configFile}: channels.${name}${app ? ` and modules.${app.module}` : ""} taken out (backup ${backup})`);
  }
  const to = join(dir, `removed-${stamp}`);
  mkdirSync(to, { recursive: true, mode: 0o700 });
  const jobFiles = [".plist", ".service", ".timer"].map((ext) => `${label}${ext}`).filter((f) => existsSync(join(svc.dir, f)));
  for (const [from, as] of [...mine.map((f) => [join(dir, f), f] as const), ...jobFiles.map((f) => [join(svc.dir, f), f] as const)]) renameSync(from, join(to, as));
  done.push(`moved to ${to}: ${[...mine, ...jobFiles].join(", ") || "nothing"}`);
  if (dirname(auth) !== dir && existsSync(auth)) done.push(`the login at ${auth} is outside the state directory: left where it is`);
  done.push("restart hhd: it still has the channel until then. The owner's sender id stays in the people list and on the machine's side");
  return { done, to, moved: [...mine, ...jobFiles], auth };
}

/** hh channels restart: the bridge's recorded process is stopped and launchd starts it again (true); none ran (false); not to be told (null) */
export const restartBridge = (stateDir: string, name: string): boolean | null => stopRecorded(stateDir, bridgeRecord(name));

/**
 * The role's first WhatsApp login, by pairing code (hh channels link whatsapp, and the owner's app). Refused while the
 * channel's bridge runs: one login, one process. onCode gets the code once; settles when the phone has accepted it and
 * the login is on disk (its directory, returned), or rejects (stop: given up on, and nothing is left behind).
 */
export async function pairWhatsApp(stateDir: string, channel: string, phone: string, o: { onCode(code: string): void; connect?: Connect; settleMs?: number; stop?: AbortSignal }): Promise<string> {
  if (await bridgeStatus(bridgeSocket(stateDir, channel), 2_000)) throw new Error(`the ${channel} bridge is running and holds the login: hh channels remove ${channel} first if it should be linked anew`);
  const auth = whatsappAuth(stateDir, channel);
  mkdirSync(join(stateDir, "channels"), { recursive: true, mode: 0o700 });
  await link({ auth, phone, say: o.onCode, ...(o.connect ? { connect: o.connect } : {}), ...(o.settleMs === undefined ? {} : { settleMs: o.settleMs }), ...(o.stop ? { stop: o.stop } : {}) });
  return auth;
}

/**
 * The role's Teams sign-in (hh channels link teams): the device code flow against the channel's tenant and app, for a
 * person to sign in as the role's own account; the refresh token goes to the channel's login file (0600). Then it checks
 * that the account can see the channel. onCode gets the link and the code once. Returns the account's sign-in name and the
 * channel's name.
 */
export async function linkTeams(stateDir: string, channel: string, o: { onCode(link: string, code: string): void; fetch?: Fetch; wait?: (ms: number) => Promise<void> }): Promise<{ upn: string; channel: string; auth: string }> {
  const file = bridgeFile(stateDir, channel);
  if (!existsSync(file)) throw new Error(`${file} is not there: hh channels add teams first (it names the tenant, the team and the channel)`);
  const own = JSON.parse(readFileSync(file, "utf8")) as { tenant: string; clientId: string; team: string; channel: string; auth: string; allowFrom?: string[] };
  const f = o.fetch ?? fetch;
  const t = await signIn(f, own.tenant, own.clientId, o.onCode, { scope: scopesFor({ allowFrom: own.allowFrom ?? [] }), ...(o.wait ? { wait: o.wait } : {}) });
  const me = await graph(f, t.access, "/me?$select=userPrincipalName");
  const upn = String(me.userPrincipalName ?? "").toLowerCase();
  writeFileSync(own.auth, JSON.stringify({ refresh: t.refresh, upn }), { mode: 0o600 });
  chmodSync(own.auth, 0o600);
  let ch: Record<string, unknown>;
  try { ch = await graph(f, t.access, `/teams/${encodeURIComponent(own.team)}/channels/${encodeURIComponent(own.channel)}?$select=displayName`); }
  catch (e) { throw new Error(`signed in as ${upn}, but that account cannot see the channel (${String(e)}): add it to the team, then hh channels restart ${channel}`); }
  return { upn, channel: String(ch.displayName ?? own.channel), auth: own.auth };
}
