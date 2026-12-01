// hh speech link --public (#0103): one cloudflared quick tunnel to the voice server's own port, started and ended by hhd.
// - the arguments are fixed (the voice port, nothing else); the environment is PATH and an empty HOME of its own, so no
//   TUNNEL_* variable or ~/.cloudflared config can point it anywhere else
// - one at a time: a new one closes the old; it goes when the call answered on it hangs up, or after 10 minutes unanswered
// - its pid is written down; hhd starting again ends the one a crash left behind (only if that pid is still ours)
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../log.ts";

export const TUNNEL_WAIT_MS = 10 * 60_000;
/** #0164: the waits before the second and third try of a cloudflared that exited before giving its address */
export const RETRY_MS: readonly number[] = [2_000, 5_000];
export const tunnelPidFile = (stateDir: string): string => join(stateDir, "voice-tunnel.pid");
export const tunnelHome = (stateDir: string): string => join(stateDir, "voice-tunnel-home");
const URL_RE = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/;   // api.trycloudflare.com is in its errors, not a tunnel

export interface TunnelOpts {
  stateDir: string;
  /** the command; tests put a fake in */
  bin?: string[];
  later?: (fn: () => void, ms: number) => void;
  /** how long cloudflared has to give its address */
  startMs?: number;
  /** #0164: the waits before each new try when cloudflared exits before it gives an address (tests make them short) */
  retryMs?: readonly number[];
  /** it came up on this address / it closed (#0133: the phone number's VoiceUrl follows it) */
  onUp?: (url: string) => void;
  onClose?: (url: string, why: string) => void;
}

interface Up { child: ChildProcess; url: string; at: number; call: unknown; done: Promise<void> }

export interface Tunnel {
  open(): Promise<string>;
  /** a call was answered / ended (the call ending that was answered on this tunnel closes it) */
  answered(call: unknown): void;
  ended(call: unknown): void;
  /** up, nobody answered yet */
  readonly waiting: boolean;
  /** the address it is up on (null when none): the voice server takes browsers from it without voice-origins */
  readonly url: string | null;
  close(why: string): Promise<void>;
}

const argsFor = (port: number): string[] => ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`];

export function makeTunnel(port: number, o: TunnelOpts, log: Pick<Logger, "info" | "warn">): Tunnel {
  const [cmd, ...pre] = o.bin ?? ["cloudflared"];
  const later = o.later ?? ((fn: () => void, ms: number) => { setTimeout(fn, ms).unref(); });
  let up: Up | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };

  const stop = async (u: Up, why: string): Promise<void> => {
    if (up !== u) return;
    up = null;
    rmSync(tunnelPidFile(o.stateDir), { force: true });
    log.info("voice tunnel: closed", { why, url: u.url, upMs: Date.now() - u.at });
    o.onClose?.(u.url, why);
    if (u.child.exitCode === null && u.child.signalCode === null) {
      u.child.kill("SIGTERM");
      const hard = setTimeout(() => u.child.kill("SIGKILL"), 3_000);
      await u.done;
      clearTimeout(hard);
    }
  };

  /** one cloudflared: its address, or an error that says whether it exited before giving one (and what it printed last) */
  const once = async (): Promise<{ child: ChildProcess; url: string; done: Promise<void> }> => {
    const home = tunnelHome(o.stateDir);
    mkdirSync(home, { recursive: true });
    const child = spawn(cmd!, [...pre, ...argsFor(port)], { stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "", HOME: home } });
    const done = new Promise<void>((res) => child.once("close", () => res()));
    let seen = "", exited = false;
    const url = await new Promise<string>((res, rej) => {
      const timer = setTimeout(() => rej(new Error("cloudflared gave no address")), o.startMs ?? 30_000);
      const read = (b: Buffer) => { seen = (seen + String(b)).slice(-4_000); const m = URL_RE.exec(seen); if (m) { clearTimeout(timer); res(m[0]); } };
      child.stdout!.on("data", read);
      child.stderr!.on("data", read);
      child.once("error", (e) => { clearTimeout(timer); rej(e); });
      child.once("exit", (c) => { clearTimeout(timer); exited = true; rej(new Error(`cloudflared exited (${c})`)); });
    }).catch(async (e: unknown) => {
      child.kill("SIGKILL");
      if (child.pid) await done;
      throw Object.assign(e instanceof Error ? e : new Error(String(e)), { early: exited, out: seen.trim().slice(-600) });
    });
    return { child, url, done };
  };

  const start = async (): Promise<string> => {
    if (up) await stop(up, "replaced");
    // #0164: a quick tunnel is sometimes refused the moment it asks for one (it exits 1 within a second; started again a little later
    // it comes up). One that exits before its address is started again after a wait, twice; one that gives no address in time is not
    // (that already took startMs). What it printed last goes in the log line, so the reason is there to read
    const waits = o.retryMs ?? RETRY_MS;
    let got: Awaited<ReturnType<typeof once>> | null = null;
    for (let i = 0; !got; i++) {
      try { got = await once(); } catch (e) {
        const err = e as Error & { early?: boolean; out?: string };
        const again = err.early === true && i < waits.length;
        log.warn(again ? "voice tunnel: could not start, trying again" : "voice tunnel: could not start", { error: String(err).slice(0, 200), out: err.out ?? "", tries: i + 1, ...(again ? { waitMs: waits[i] } : {}) });
        if (!again) throw err;
        await new Promise((r) => setTimeout(r, waits[i]));
      }
    }
    const { child, url, done } = got;
    const u: Up = { child, url, at: Date.now(), call: null, done };
    up = u;
    writeFileSync(tunnelPidFile(o.stateDir), JSON.stringify({ pid: child.pid, port }));
    child.once("exit", () => { void stop(u, "exited"); });
    later(() => { if (up === u && u.call === null) void serial(() => stop(u, "unanswered")); }, TUNNEL_WAIT_MS);
    log.info("voice tunnel: up", { url, pid: child.pid, port });
    o.onUp?.(url);
    return url;
  };

  return {
    open: () => serial(start),
    answered: (call) => { if (up && up.call === null) up.call = call; },
    ended: (call) => { const u = up; if (u && u.call === call) void serial(() => stop(u, "hangup")); },
    get waiting() { return up !== null && up.call === null; },
    get url() { return up?.url ?? null; },
    close: (why) => serial(async () => { if (up) await stop(up, why); }),
  };
}

/** hhd starting: the tunnel written down is ended if that pid is still a cloudflared tunnel to the port written down */
export function sweepTunnel(stateDir: string, log: Pick<Logger, "info" | "warn">): void {
  const f = tunnelPidFile(stateDir);
  let rec: { pid?: unknown; port?: unknown };
  try { rec = JSON.parse(readFileSync(f, "utf8")) as typeof rec; } catch { return; }
  rmSync(f, { force: true });
  const pid = Number(rec.pid);
  if (!Number.isInteger(pid) || pid <= 1) return;
  let command = "";
  try { command = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }); } catch { return; }   // not running
  if (!command.includes("cloudflared") || !command.includes(argsFor(Number(rec.port)).join(" "))) return;
  try { process.kill(pid, "SIGTERM"); } catch { return; }
  setTimeout(() => { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }, 3_000).unref();
  log.warn("voice tunnel: closed", { why: "orphan", pid });
}
