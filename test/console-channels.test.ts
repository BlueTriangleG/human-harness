// The console's settings → environment, channels (src/console/routes/channels.ts over src/channels/manage.ts): every write
// behind the owner's token; what the page reads has no secret and the owner's ids by their last four, all of them only
// when asked. A temporary role, an install that runs nothing, a service manager that stops nothing; no pairing is started.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createNet } from "node:net";
import { join } from "node:path";
import { tmpDir } from "./tmp.ts";
import { testConfig } from "./helpers.ts";
import { openDb } from "../src/store/db.ts";
import { launchd } from "../src/services/launchd.ts";
import { createConsole } from "../src/console/server.ts";
import { CHANNEL_WRITES } from "../src/console/routes/channels.ts";

const TOKEN = "d".repeat(64);
const OPENID = "BBBBBBBBBBBBBBBBBBBBBBBBBBBB1234";
const SECRET = "sec-NOT-ON-THE-PAGE";

test("channels: every write takes the owner's token; connect, who, disconnect, delete — no secret back, ids by their last four until asked", async () => {
  const dir = tmpDir("hh-chan-console-");
  const tokenFile = join(dir, "owner.sha256");
  writeFileSync(tokenFile, `${createHash("sha256").update(TOKEN).digest("hex")}\n`);
  const cfg = testConfig({ stateDir: join(dir, "state"), workspace: join(dir, "ws"), modules: {}, launchd: { hhd: "ai.hh.chdemo.hhd", console: "ai.hh.chdemo.console" } });
  mkdirSync(join(cfg.workspace, "memory", "people"), { recursive: true });
  mkdirSync(join(cfg.stateDir, "repair"), { recursive: true });
  writeFileSync(join(cfg.workspace, "memory/people/registry.json"), JSON.stringify({ owner: { privacy: "owner", senders: [] } }));
  const file = join(dir, "instance.json");
  writeFileSync(file, JSON.stringify({ id: "chdemo" }), { mode: 0o600 });
  const saved = process.env.HH_CONFIG;
  process.env.HH_CONFIG = file;
  // the role as its file says now: its channels from the file
  const load = () => ({ ...cfg, channels: (JSON.parse(readFileSync(file, "utf8")) as { channels?: typeof cfg.channels }).channels ?? {} });
  const sock = join(dir, "hh.sock");
  const hhd = createNet((c) => c.on("data", () => c.end(`${JSON.stringify({ ok: true, data: {} })}\n`)));
  await new Promise<void>((r) => hhd.listen(sock, () => r()));
  const dbPath = join(dir, "hh.db");
  openDb(dbPath).close();
  const server = createConsole({
    dbPath, sockPath: sock, projectsDir: dir, logPath: join(dir, "hh.jsonl"), pageHtml: "<!doctype html><title>t</title>",
    names: { me: "Mira", owner: "Sam" }, tell: { owner: "Sam", tokenFile, roleId: "chdemo" },
    channels: { load, install: async () => ({ lines: ["installed"], failed: false }), svc: launchd({ dir: tmpDir("hh-agents-"), uid: 501, launchctl: async () => ({ code: 0, stderr: "" }) }) },
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const owner = { "content-type": "application/json", origin: base, "x-hh-console": "1", "x-hh-owner": TOKEN };
  const { "x-hh-owner": _, ...noToken } = owner;
  const post = (path: string, body: unknown, headers: Record<string, string> = owner) => fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  const state = async () => (await (await fetch(`${base}/api/channels`, { headers: { "x-hh-owner": TOKEN } })).json()) as { channels: Array<Record<string, any>>; install: { state: string } | null };
  try {
    assert.equal((await fetch(`${base}/api/channels`)).status, 403, "the read is the owner's");
    for (const path of CHANNEL_WRITES) {
      const r = await post(path, { app: "qq", name: "qqbot", allow: [OPENID], appId: "1900000001", appSecret: SECRET, phone: "+6155500010" }, noToken);
      assert.equal(r.status, 403, path);
    }
    assert.deepEqual((await state()).channels, [], "no token: nothing connected");

    const c = await post("/api/channels/connect", { app: "qq", allow: [OPENID], groupAllow: [], ownerId: OPENID, appId: "1900000001", appSecret: SECRET });
    const cb = await c.text();
    assert.equal(c.status, 200, cb);
    assert.ok(!cb.includes(SECRET) && !cb.includes(OPENID), "the answer: no secret, the id by its last four");
    assert.equal(statSync(join(cfg.stateDir, "channels", "qqbot.json")).mode & 0o777, 0o600);
    for (let i = 0; i < 50 && (await state()).install?.state === "installing"; i++) await new Promise((r) => setTimeout(r, 50));
    const s = await state();
    assert.equal(s.install?.state, "done");
    assert.equal(s.channels[0]!.name, "qqbot");
    assert.equal(s.channels[0]!.configured, true);
    assert.deepEqual(s.channels[0]!.who, { dm: ["…1234"], group: [] });
    assert.ok(!JSON.stringify(s).includes(SECRET) && !JSON.stringify(s).includes(OPENID));
    assert.deepEqual(await (await post("/api/channels/who", { name: "qqbot" })).json(), { ok: true, dm: [OPENID], group: [] }, "every id, when the owner asks");

    assert.equal((await post("/api/channels/restart", { name: "../x" })).status, 400, "a name that is not one");
    assert.equal((await post("/api/channels/pair", { phone: "call me" })).status, 400, "a phone that is not one: no pairing");
    const d = await post("/api/channels/disconnect", { name: "qqbot" });
    const db = (await d.json()) as Record<string, unknown>;
    assert.equal(db.ok, true, JSON.stringify(db));
    assert.ok(typeof db.keptIn === "string" && typeof db.secret === "string" && !JSON.stringify(db).includes(SECRET), "where its secret is now, never the secret");
    const left = (await state()).channels.find((x) => x.name === "qqbot")!;
    assert.equal(left.configured, false);
    assert.equal(left.removed, 1);
    // the delete asks for the name once more: without it, or another, nothing goes
    for (const body of [{ name: "qqbot" }, { name: "qqbot", confirm: "whatsapp" }]) assert.equal((await post("/api/channels/delete", body)).status, 400, JSON.stringify(body));
    assert.equal((await state()).channels.find((x) => x.name === "qqbot")!.removed, 1, "nothing deleted");
    const del = (await (await post("/api/channels/delete", { name: "qqbot", confirm: "qqbot" })).json()) as { ok: boolean; deleted: number };
    assert.equal(del.ok, true);
    assert.ok(del.deleted >= 1);
  } finally {
    if (saved === undefined) delete process.env.HH_CONFIG; else process.env.HH_CONFIG = saved;
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => hhd.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});
