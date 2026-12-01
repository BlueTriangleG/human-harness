// The owner's app upgrading this machine's HH, or putting the kept one back, the way the owner does it in a terminal:
// npx human-harness (bin/npx.mjs: the new copy made ready beside the one in use and tried, the folders swapped and
// journaled, the console and module services restarted at once and each role's hhd once it is calm, the old copy kept
// as human-harness.previous). The console starts it behind the owner's token; nothing on hhd's control socket or in hh.
// Only for an HH that npx installed (its folder is HH_INSTALL_DIR or ~/.local/share/human-harness), and never for a role
// whose code repair deploys (hh deploy, hh-guard: <stateDir>/repair/deployed.json): that one is updated by its deploys.
// It changes the code of every role that runs from this folder. npm is asked what is newest only when someone asks (latestOnNpm).
// One run at a time on this machine. The run is a session of its own (the swap restarts the console that started it),
// and writes what it says to files beside the folder, so the console started again on the new code reads how it went.
import { spawn } from "node:child_process";
import { existsSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { readDeployed } from "./repair/log.ts";
import { REPO } from "./services/index.ts";

const VERSION = /^\d+\.\d+\.\d+$/;
const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };
const versionOf = (dir: string): string | null => { try { return (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version?: string }).version ?? null; } catch { return null; } };
/** version a is newer than b (x.y.z) */
export const newer = (a: string, b: string): boolean => {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};
const alive = (pid: number | undefined): boolean => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return (e as { code?: string }).code === "EPERM"; } };

/**
 * where things are: the install folder npx keeps, the code running now, the PATH to find npx on (this process's unless
 * given; tests give theirs), and the role's state directory, which its caller gives (the readout, the console: its role's),
 * for its repair deploys. Without it a deployed role still has no upgrade: its code is not in npx's folder
 */
export interface Where { dir: string; repo: string; path: string; stateDir?: string }
const at = (w: Partial<Where> = {}): Where => ({ dir: process.env.HH_INSTALL_DIR || join(homedir(), ".local", "share", "human-harness"), repo: REPO, path: process.env.PATH ?? "", ...w });
const files = (dir: string) => ({ state: `${dir}.upgrade.json`, log: `${dir}.upgrade.log`, exit: `${dir}.upgrade.exit` });

/** the owner's npx: the first on PATH that is not inside this HH (whose Node is swapped away under it) */
function npxOf(w: Where): string | null {
  for (const d of w.path.split(":").filter(Boolean)) {
    const p = join(d, "npx");
    if (existsSync(p) && !real(p).startsWith(`${real(w.repo)}/`)) return p;
  }
  return null;
}

/**
 * deploy: the role's code is repair's to deploy (no upgrade from npm, whatever folder it is in); npx: this HH is the one npx
 * installed and no deploy manages it (else no upgrade from the app); version: this one's; previous: the version kept beside
 * it, that a rollback puts back (null: none); runner: the npx that would run it (null: none outside HH)
 */
export interface Upgradable { deploy: boolean; npx: boolean; version: string | null; previous: string | null; runner: string | null }
export function upgradable(where: Partial<Where> = {}): Upgradable {
  const w = at(where);
  const deploy = Boolean(w.stateDir && readDeployed(w.stateDir));
  const npx = !deploy && real(w.repo) === real(w.dir);
  return { deploy, npx, version: versionOf(w.repo), previous: npx ? versionOf(`${w.dir}.previous`) : null, runner: npx ? npxOf(w) : null };
}

/** The version npm has now (the registry, asked once; null: no answer). Only when someone asks: it goes to the network */
export async function latestOnNpm(): Promise<string | null> {
  const r = await fetch("https://registry.npmjs.org/human-harness/latest", { signal: AbortSignal.timeout(10_000) }).then((x) => (x.ok ? x.json() as Promise<{ version?: string }> : null)).catch(() => null);
  return r?.version && VERSION.test(r.version) ? r.version : null;
}

/** a run, as the files say: running while its process is there and it has not ended; lines: the end of what it said */
export interface UpgradeState { action: "upgrade" | "rollback"; state: "running" | "done" | "failed"; from: string; to: string; startedAt: number; endedAt?: number; code?: number; lines: string[] }
type Run = Omit<UpgradeState, "state" | "lines" | "endedAt" | "code"> & { pid?: number };

export function upgradeState(where: Partial<Where> = {}): UpgradeState | null {
  const f = files(at(where).dir);
  let r: Run;
  try { r = JSON.parse(readFileSync(f.state, "utf8")) as Run; } catch { return null; }
  let lines: string[] = [];
  try { lines = stripVTControlCharacters(readFileSync(f.log, "utf8")).split(/\r?\n|\r/).filter((l) => l.trim()).slice(-40); } catch { /* nothing said yet */ }
  let code: number | undefined, endedAt: number | undefined;
  try { code = Number(readFileSync(f.exit, "utf8").trim()); endedAt = statSync(f.exit).mtimeMs; } catch { /* not ended */ }
  // no pid yet: written a moment ago by the one starting it
  const running = code === undefined && (r.pid === undefined ? Date.now() - r.startedAt < 10_000 : alive(r.pid));
  const { pid: _pid, ...rest } = r;
  return { ...rest, state: running ? "running" : code === 0 ? "done" : "failed", ...(endedAt ? { endedAt, code } : {}), lines };
}

export type StartResult = { ok: true; state: UpgradeState } | { ok: false; why: "deploy" | "not-npx" | "no-npx" | "running" | "not-newer" | "bad-version" | "nothing-kept" };

/** to: the version on npm to upgrade to (the readout's latest), newer than this one; lang: the language it says things in */
export function startUpgrade(to: string, lang = "en", where: Partial<Where> = {}): StartResult {
  if (!VERSION.test(to)) return { ok: false, why: "bad-version" };
  const w = at(where), u = upgradable(w);
  if (u.deploy) return { ok: false, why: "deploy" };
  if (!u.npx) return { ok: false, why: "not-npx" };
  if (!u.version || !newer(to, u.version)) return { ok: false, why: "not-newer" };
  return start("upgrade", u.version, to, to, "--upgrade", lang, w);
}

/** the kept version back in place, by the npx of this one (any from 0.1.4 knows --rollback) */
export function startRollback(lang = "en", where: Partial<Where> = {}): StartResult {
  const w = at(where), u = upgradable(w);
  if (u.deploy) return { ok: false, why: "deploy" };
  if (!u.npx) return { ok: false, why: "not-npx" };
  if (!u.version || !u.previous) return { ok: false, why: "nothing-kept" };
  return start("rollback", u.version, u.previous, u.version, "--rollback", lang, w);
}

function start(action: UpgradeState["action"], from: string, to: string, pkg: string, flag: string, lang: string, w: Where): StartResult {
  const npx = npxOf(w);
  if (!npx) return { ok: false, why: "no-npx" };
  const f = files(w.dir);
  if (upgradeState(w)?.state === "running") return { ok: false, why: "running" };
  // claimed by creating the record anew: of two consoles starting at once, one gets it
  rmSync(f.state, { force: true });
  try { writeFileSync(f.state, `${JSON.stringify({ action, from, to, startedAt: Date.now() })}\n`, { flag: "wx" }); } catch { return { ok: false, why: "running" }; }
  rmSync(f.exit, { force: true });
  const out = openSync(f.log, "w");
  // the command and the package are fixed here; what varies goes in as arguments, never into the script
  // without the role's config and what a running Claude Code or npm script leaves (as bin/npx.mjs drops it); the owner's own
  // npm settings (npm_config_cache, a registry) stay
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(HH_CONFIG|CLAUDECODE|CLAUDE_CODE_\w+|npm_lifecycle_\w*|npm_package_\w*|npm_command|npm_execpath|npm_node_execpath|npm_config_package|npm_config_yes|INIT_CWD)$/.test(k)));
  const child = spawn("/bin/sh", ["-c", '"$1" -y "human-harness@$2" "$3" --yes --lang "$4"; echo $? > "$5"', "sh", npx, pkg, flag, lang === "zh" ? "zh" : "en", f.exit],
    { detached: true, stdio: ["ignore", out, out], cwd: tmpdir(), env: { ...env, PATH: w.path } });
  child.unref();
  const record = JSON.parse(readFileSync(f.state, "utf8")) as Run;
  writeFileSync(f.state, `${JSON.stringify({ ...record, pid: child.pid })}\n`);
  return { ok: true, state: upgradeState(w)! };
}
