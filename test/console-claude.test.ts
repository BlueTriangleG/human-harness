// The console's settings → Claude login (src/console/routes/claude.ts): the kind of login, the red bar's reason, and
// signing in again with Claude Code's own `auth login`, through the console's write checks and the owner's token. A
// stand-in claude plays auth status and the three ways a sign-in goes: it finishes by itself (a browser on the role's own
// desktop), it waits for the code the sign-in page shows, or it never ends. No real claude runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNet } from "node:net";
import { join } from "node:path";
import { tmpDir } from "./tmp.ts";
import { setLang } from "../src/lang/index.ts";
import { openDb } from "../src/store/db.ts";
import { createConsole } from "../src/console/server.ts";
import { forgetSignin } from "../src/console/routes/claude.ts";

const TOKEN = "c".repeat(64);
const OUT = '{"loggedIn":false}';
const IN = '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}';
const LINK = "https://claude.com/cai/oauth/authorize?state=s1";
// auth status prints the file "status"; auth login does what the file "mode" says, and keeps the method it was given
const FAKE = `#!/bin/sh
D="$FAKE_DIR"
if [ "$1 $2" = "auth status" ]; then echo x >> "$D/statuscalls"; cat "$D/status"; exit 0; fi
[ "$1 $2" = "auth login" ] || exit 2
echo "$3" > "$D/method"
case "$(cat "$D/mode")" in
  auto) echo "Opening your browser to sign in..."; sleep 0.2; echo '${IN}' > "$D/status"; echo "Login successful."; exit 0 ;;
  code) echo "If the browser didn't open, visit: ${LINK}"; printf "Paste code here if prompted > "; read c
        if [ "$c" = "good#s1" ]; then echo '${IN}' > "$D/status"; echo "Login successful."; exit 0; fi
        echo "OAuth error: invalid code" >&2; exit 1 ;;
  hang) echo "If the browser didn't open, visit: ${LINK}"; printf "Paste code here if prompted > "; exec sleep 30 ;;
  local) echo "If the browser didn't open, visit: http://127.0.0.1:9/x"; printf "Paste code here if prompted > "; exec sleep 30 ;;
  lookalike) echo "If the browser didn't open, visit: https://claude.com.evil.example/"; printf "Paste code here if prompted > "; exec sleep 30 ;;
  die) echo "If the browser didn't open, visit: ${LINK}"; exit 1 ;;
esac
`;

/** a console with its write ports and settings → Claude login, over a stand-in hhd whose status says whether turns are refused */
async function withClaude(fn: (call: (path: string, body?: unknown, headers?: Record<string, string>) => Promise<Response>, dir: string, hh: { failing: boolean }) => Promise<void>, o: { failing?: boolean; timeoutMs?: number } = {}) {
  const hh = { failing: !!o.failing };
  forgetSignin();
  checks.length = 0;
  const dir = tmpDir("hh-claude-console-");
  const tokenFile = join(dir, "owner.sha256");
  writeFileSync(tokenFile, `${createHash("sha256").update(TOKEN).digest("hex")}\n`);
  const exe = join(dir, "claude");
  writeFileSync(exe, FAKE); chmodSync(exe, 0o755);
  writeFileSync(join(dir, "status"), OUT);
  writeFileSync(join(dir, "mode"), "code");
  const sock = join(dir, "hh.sock");
  // status says whether turns are refused; login-check (sent once a sign-in worked) says the new login gets through
  const hhd = createNet((c) => c.on("data", (b) => {
    const cmd = (JSON.parse(String(b).trim().split("\n")[0]!) as { cmd?: string }).cmd;
    if (cmd === "login-check") { checks.push(cmd); c.end(`${JSON.stringify({ ok: true, data: { ok: true, claudeAuth: { failing: false } } })}\n`); return; }
    c.end(`${JSON.stringify({ ok: true, data: { alertness: "awake", ...(hh.failing ? { claudeAuth: { failing: true, since: 1, turns: 3 } } : {}) } })}\n`);
  }));
  await new Promise<void>((r) => hhd.listen(sock, () => r()));
  const dbPath = join(dir, "hh.db");
  openDb(dbPath).close();
  const server = createConsole({
    dbPath, sockPath: sock, projectsDir: dir, logPath: join(dir, "hh.jsonl"), pageHtml: "<!doctype html><title>t</title>",
    names: { me: "Mira", owner: "Sam" }, tell: { owner: "Sam", tokenFile, roleId: "mira" },
    claude: { exe, env: { ...process.env, FAKE_DIR: dir }, timeoutMs: o.timeoutMs ?? 60_000, waitMs: 3_000 },
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const owner = { "content-type": "application/json", origin: base, "x-hh-console": "1", "x-hh-owner": TOKEN };
  const call = (path: string, body?: unknown, headers: Record<string, string> = owner) =>
    fetch(`${base}${path}`, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) });
  try { await fn(call, dir, hh); } finally {
    forgetSignin();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => hhd.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
}
const json = async (r: Response) => (await r.json()) as Record<string, any>;
/** the login-checks hhd was sent */
const checks: string[] = [];

test("claude: the read says the kind of login and why the bar is up — never a link; it needs the owner's token", async () => {
  setLang("en");
  await withClaude(async (call) => {
    assert.equal((await call("/api/claude", undefined, {})).status, 403, "no token, no read");
    const r = await json(await call("/api/claude"));
    assert.deepEqual(r, { login: { kind: "none" }, failing: true, signin: null });
  }, { failing: true });
});

test("claude: another user's role — the sign-in link comes back to the owner's write, the code goes to Claude Code, the login is read again", async () => {
  setLang("en");
  await withClaude(async (call, dir) => {
    const started = await json(await call("/api/claude/login", {}));
    assert.equal(started.running, true);
    assert.equal(started.link, LINK, "the link Claude Code printed, for the owner's own browser");
    assert.equal(started.asked, true);
    assert.equal(readFileSync(join(dir, "method"), "utf8").trim(), "--claudeai", "a subscription by default");
    const seen = await (await call("/api/claude")).text();
    assert.ok(!seen.includes("oauth"), "the read never carries the link");
    assert.deepEqual(JSON.parse(seen).signin, { running: true, method: "claudeai" });
    assert.equal((await call("/api/claude/login", {})).status, 409, "one sign-in at a time");
    assert.equal((await call("/api/claude/login/code", { code: "two words" })).status, 400, "a code is one run of characters");
    const done = await json(await call("/api/claude/login/code", { code: "good#s1" }));
    assert.deepEqual(done.end, { ok: true });
    assert.deepEqual(done.login, { kind: "subscription", plan: "Max" });
    assert.deepEqual(done.hhd, { ok: true }, "hhd tried the new login at once");
    assert.equal(checks.length, 1);
    await call("/api/claude/login/state", {});
    assert.equal(checks.length, 1, "asked once per sign-in");
    assert.equal(done.link, undefined, "an ended sign-in has no link");
    assert.deepEqual((await json(await call("/api/claude"))).login, { kind: "subscription", plan: "Max" }, "the read follows");
    assert.equal((await call("/api/claude/login/code", { code: "good#s1" })).status, 409, "an ended sign-in takes no code");
  });
});

test("claude: a wrong code — the sign-in ends, saying what Claude Code said", async () => {
  setLang("en");
  await withClaude(async (call) => {
    await call("/api/claude/login", { method: "console" });
    const r = await json(await call("/api/claude/login/code", { code: "nope#s1" }));
    assert.equal(r.end.ok, false);
    assert.equal(r.end.why, "failed");
    assert.equal(r.hhd, undefined, "no login-check after a sign-in that did not work");
    assert.match(r.end.said, /invalid code/);
    assert.deepEqual(r.login, { kind: "none" });
  });
});

test("claude: the owner's own desktop — the browser finishes the sign-in by itself, no code", async () => {
  setLang("en");
  await withClaude(async (call, dir) => {
    writeFileSync(join(dir, "mode"), "auto");
    const r = await json(await call("/api/claude/login", { method: "console" }));
    assert.deepEqual(r.end, { ok: true });
    assert.equal(r.link, undefined);
    assert.deepEqual(r.login, { kind: "subscription", plan: "Max" });
    assert.equal(readFileSync(join(dir, "method"), "utf8").trim(), "--console");
  });
});

test("claude: a sign-in left waiting is stopped after its time, and the owner can stop one", async () => {
  setLang("en");
  await withClaude(async (call, dir) => {
    writeFileSync(join(dir, "mode"), "hang");
    assert.equal((await json(await call("/api/claude/login", {}))).running, true);
    // asked until it ends, not after a fixed wait: a busy machine starts the stand-in slower
    let r: Record<string, any> = {};
    for (const until = Date.now() + 15_000; Date.now() < until && !r.end;) {
      await new Promise((ok) => setTimeout(ok, 200));
      r = await json(await call("/api/claude/login/state", {}));
    }
    assert.deepEqual(r.end, { ok: false, why: "timeout" });
    assert.equal(r.link, undefined);
    assert.equal((await json(await call("/api/claude/login", {}))).running, true, "a new one can start");
    const c = await json(await call("/api/claude/login/cancel", {}));
    assert.deepEqual(c.end, { ok: false, why: "cancelled" });
  }, { timeoutMs: 3_000 });
});

test("claude: the writes take the console's checks — the owner's token, this origin, x-hh-console", async () => {
  setLang("en");
  await withClaude(async (call) => {
    const h = { "content-type": "application/json", "x-hh-console": "1", "x-hh-owner": TOKEN };
    assert.equal((await call("/api/claude/login", {}, { ...h, "x-hh-owner": "x".repeat(64) })).status, 403);
    assert.equal((await call("/api/claude/login", {}, { ...h, "x-hh-console": "" })).status, 403);
    assert.equal((await call("/api/claude/login", {}, { ...h, origin: "http://evil.example" })).status, 403);
    assert.equal((await call("/api/claude/login/state", {})).status, 404, "nothing started yet");
  });
});

test("claude: a link that is not Claude's sign-in page reaches no browser — the sign-in ends and is stopped", async () => {
  setLang("en");
  for (const mode of ["local", "lookalike"]) {
    await withClaude(async (call, dir) => {
      writeFileSync(join(dir, "mode"), mode);
      const r = await json(await call("/api/claude/login", {}));
      assert.deepEqual(r.end, { ok: false, why: "failed", badLink: true }, mode);
      assert.equal(r.link, undefined, mode);
      assert.ok(!JSON.stringify(r).includes("127.0.0.1") && !JSON.stringify(r).includes("evil"), mode);
      assert.equal((await json(await call("/api/claude/login", {}))).end?.badLink, true, "a new one may start, and is stopped again");
    });
  }
});

test("claude: what Claude Code last said is passed on without any address in it", async () => {
  setLang("en");
  await withClaude(async (call, dir) => {
    writeFileSync(join(dir, "mode"), "die");
    await call("/api/claude/login", {});
    const r = await json(await call("/api/claude/login/state", {}));
    assert.equal(r.end.why, "failed");
    assert.ok(!JSON.stringify(r).includes("https://"), JSON.stringify(r));
  });
});

test("claude: the bar's look every minute starts no Claude Code — auth status runs for settings, a newly refused login, or after ten minutes", async () => {
  setLang("en");
  await withClaude(async (call, dir, hh) => {
    const runs = () => { try { return readFileSync(join(dir, "statuscalls"), "utf8").split("\n").filter(Boolean).length; } catch { return 0; } };
    await call("/api/claude");
    assert.equal(runs(), 1, "nothing read yet: read once");
    await call("/api/claude"); await call("/api/claude");
    assert.equal(runs(), 1, "the minute's look: hhd only");
    await call("/api/claude?fresh=1");
    assert.equal(runs(), 2, "settings opened: read now");
    hh.failing = true;
    assert.equal((await json(await call("/api/claude"))).failing, true);
    assert.equal(runs(), 3, "hhd newly says the login is refused: read now");
    await call("/api/claude");
    assert.equal(runs(), 3, "still refused: no more");
  });
});
