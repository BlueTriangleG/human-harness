// The console's settings → environment, version (src/console/routes/upgrade.ts over src/upgrade.ts): an upgrade or a
// rollback only with the owner's token; a temporary install folder and a stand-in npx that only says what it was asked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNet } from "node:net";
import { join } from "node:path";
import { tmpDir } from "./tmp.ts";
import { openDb } from "../src/store/db.ts";
import { createConsole } from "../src/console/server.ts";

const TOKEN = "a".repeat(64);

test("upgrade: the owner's token starts it, nothing else does; it runs on by itself and its end is read back", async () => {
  const d = tmpDir("hh-upg-console-");
  const dir = join(d, "human-harness"), bin = join(d, "bin");
  mkdirSync(dir); mkdirSync(bin);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "0.1.4" }));
  writeFileSync(join(bin, "npx"), `#!/bin/sh\necho "npx $*"\n`); chmodSync(join(bin, "npx"), 0o755);
  const tokenFile = join(d, "owner.sha256");
  writeFileSync(tokenFile, `${createHash("sha256").update(TOKEN).digest("hex")}\n`);
  const sock = join(d, "hh.sock");
  const hhd = createNet((c) => c.on("data", () => c.end(`${JSON.stringify({ ok: true, data: {} })}\n`)));
  await new Promise<void>((r) => hhd.listen(sock, () => r()));
  const dbPath = join(d, "hh.db");
  openDb(dbPath).close();
  const server = createConsole({
    dbPath, sockPath: sock, projectsDir: d, logPath: join(d, "hh.jsonl"), pageHtml: "<!doctype html><title>t</title>",
    names: { me: "Mira", owner: "Sam" }, tell: { owner: "Sam", tokenFile, roleId: "mira" },
    upgrade: { where: { dir, repo: dir, path: `${bin}:/usr/bin:/bin` } },
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const owner = { "content-type": "application/json", origin: base, "x-hh-console": "1", "x-hh-owner": TOKEN };
  const { "x-hh-owner": _, ...noToken } = owner;
  const read = async () => (await (await fetch(`${base}/api/upgrade`, { headers: { "x-hh-owner": TOKEN } })).json()) as { npx: boolean; version: string; state: { state: string; lines: string[] } | null };
  try {
    assert.equal((await fetch(`${base}/api/upgrade`)).status, 403, "the read is the owner's");
    for (const path of ["/api/upgrade", "/api/upgrade/rollback"]) {
      assert.equal((await fetch(`${base}${path}`, { method: "POST", headers: noToken, body: JSON.stringify({ to: "0.1.5" }) })).status, 403, path);
    }
    assert.ok(!existsSync(`${dir}.upgrade.json`), "no token: nothing started");
    assert.deepEqual([(await read()).npx, (await read()).version], [true, "0.1.4"]);

    const back = await fetch(`${base}/api/upgrade/rollback`, { method: "POST", headers: owner, body: "{}" });
    assert.equal(back.status, 400);
    assert.equal(((await back.json()) as { why: string }).why, "nothing-kept");
    const r = await fetch(`${base}/api/upgrade`, { method: "POST", headers: owner, body: JSON.stringify({ to: "0.1.5", lang: "zh" }) });
    assert.equal(r.status, 200);
    for (let i = 0; i < 100 && (await read()).state?.state === "running"; i++) await new Promise((s) => setTimeout(s, 50));
    const s = (await read()).state!;
    assert.deepEqual([s.state, s.lines], ["done", ["npx -y human-harness@0.1.5 --upgrade --yes --lang zh"]]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => hhd.close(() => r()));
    rmSync(d, { recursive: true, force: true });
  }
});
