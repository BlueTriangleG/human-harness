// The owner's app on a role's bridged channels (src/channels/manage.ts): what goes back never holds a secret, the owner's
// ids only by their last four, the pairing code only in the answer that starts it; the config written the app's way.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { channelsState, connectChannel, deleteLogin, disconnectChannel, installState, pairingState, restartChannel, startPairing, stopPairing } from "../src/channels/manage.ts";
import type { Connect, LinkUpdate } from "../bridge/whatsapp/link.ts";
import { launchd } from "../src/services/launchd.ts";
import { testConfig } from "./helpers.ts";
import { tmpDir } from "./tmp.ts";

const OPENID = "AAAAAAAAAAAAAAAAAAAAAAAAAAAA0000";
const SECRET = "sec-NEVER-PRINT";
function role() {
  const dir = tmpDir("hh-chman-");
  const cfg = testConfig({ stateDir: join(dir, "state"), workspace: join(dir, "ws"), modules: {}, launchd: { hhd: "ai.hh.aqing.hhd", console: "ai.hh.aqing.console" }, channels: {} });
  mkdirSync(join(cfg.workspace, "memory", "people"), { recursive: true });
  mkdirSync(join(cfg.stateDir, "repair"), { recursive: true });
  writeFileSync(join(cfg.workspace, "memory/people/registry.json"), JSON.stringify({ owner: { privacy: "owner", senders: [] } }));
  const file = join(dir, "instance.json");
  writeFileSync(file, JSON.stringify({ id: "aqing" }), { mode: 0o600 });
  return { dir, cfg, file };
}
async function withConfig<T>(file: string, f: () => Promise<T>): Promise<T> {
  const saved = process.env.HH_CONFIG;
  process.env.HH_CONFIG = file;
  try { return await f(); } finally { if (saved === undefined) delete process.env.HH_CONFIG; else process.env.HH_CONFIG = saved; }
}
const events = (stateDir: string) => readFileSync(join(stateDir, "repair", "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
const agents = () => launchd({ dir: tmpDir("hh-agents-"), uid: 501, launchctl: async () => ({ code: 0, stderr: "" }) });

test("app: connect writes the app's way and starts the install without waiting; disconnect keeps all; delete logs out, then deletes only under channels/", async () => {
  const { dir, cfg, file } = role();
  await withConfig(file, async () => {
    // a channel's name that is not letters, digits, _ and -: refused before anything
    for (const r of [connectChannel(cfg, "qq", { name: "../x", allow: [OPENID], groupAllow: [] }, { by: "owner-app", reload: () => cfg }), await startPairing(cfg, "+6155500010", { name: "a/b" }),
      restartChannel(cfg, "a b"), await disconnectChannel(cfg, "..", { by: "owner-app", svc: agents() }), await deleteLogin(cfg, "x/../y", { by: "owner-app" })]) assert.ok(!r.ok && /letters, digits/.test(r.why), JSON.stringify(r));
    assert.deepEqual([pairingState(cfg, "../x"), stopPairing(cfg, "../x")], [{ state: "none", linked: false }, false]);
    assert.ok(!existsSync(join(cfg.stateDir, "channels")), "nothing written");
    // a wrong id comes back by its last four; nothing written
    const bad = connectChannel(cfg, "whatsapp", { allow: ["+61555000123x"], groupAllow: [] }, { by: "owner-app", reload: () => cfg });
    assert.ok(!bad.ok && !bad.why.includes("+61555000123x") && bad.why.includes("…123x"), JSON.stringify(bad));
    let release = (): void => {};
    const held = new Promise<void>((r) => { release = r; });
    const r = connectChannel(cfg, "qq", { allow: [OPENID], groupAllow: [], appId: "1900000001", appSecret: SECRET, ownerId: OPENID }, { by: "owner-app", reload: () => cfg, install: async () => { await held; return { lines: [`allowed ${OPENID}`], failed: false }; } });
    assert.ok(r.ok && r.install === "installing" && r.channel === "qqbot");
    assert.ok(!JSON.stringify(r).includes(SECRET) && !JSON.stringify(r).includes(OPENID));
    assert.equal(installState(cfg)?.state, "installing");
    const second = connectChannel(cfg, "whatsapp", { allow: ["+6155500010"], groupAllow: [] }, { by: "owner-app", reload: () => cfg });
    assert.ok(!second.ok && /install is running/.test(second.why));
    release();
    await new Promise((res) => setImmediate(res));
    assert.deepEqual(installState(cfg)?.lines, ["allowed …0000"]);
    assert.equal(installState(cfg)?.state, "done");
    const written = events(cfg.stateDir).at(-1)!;
    assert.deepEqual([written.kind, written.by, written.keys], ["config", "owner-app", ["channels.qqbot", "modules.qq"]]);
    assert.ok(!readFileSync(join(cfg.stateDir, "repair", "log.jsonl"), "utf8").includes(SECRET));
    assert.ok(readdirSync(dir).some((f) => /^instance\.json\.bak-\d{14}-app$/.test(f)));
    assert.equal(statSync(file).mode & 0o777, 0o600);

    // a WhatsApp login there too, then both disconnected: moved, not deleted, and said so
    const w = connectChannel(cfg, "whatsapp", { allow: ["+6155500010"], groupAllow: [] }, { by: "owner-app", reload: () => cfg, install: async () => ({ lines: [], failed: false }) });
    assert.ok(w.ok);
    mkdirSync(join(cfg.stateDir, "channels", "whatsapp.auth"));
    writeFileSync(join(cfg.stateDir, "channels", "whatsapp.auth", "creds.json"), "{}");
    const dq = await disconnectChannel(cfg, "qqbot", { by: "owner-app", svc: agents() });
    assert.ok(dq.ok && dq.secret?.endsWith("qqbot.json") && existsSync(dq.secret) && dq.login === null && !dq.phoneStillLinked);
    const dw = await disconnectChannel(cfg, "whatsapp", { by: "owner-app", svc: agents() });
    assert.ok(dw.ok && dw.phoneStillLinked && dw.login !== null && existsSync(join(dw.login, "creds.json")) && dw.secret === null, JSON.stringify(dw));
    assert.deepEqual(events(cfg.stateDir).at(-1)!.keys, ["channels.whatsapp", "modules.whatsapp"]);

    // an older copy that names a login outside the state directory, and a link that points out
    const outside = tmpDir("hh-outside-");
    writeFileSync(join(outside, "creds.json"), "{}");
    const old = join(cfg.stateDir, "channels", "removed-20260101000000");
    mkdirSync(old);
    writeFileSync(join(old, "whatsapp.json"), JSON.stringify({ auth: outside }));
    symlinkSync(outside, join(old, "whatsapp.media"));
    const refused = await deleteLogin(cfg, "whatsapp", { by: "owner-app", connect: async () => { throw new Error("not to be asked"); } });
    assert.ok(!refused.ok && /whatsapp\.media is not under .* nothing was deleted/.test(refused.why), JSON.stringify(refused));
    assert.ok(existsSync(join(old, "whatsapp.json")) && existsSync(dw.login!), "nothing deleted");
    rmSync(join(old, "whatsapp.media"));
    const opened: Connect = async () => ({ on: (u) => { setImmediate(() => u({ connection: "open" })); }, requestPairingCode: async () => "", end: () => {}, logout: async () => {} });
    const gone = await deleteLogin(cfg, "whatsapp", { by: "owner-app", connect: opened });
    assert.ok(gone.ok && gone.loggedOut === 1 && !gone.phoneStillLinked && gone.deleted === 3, JSON.stringify(gone));
    assert.deepEqual(gone.left, [outside]);
    assert.ok(existsSync(join(outside, "creds.json")), "the login outside is left where it is");
    assert.ok(!existsSync(old) && !existsSync(dw.login!) && existsSync(dq.secret!), "whatsapp's copies gone, qqbot's not");
    const said = events(cfg.stateDir).at(-1)!;
    assert.equal(said.kind, "channel");
    assert.ok((said.items as string[]).every((p) => p.startsWith(join(cfg.stateDir, "channels"))));
    // QQ: no login to log out, the secret's file deleted
    const q = await deleteLogin(cfg, "qqbot", { by: "owner-app" });
    assert.ok(q.ok && q.loggedOut === 0 && !existsSync(dq.secret!));
  });
});

test("app: a pairing gives its code once, in its answer only; one at a time; stopped, or given up on after its limit", async () => {
  const { cfg } = role();
  const fake = (scripts: LinkUpdate[][]): Connect => { let n = 0; return async (auth) => { const s = scripts[n++] ?? []; return {
    on: (u) => { setImmediate(() => { for (const x of s) u(x); }); },
    requestPairingCode: async () => { writeFileSync(join(auth, "creds.json"), "{}"); return "ABCD1234"; }, end: () => {} }; }; };
  const r = await startPairing(cfg, "+61 555 000 10", { connect: fake([[{ qr: "x" }, { connection: "close", code: 515 }], [{ connection: "open" }]]), settleMs: 20 });
  assert.deepEqual(r, { ok: true, code: "ABCD1234", channel: "whatsapp", phone: "…0010" });
  const waiting = pairingState(cfg);
  assert.equal(waiting.state, "waiting");
  assert.ok(!JSON.stringify(waiting).includes("ABCD") && !JSON.stringify(waiting).includes("55500010"));
  const again = await startPairing(cfg, "+6155500010", { connect: fake([]) });
  assert.ok(!again.ok && /waiting already/.test(again.why));
  await new Promise((res) => setTimeout(res, 60));
  assert.deepEqual([pairingState(cfg).state, pairingState(cfg).linked], ["linked", true]);
  // a phone that never takes the code: stopped by the owner, or after the limit
  const never: Connect = async () => ({ on: (u) => { setImmediate(() => u({ qr: "x" })); }, requestPairingCode: async () => "WXYZ9876", end: () => {} });
  assert.ok((await startPairing(cfg, "+6155500011", { name: "wa2", connect: never })).ok);
  assert.ok(stopPairing(cfg, "wa2"));
  await new Promise((res) => setTimeout(res, 10));
  assert.deepEqual([pairingState(cfg, "wa2").state, pairingState(cfg, "wa2").why, pairingState(cfg, "wa2").linked], ["stopped", "stopped by the owner", false]);
  assert.ok((await startPairing(cfg, "+6155500011", { name: "wa2", connect: never, limitMs: 20 })).ok);
  await new Promise((res) => setTimeout(res, 60));
  assert.deepEqual([pairingState(cfg, "wa2").state, pairingState(cfg, "wa2").why], ["stopped", "not linked within 10 minutes"]);
});

test("app: each channel's state is times only; the last in and out come from the tail of its bridge's log, not found is null", async () => {
  const { cfg, file } = role();
  writeFileSync(file, JSON.stringify({ id: "aqing", channels: { whatsapp: { via: "bridge" }, qqbot: { via: "bridge" } } }));
  mkdirSync(join(cfg.stateDir, "logs"), { recursive: true });
  const rec = (t: string, msg: string, extra: object = {}) => `${JSON.stringify({ t, level: "info", mod: "bridge.whatsapp", msg, ...extra })}\n`;
  writeFileSync(join(cfg.stateDir, "logs", "ai.hh.aqing.bridge.whatsapp.log"), rec("2026-11-01T00:00:00.000Z", "bridge: in", { group: false, kept: "inbox" }) + "x".repeat(70_000) + "\n"
    + rec("2026-11-20T01:00:00.000Z", "bridge: in", { group: true, kept: "inbox" }) + rec("2026-11-20T01:01:00.000Z", "bridge: out", { ok: true, media: false, ms: 9 })
    + rec("2026-11-20T01:02:00.000Z", "bridge: out", { ok: false, media: false, ms: 9 }) + rec("2026-11-20T01:03:00.000Z", "bridge: listening"));
  const kept = join(cfg.stateDir, "channels", "removed-20261101093000");
  mkdirSync(kept, { recursive: true });
  writeFileSync(join(kept, "qqbot.json"), "{}");
  const st = await withConfig(file, () => channelsState(cfg));
  assert.deepEqual(st, [
    { name: "whatsapp", app: "whatsapp", connected: null, since: null, lastIn: "2026-11-20T01:00:00.000Z", lastOut: "2026-11-20T01:01:00.000Z", linked: false, removed: 0, oldestRemoved: null },
    { name: "qqbot", app: "qq", connected: null, since: null, lastIn: null, lastOut: null, removed: 1, oldestRemoved: "2026-11-01" },
  ]);
});
