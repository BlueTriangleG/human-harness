// The console's settings → environment (src/console/routes/env.ts): HH's readout (src/env.ts, a stand-in here) with hhd's
// status, light unless the owner asks; the bar's broken items, read at most once a minute; the summary's needsYou, a count.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { createServer as createNet } from "node:net";
import { join } from "node:path";
import { tmpDir } from "./tmp.ts";
import { openDb } from "../src/store/db.ts";
import { createConsole } from "../src/console/server.ts";
import type { EnvItem } from "../src/env.ts";

const TOKEN = "e".repeat(64);
const ITEMS: EnvItem[] = [
  { group: "A", key: "claude.auth", state: "ok", text: "It can think now" },
  { group: "A", key: "claude.version", state: "unknown", heavy: true, text: "not checked yet" },
  { group: "C", key: "channel.whatsapp", state: "broken", fix: { command: "hh channels restart whatsapp" }, text: "whatsapp: not connected" },
  { group: "J", key: "disk.system", state: "broken", text: "nearly full" },
];

test("environment: the readout with hhd's status, light unless asked; broken items kept a minute; a count in the summary, the rest the owner's", async () => {
  const dir = tmpDir("hh-env-console-");
  const tokenFile = join(dir, "owner.sha256");
  writeFileSync(tokenFile, `${createHash("sha256").update(TOKEN).digest("hex")}\n`);
  const sock = join(dir, "hh.sock");
  const hhd = createNet((c) => c.on("data", () => c.end(`${JSON.stringify({ ok: true, data: { alertness: "awake", startedAt: 5 } })}\n`)));
  await new Promise<void>((r) => hhd.listen(sock, () => r()));
  const dbPath = join(dir, "hh.db");
  openDb(dbPath).close();
  const reads: Array<Record<string, unknown>> = [];
  const server = createConsole({
    dbPath, sockPath: sock, projectsDir: dir, logPath: join(dir, "hh.jsonl"), pageHtml: "<!doctype html><title>t</title>",
    names: { me: "Mira", owner: "Sam" }, tell: { owner: "Sam", tokenFile, roleId: "mira" },
    env: { read: async (o) => { reads.push(o); return { items: ITEMS, checkedAt: 7, deep: o.deep === true, deepSeconds: null }; } },
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const get = (path: string, token = true) => fetch(`${base}${path}`, { headers: token ? { "x-hh-owner": TOKEN } : {} });
  try {
    const light = (await (await get("/api/env?lang=zh")).json()) as { items: EnvItem[]; deep: boolean };
    assert.equal(light.deep, false);
    assert.equal(light.items.length, 4);
    assert.deepEqual(reads[0], { deep: false, status: { alertness: "awake", startedAt: 5 }, lang: "zh" }, "light, with hhd's status, in the viewer's language");
    assert.equal(((await (await get("/api/env?deep=1&lang=x<")).json()) as { deep: boolean }).deep, true);
    assert.deepEqual(reads[1], { deep: true, status: { alertness: "awake", startedAt: 5 } }, "asked for: deep; a language that is not one: none");
    await get("/api/env?deep=1&fresh=1");
    assert.equal(reads[2]!.fresh, true, "checked again: not the deep read of a moment ago");

    const before = reads.length;
    const b1 = (await (await get("/api/env/broken?lang=en")).json()) as { items: EnvItem[] };
    const b2 = (await (await get("/api/env/broken?lang=en")).json()) as { items: EnvItem[] };
    assert.deepEqual(b1.items.map((i) => i.key), ["channel.whatsapp", "disk.system"]);
    assert.deepEqual(b2, b1);
    assert.equal(reads.length - before, 1, "the bar's look reads once a minute, light");
    assert.equal(reads.at(-1)!.deep, undefined);

    for (const path of ["/api/env", "/api/env?deep=1", "/api/env/broken"]) assert.equal((await get(path, false)).status, 403, `${path}: the owner's only`);
    const sum = (await (await get("/api/summary", false)).json()) as Record<string, unknown>;
    assert.equal(sum.needsYou, 2, "the summary: how many are broken, never which");
    assert.ok(!JSON.stringify(sum).includes("whatsapp"));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => hhd.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});
