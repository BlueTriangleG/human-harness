// The owner's app upgrading this machine's HH (src/upgrade.ts): a temporary install folder and a stand-in npx that only
// says what it was asked; npm is never reached.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startRollback, startUpgrade, upgradable, upgradeState } from "../src/upgrade.ts";
import { tmpDir } from "./tmp.ts";

const settled = async (w: Parameters<typeof upgradeState>[0]) => {
  for (let i = 0; i < 100 && upgradeState(w)?.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
  return upgradeState(w)!;
};

test("upgrade: only an HH npx installed, only to a newer version, one run at a time in the background, its end read from the files; a rollback only with one kept", async () => {
  const d = tmpDir("hh-upgrade-");
  const dir = join(d, "human-harness"), bin = join(d, "bin");
  mkdirSync(dir);
  mkdirSync(bin);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "0.1.4" }));
  const npx = (body: string) => { writeFileSync(join(bin, "npx"), `#!/bin/sh\necho "npx $*"\n${body}\n`); chmodSync(join(bin, "npx"), 0o755); };
  npx("sleep 0.3");
  const w = { dir, repo: dir, path: `${bin}:/usr/bin:/bin`, stateDir: join(d, "state") }, git = { ...w, repo: d };
  assert.equal(upgradable(git).npx, false, "an HH deployed some other way has no button");
  assert.deepEqual(startUpgrade("0.1.5", "en", git), { ok: false, why: "not-npx" });
  assert.deepEqual(startUpgrade("0.1.4", "en", w), { ok: false, why: "not-newer" });
  assert.deepEqual(startUpgrade("0.1.5 && echo", "en", w), { ok: false, why: "bad-version" });
  assert.deepEqual(startRollback("en", w), { ok: false, why: "nothing-kept" });
  // a role whose code repair deploys: updated by its deploys, never from npm, even from npx's folder
  mkdirSync(join(d, "state", "repair"), { recursive: true });
  writeFileSync(join(d, "state", "repair", "deployed.json"), JSON.stringify({ commit: "abc" }));
  assert.deepEqual([upgradable(w).deploy, upgradable(w).npx], [true, false]);
  assert.deepEqual(startUpgrade("0.1.5", "en", w), { ok: false, why: "deploy" });
  assert.deepEqual(startRollback("en", w), { ok: false, why: "deploy" });
  rmSync(join(d, "state", "repair"), { recursive: true });
  const r = startUpgrade("0.1.5", "zh", w);
  assert.ok(r.ok && r.state.state === "running" && r.state.from === "0.1.4" && r.state.to === "0.1.5", JSON.stringify(r));
  assert.deepEqual(startUpgrade("0.1.5", "en", w), { ok: false, why: "running" }, "one at a time");
  const done = await settled(w);
  assert.deepEqual([done.state, done.code, done.lines], ["done", 0, ["npx -y human-harness@0.1.5 --upgrade --yes --lang zh"]]);
  mkdirSync(`${dir}.previous`);
  writeFileSync(join(`${dir}.previous`, "package.json"), JSON.stringify({ version: "0.1.3" }));
  assert.equal(upgradable(w).previous, "0.1.3");
  npx("exit 3");
  assert.ok(startRollback("en", w).ok);
  const back = await settled(w);
  assert.deepEqual([back.action, back.state, back.code, back.to, back.lines], ["rollback", "failed", 3, "0.1.3", ["npx -y human-harness@0.1.4 --rollback --yes --lang en"]]);
});
