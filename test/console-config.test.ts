// The console's settings → environment, changing the role's config (src/console/routes/config.ts over src/config-write.ts):
// what the page reads (Claude Code's environment by name only), and a change only with the owner's token, through the
// list of keys the app may change. A temporary role's file, never a live one's; no model is tried here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNet } from "node:net";
import { join } from "node:path";
import { tmpDir } from "./tmp.ts";
import { testConfig } from "./helpers.ts";
import { openDb } from "../src/store/db.ts";
import { createConsole } from "../src/console/server.ts";

const TOKEN = "f".repeat(64);

test("config: the page reads names, never values; a change takes the owner's token and the app's list of keys", async () => {
  const dir = tmpDir("hh-cfg-console-");
  const tokenFile = join(dir, "owner.sha256");
  writeFileSync(tokenFile, `${createHash("sha256").update(TOKEN).digest("hex")}\n`);
  const file = join(dir, "instance.json");
  writeFileSync(file, `${JSON.stringify({ id: "mira", schedule: { timezone: "UTC" } }, null, 2)}\n`, { mode: 0o600 });
  const cfg = testConfig({ stateDir: join(dir, "state"), workspace: join(dir, "ws"), kernel: { env: { SECRET_THING: "s3cr3t-value" } } });
  const sock = join(dir, "hh.sock");
  const hhd = createNet((c) => c.on("data", () => c.end(`${JSON.stringify({ ok: true, data: {} })}\n`)));
  await new Promise<void>((r) => hhd.listen(sock, () => r()));
  const dbPath = join(dir, "hh.db");
  openDb(dbPath).close();
  const server = createConsole({
    dbPath, sockPath: sock, projectsDir: dir, logPath: join(dir, "hh.jsonl"), pageHtml: "<!doctype html><title>t</title>",
    names: { me: "Mira", owner: "Sam" }, tell: { owner: "Sam", tokenFile, roleId: "mira" }, config: { load: () => cfg, file },
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const owner = { "content-type": "application/json", origin: base, "x-hh-console": "1", "x-hh-owner": TOKEN };
  const post = (changes: unknown, headers: Record<string, string> = owner) => fetch(`${base}/api/config`, { method: "POST", headers, body: JSON.stringify({ changes }) });
  try {
    assert.equal((await fetch(`${base}/api/config`)).status, 403, "the read is the owner's");
    const view = await (await fetch(`${base}/api/config`, { headers: { "x-hh-owner": TOKEN } })).text();
    assert.ok(view.includes("SECRET_THING") && !view.includes("s3cr3t"), "the environment by name, never its value");

    const before = readFileSync(file, "utf8");
    const { "x-hh-owner": _, ...noToken } = owner;
    const refused = await post({ "schedule.timezone": "Australia/Melbourne" }, noToken);
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as { check: string }).check, "token");
    assert.equal(readFileSync(file, "utf8"), before, "no token: nothing written");

    const off = await post({ "names.owner": "eve" });
    assert.equal(off.status, 400);
    assert.equal(((await off.json()) as { why: string }).why, "not-allowed");
    assert.equal(readFileSync(file, "utf8"), before);

    const done = await post({ "schedule.timezone": "Australia/Melbourne", "kernel.env.NEW_ONE": "x" });
    assert.equal(done.status, 200);
    assert.deepEqual(await done.json(), { ok: true, keys: ["schedule.timezone", "kernel.env.NEW_ONE"], restart: "calm" });
    const now = JSON.parse(readFileSync(file, "utf8")) as { schedule: { timezone: string }; kernel: { env: Record<string, string> } };
    assert.equal(now.schedule.timezone, "Australia/Melbourne");
    assert.equal(now.kernel.env.NEW_ONE, "x");
    assert.equal((await post([1])).status, 400, "changes are an object");

    // a restart asked for: once calm, the mark hhd takes it by (only with the token)
    const mark = join(cfg.stateDir, "restart-asked");
    assert.equal((await fetch(`${base}/api/restart`, { method: "POST", headers: noToken, body: "{}" })).status, 403);
    assert.ok(!existsSync(mark), "no token: no restart asked");
    const asked = await fetch(`${base}/api/restart`, { method: "POST", headers: owner, body: "{}" });
    assert.deepEqual(await asked.json(), { ok: true, restart: "calm" });
    assert.ok(existsSync(mark));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => hhd.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config: the evening reflection — its switch and minutes through the app's list of keys, its list read and saved only with the owner's token and never over the role's own change", async () => {
  const dir = tmpDir("hh-cfg-reflect-");
  const tokenFile = join(dir, "owner.sha256");
  writeFileSync(tokenFile, `${createHash("sha256").update(TOKEN).digest("hex")}\n`);
  const file = join(dir, "instance.json");
  writeFileSync(file, `${JSON.stringify({ id: "mira", schedule: { timezone: "UTC" } }, null, 2)}\n`, { mode: 0o600 });
  const cfg = testConfig({ stateDir: join(dir, "state"), workspace: join(dir, "ws") });
  const sock = join(dir, "hh.sock");
  const hhd = createNet((c) => c.on("data", () => c.end(`${JSON.stringify({ ok: true, data: {} })}\n`)));
  await new Promise<void>((r) => hhd.listen(sock, () => r()));
  const dbPath = join(dir, "hh.db");
  openDb(dbPath).close();
  const server = createConsole({
    dbPath, sockPath: sock, projectsDir: dir, logPath: join(dir, "hh.jsonl"), pageHtml: "<!doctype html><title>t</title>",
    names: { me: "Mira", owner: "Sam" }, tell: { owner: "Sam", tokenFile, roleId: "mira" }, config: { load: () => cfg, file },
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const owner = { "content-type": "application/json", origin: base, "x-hh-console": "1", "x-hh-owner": TOKEN };
  const { "x-hh-owner": _, ...noToken } = owner;
  const post = (path: string, body: unknown, headers: Record<string, string> = owner) => fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  const list = join(cfg.workspace, "reflect", "topics.md");
  type Topics = { there: boolean; text: string; version: string; file: string };
  const topics = async (): Promise<Topics> => (await (await fetch(`${base}/api/reflect/topics`, { headers: { "x-hh-owner": TOKEN } })).json()) as Topics;
  try {
    // the switch and the two minutes: in the app's list; the list's place is not
    const view = (await (await fetch(`${base}/api/config`, { headers: { "x-hh-owner": TOKEN } })).json()) as { reflect: unknown };
    assert.deepEqual(view.reflect, { enabled: false, leadMinutes: 15, minutes: 10 }, "off by the code's default, with its minutes");
    assert.equal((await post("/api/config", { changes: { "schedule.reflect.enabled": true } }, noToken)).status, 403);
    const on = await post("/api/config", { changes: { "schedule.reflect.enabled": true, "schedule.reflect.leadMinutes": 20 } });
    assert.deepEqual(await on.json(), { ok: true, keys: ["schedule.reflect.enabled", "schedule.reflect.leadMinutes"], restart: "calm" });
    assert.deepEqual((JSON.parse(readFileSync(file, "utf8")) as { schedule: { reflect: unknown } }).schedule.reflect, { enabled: true, leadMinutes: 20 });
    assert.ok(existsSync(join(cfg.stateDir, "config-changed")), "taken up by a restart once calm");
    assert.equal(((await (await post("/api/config", { changes: { "schedule.reflect.minutes": 100 } })).json()) as { why: string }).why, "invalid");
    assert.equal(((await (await post("/api/config", { changes: { "schedule.reflect.file": "x.md" } })).json()) as { why: string }).why, "not-allowed");

    // the list: the owner's to read; none yet
    assert.equal((await fetch(`${base}/api/reflect/topics`)).status, 403, "the read is the owner's");
    const none = await topics();
    assert.deepEqual([none.there, none.text, none.version, none.file], [false, "", "none", "reflect/topics.md"]);
    assert.equal((await post("/api/reflect/topics", { text: "- a\n", version: "none" }, noToken)).status, 403);
    assert.ok(!existsSync(list), "no token: nothing written");
    assert.equal((await post("/api/reflect/topics", { text: 1, version: "none" })).status, 400);
    const first = await post("/api/reflect/topics", { text: "# mine\n- what went well\n- what went wrong", version: "none" });
    assert.equal(first.status, 200);
    assert.equal(((await first.json()) as { topics: number }).topics, 2);
    assert.equal(readFileSync(list, "utf8"), "# mine\n- what went well\n- what went wrong\n");

    // the role changes it after the owner read it: the owner's save over the old version writes nothing, and the list as the role has it comes back
    const read = await topics();
    writeFileSync(list, "- what went well\n- the role's own\n");
    const late = await post("/api/reflect/topics", { text: "- only the owner's\n", version: read.version });
    assert.equal(late.status, 409);
    const back = (await late.json()) as { why: string; text: string; version: string };
    assert.deepEqual([back.why, back.text], ["changed", "- what went well\n- the role's own\n"]);
    assert.equal(readFileSync(list, "utf8"), "- what went well\n- the role's own\n", "the role's change is kept");
    // looked at again, against the role's: saved over that version
    assert.equal((await post("/api/reflect/topics", { text: "- only the owner's\n", version: back.version })).status, 200);
    assert.equal(readFileSync(list, "utf8"), "- only the owner's\n");
    assert.ok(!existsSync(join(cfg.stateDir, "restart-asked")), "the list needs no restart");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => hhd.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});
