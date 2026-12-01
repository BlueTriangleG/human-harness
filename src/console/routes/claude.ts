// Settings → Claude login: which login the role thinks with, and signing in again when it has stopped working. HH has
// no login of its own and keeps nothing of one: the read asks the role's own Claude Code (`auth status`, the kind of
// login only, src/claude-login.ts), and a sign-in is Claude Code's own `auth login`, run here with its input kept open.
// When the owner sits at the role's own desktop, Claude Code opens the browser and finishes by itself. When the role
// runs as another user (its browser opens on a desktop nobody sees), the sign-in link it prints goes to the page, and
// the code the sign-in page shows comes back and is written to its input. The link and the code go only in the answers
// to the owner's writes: never into a read, a log or a file. One sign-in at a time; ten minutes, then it is stopped.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { request } from "../../control.ts";
import { loginOf, withoutTerminal, type Login } from "../../claude-login.ts";
import { fail, ok } from "./types.ts";
import type { Reply, Routes, Site } from "./types.ts";
import type { Translate } from "../lang/index.ts";

export interface ClaudeOptions {
  /** the Claude Code the role thinks with (roleClaude) */
  exe: string;
  /** its environment: this process's with the role's kernel.env over it, without what only a terminal carries */
  env: NodeJS.ProcessEnv;
  /** a sign-in left unfinished this long is stopped */
  timeoutMs?: number;
  /** how long a write waits for the sign-in to say something (a link, its end) before it answers */
  waitMs?: number;
}

/** the writes, by path (POST, behind the console's write checks and the owner's token) */
export const CLAUDE_WRITES: readonly string[] = ["/api/claude/login", "/api/claude/login/state", "/api/claude/login/code", "/api/claude/login/cancel"];

/** the Claude Code the role thinks with: kernel.claudeExecutable, else the one the Agent SDK brings for this machine (it
 *  shares the user's login with any other), else claude on the PATH */
export function roleClaude(configured: string | null | undefined): string {
  if (configured) return configured;
  try { return join(dirname(createRequire(import.meta.url).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`)), "claude"); } catch { return "claude"; }
}

/** the hosts a sign-in link may go to: Claude's own sign-in pages (and their subdomains). The executable is the role's
 *  to manage, so what it prints is not taken on trust: the owner's browser opens nothing else (not this machine's other
 *  ports either) */
const SIGNIN_HOSTS = ["claude.ai", "claude.com", "platform.claude.com", "console.anthropic.com"];
export function signinLink(v: string): boolean {
  let u: URL;
  try { u = new URL(v); } catch { return false; }
  return u.protocol === "https:" && SIGNIN_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
}
/** what Claude Code last said, for the page: never an address (a link is given only while the sign-in waits) */
const sayOnly = (t: string): string | undefined => t.replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim().slice(0, 160) || undefined;

/** a sign-in under way, or the last one, kept in this process only */
interface Signin {
  method: "claudeai" | "console";
  proc: ChildProcess | null;
  /** the sign-in page Claude Code printed for a browser it could not open (for the owner's own browser) */
  link?: string;
  /** it asked for the code the sign-in page shows */
  asked: boolean;
  /** how it ended: ok, or why not */
  end?: { ok: true } | { ok: false; why: "failed" | "timeout" | "cancelled"; said?: string; badLink?: true };
  timer?: NodeJS.Timeout;
  /** called on anything it says or when it ends */
  wake: Set<() => void>;
  /** hhd's try of the new login: true it works, false not yet, null no answer; undefined not asked yet */
  checked?: boolean | null;
}
let current: Signin | null = null;
/** the login last read (auth status starts a Claude Code, some hundreds of MB): kept ten minutes, read again only when
 *  settings asks (fresh), hhd starts saying its turns are refused, or a sign-in ends */
let known: { at: number; login: Login } | null = null;
/** what hhd said last time: a refused login newly said reads the login again */
let wasFailing = false;

/** what auth status says now, with the role's Claude Code and its environment */
const readLogin = (o: ClaudeOptions): Promise<Login> => new Promise((resolve) => {
  execFile(o.exe, ["auth", "status"], { env: o.env, timeout: 20_000 }, (e, out, err) => {
    const login = loginOf(String(out ?? ""), String(err ?? "") || (e?.message ?? ""));
    known = { at: Date.now(), login };
    resolve(login);
  });
});

/** a moment for the sign-in to say something: until done() holds, or ms pass */
function until(s: Signin, done: () => boolean, ms: number): Promise<void> {
  if (done()) return Promise.resolve();
  return new Promise((resolve) => {
    const check = (): void => { if (done()) finish(); };
    const finish = (): void => { clearTimeout(t); s.wake.delete(check); resolve(); };
    const t = setTimeout(finish, ms);
    s.wake.add(check);
  });
}

function start(o: ClaudeOptions, method: Signin["method"]): Signin {
  const s: Signin = { method, proc: null, asked: false, wake: new Set() };
  const end = (e: NonNullable<Signin["end"]>): void => {
    if (s.end) return;
    s.end = e; s.link = undefined; clearTimeout(s.timer);
    for (const w of [...s.wake]) w();
  };
  const p = spawn(o.exe, ["auth", "login", `--${method}`], { env: o.env, stdio: ["pipe", "pipe", "pipe"] });
  s.proc = p;
  let out = "", err = "";
  const said = (chunk: Buffer, into: "out" | "err"): void => {
    const t = chunk.toString("utf8");
    if (into === "out") out += t; else err += t;
    const all = out + err;
    const link = /visit:\s*(https?:\/\/\S+)/.exec(all)?.[1];
    if (link && !s.link && !s.end) {
      // not Claude's sign-in page: this sign-in is over, and nothing of it reaches the owner's browser
      if (!signinLink(link)) { end({ ok: false, why: "failed", badLink: true }); p.kill(); return; }
      s.link = link;
    }
    if (/paste code here/i.test(all)) s.asked = true;
    if (/login successful/i.test(all)) end({ ok: true });
    for (const w of [...s.wake]) w();
  };
  p.stdout.on("data", (c: Buffer) => said(c, "out"));
  p.stderr.on("data", (c: Buffer) => said(c, "err"));
  p.on("error", (e) => end({ ok: false, why: "failed", said: sayOnly(e.message) }));
  p.on("exit", (code) => end(code === 0 ? { ok: true } : { ok: false, why: "failed", said: sayOnly((err.trim() || out.trim()).split("\n").filter(Boolean).pop() ?? "") }));
  p.stdin.on("error", () => { /* it has gone: its exit says how */ });
  s.timer = setTimeout(() => { end({ ok: false, why: "timeout" }); p.kill(); }, o.timeoutMs ?? 600_000);
  s.timer.unref?.();
  return s;
}

/** what the page is told of a sign-in (the link only while it is waiting); with the login read again once it has ended,
 *  and, once it worked, hhd's own try of it (login-check: it lets go of what it held back and starts afresh, no restart;
 *  an older hhd does not know the command: nothing said) */
async function view(o: ClaudeOptions, s: Signin, sockPath: string): Promise<Reply> {
  if (s.end?.ok && s.checked === undefined) {
    s.checked = null;
    try { s.checked = ((await request(sockPath, { cmd: "login-check" }, 60_000)) as { ok?: unknown }).ok === true; } catch { /* not answering: it tries by itself within minutes */ }
  }
  return ok({
    running: !s.end, method: s.method, asked: s.asked, ...(s.link && !s.end ? { link: s.link } : {}),
    ...(s.end ? { end: s.end, login: await readLogin(o) } : {}), ...(typeof s.checked === "boolean" ? { hhd: { ok: s.checked } } : {}),
  });
}

/** the read: the kind of login (nothing of the account), whether a sign-in is under way, whether hhd's turns are refused */
export function claudeRoutes(site: Site): Routes {
  const o = site.o.claude;
  if (!o) return {};
  return {
    "/api/claude": async ({ q }) => {
      // hhd says when its turns keep being refused for authentication (claudeAuth); an older hhd says nothing: not failing
      let failing = false;
      try {
        const s = (await request(site.o.sockPath, { cmd: "status" }, 3_000)) as { claudeAuth?: { failing?: unknown } };
        failing = s.claudeAuth?.failing === true;
      } catch { /* hhd not answering: the console's own banner says so */ }
      const turned = failing && !wasFailing;
      wasFailing = failing;
      const login = !known || q.get("fresh") === "1" || turned || Date.now() - known.at > 600_000 ? await readLogin(o) : known.login;
      return ok({ login, failing, signin: current && !current.end ? { running: true, method: current.method } : null });
    },
  };
}

/** A write, once the console's checks and the owner's token have passed: start a sign-in, ask how it goes, hand it the
 *  code, or stop it */
export async function claudeWrite(o: ClaudeOptions, path: string, body: Record<string, unknown>, tx: Translate, sockPath: string): Promise<Reply> {
  const wait = o.waitMs ?? 8_000;
  if (path === "/api/claude/login") {
    if (current && !current.end) return fail(409, tx("api.claudeBusy"));
    const s = current = start(o, body.method === "console" ? "console" : "claudeai");
    await until(s, () => !!s.link || !!s.end, wait);
    // its prompt for the code comes right after the link
    if (s.link && !s.asked && !s.end) await until(s, () => s.asked || !!s.end, 500);
    return view(o, s, sockPath);
  }
  const s = current;
  if (!s) return fail(404, tx("api.claudeNone"));
  if (path === "/api/claude/login/state") return view(o, s, sockPath);
  if (path === "/api/claude/login/cancel") {
    if (!s.end) { s.proc?.kill(); s.end = { ok: false, why: "cancelled" }; s.link = undefined; clearTimeout(s.timer); for (const w of [...s.wake]) w(); }
    return view(o, s, sockPath);
  }
  // the code the sign-in page shows: the whole string, as it is, into Claude Code's input
  const code = typeof body.code === "string" ? body.code.trim() : "";
  if (s.end) return fail(409, tx("api.claudeOver"));
  if (!code || code.length > 2000 || /\s/.test(code)) return fail(400, tx("api.claudeBadCode"));
  s.proc?.stdin?.write(`${code}\n`);
  await until(s, () => !!s.end, Math.max(wait, 20_000));
  return view(o, s, sockPath);
}

/** tests: forget the sign-in and the login kept between requests */
export function forgetSignin(): void { if (current && !current.end) current.proc?.kill(); current = null; known = null; wasFailing = false; }

/** the environment the role's Claude Code runs with: this process's, the role's kernel.env over it, without what only a terminal carries */
export const claudeEnv = (kernelEnv: Record<string, string> | undefined): NodeJS.ProcessEnv => withoutTerminal({ ...process.env, ...(kernelEnv ?? {}) });
