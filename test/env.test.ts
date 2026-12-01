// What a role needs around it, read in one go (src/env.ts), and the one way the owner's app changes its instance config
// (src/config-write.ts): a temporary role's files, never a live one's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { envReadout } from "../src/env.ts";
import { configChangedMark, writeConfig } from "../src/config-write.ts";
import { bridgeFile } from "../src/channels/setup.ts";
import { langCode } from "../src/lang/index.ts";
import { checkModule } from "../src/modules/doctor.ts";
import { loadModules } from "../src/modules/load.ts";
import { saveOpenAIKey } from "../src/openai.ts";
import { appSource, builtFromHere } from "../src/services/app.ts";
import { testConfig } from "./helpers.ts";
import { tmpDir } from "./tmp.ts";

test("env: the light readout has items in all ten groups, each a state and a sentence; a secret is only said to be there", async () => {
  const d = tmpDir("hh-env-");
  const cfg = testConfig({ stateDir: join(d, "state"), workspace: join(d, "ws") });
  cfg.channels = {};   // a role connected to nothing: the channels group says so
  saveOpenAIKey(cfg.stateDir, "sk-test-not-a-real-key-0000000000");
  const r = await envReadout(cfg, { status: { claudeAuth: { failing: false }, quotaUsed: { fiveHour: 12, sevenDay: 30 }, startedAt: Date.now() } });
  assert.deepEqual([...new Set(r.items.map((i) => i.group))].sort(), ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"]);
  for (const g of "ABCDEFGHIJ") assert.ok(r.items.some((i) => i.group === g && i.state !== "unknown"), `group ${g} has an item with a state of its own`);
  assert.ok(r.items.every((i) => i.text && ["ok", "setup", "broken", "unknown", "off"].includes(i.state)));
  assert.ok(r.items.filter((i) => i.heavy).every((i) => i.state === "unknown"), "nothing that starts a program ran");
  assert.equal(r.items.find((i) => i.key === "openai.key")?.state, "ok");
  assert.ok(!JSON.stringify(r).includes("sk-test"), "never the key itself");
  // the evening reflection: off by default; its list counted, never read out
  assert.deepEqual(r.items.find((i) => i.key === "schedule.reflect")?.fill, { on: false, lead: 15, minutes: 10 });
  mkdirSync(join(cfg.workspace, "reflect"), { recursive: true });
  writeFileSync(join(cfg.workspace, "reflect", "topics.md"), "# list\n- one secret topic\n- two\n");
  const listed = (await envReadout(cfg, { lang: "en" })).items.find((i) => i.key === "reflect.topics")!;
  assert.deepEqual([listed.fill, listed.fix], [{ file: "reflect/topics.md", there: true, n: 2 }, { app: "config" }]);
  assert.ok(!listed.text.includes("secret"), "how many topics, not what they say");
});

test("env: a module that is off is not checked, only what it is for, and has no fix; the rest carry a mode; sentences in the page's language without switching the pack the role reads", async () => {
  const d = tmpDir("hh-envmod-");
  const cfg = testConfig({ stateDir: join(d, "state"), workspace: join(d, "ws") });
  const was = langCode();
  const r = await envReadout(cfg, { lang: was === "zh" ? "en" : "zh" });
  const backup = r.items.find((i) => i.key === "module.backup")!;
  assert.deepEqual([backup.state, backup.fill?.mode, backup.fix], ["off", "off", undefined]);
  assert.equal(r.items.find((i) => i.key === "module.learning")?.fill?.mode, "required");
  assert.equal(langCode(), was, "the pack in use is the same after");
  const mods = await loadModules(cfg);
  const learning = mods.found.find((f) => f.name === "learning")!;
  const zh = await checkModule(cfg, mods, learning, { lang: "zh" }), en = await checkModule(cfg, mods, learning, { lang: "en" });
  assert.match(zh.items.map((i) => i.text).join(), /只按字面/);
  assert.match(en.items.map((i) => i.text).join(), /by their words only/);
  assert.equal(r.deepSeconds, null, "no deep read yet: how long one takes is not known");
  assert.deepEqual(r.items.find((i) => i.key === "version.npm")?.fill, { npx: false }, "not npx's folder: no upgrade from the app");
  mkdirSync(join(cfg.stateDir, "repair"), { recursive: true });
  writeFileSync(join(cfg.stateDir, "repair", "deployed.json"), JSON.stringify({ commit: "abc" }));
  const deployed = (await envReadout(cfg, { lang: "en" })).items.find((i) => i.key === "version.npm")!;
  assert.deepEqual([deployed.state, deployed.fill, deployed.fix, deployed.heavy], ["ok", { deploy: true, npx: false }, undefined, undefined], "a role repair deploys: updated by its deploys, npm not asked, no upgrade");
  assert.match(deployed.text, /updated by its deploys/);
  const hhd = r.items.find((i) => i.key === "service.hhd")!;
  assert.equal(hhd.state, "broken", "no status: hhd is not answering");
  assert.match((hhd.fix as { command: string }).command, /^(launchctl kickstart -k gui\/\d+\/|systemctl --user restart )\S*hhd\b/, "it cannot restart itself: the service manager's command");
});

test("env: one deep read at a time, kept a few minutes (fresh reads again); after it, how long one takes is known", async () => {
  const d = tmpDir("hh-envdeep-");
  const cfg = testConfig({ stateDir: join(d, "state"), workspace: join(d, "ws"), kernel: { claudeExecutable: join(d, "no-claude") } });
  mkdirSync(cfg.stateDir, { recursive: true });
  const real = globalThis.fetch;
  let asked = 0;
  globalThis.fetch = (async () => { asked++; await new Promise((res) => setTimeout(res, 50)); return new Response(JSON.stringify({ version: "0.0.1" })); }) as typeof fetch;
  try {
    const [a, b] = await Promise.all([envReadout(cfg, { deep: true }), envReadout(cfg, { deep: true })]);
    assert.equal(asked, 1, "the second asker waits for the same read");
    assert.equal(a, b);
    assert.equal(await envReadout(cfg, { deep: true }), a, "kept");
    assert.notEqual(await envReadout(cfg, { deep: true, fresh: true }), a);
    assert.equal(asked, 2);
    assert.equal(typeof (await envReadout(cfg)).deepSeconds, "number");
  } finally { globalThis.fetch = real; }
});

test("env: a bridged channel says who may write to it by the last four characters of each id, and its login files' modes with the chmod that fixes them", async () => {
  const d = tmpDir("hh-envch-");
  const cfg = testConfig({ stateDir: join(d, "state"), workspace: join(d, "ws") });
  cfg.channels = { wa: { via: "bridge" } };
  const auth = join(d, "wa.auth");
  mkdirSync(auth, { mode: 0o755 });
  mkdirSync(join(cfg.stateDir, "channels"), { recursive: true });
  writeFileSync(bridgeFile(cfg.stateDir, "wa"), JSON.stringify({ auth, allowFrom: ["+4470001234", "+4470005678"], groupAllowFrom: ["*"] }), { mode: 0o644 });
  const r = await envReadout(cfg);
  const ch = r.items.find((i) => i.key === "channel.wa")!;
  assert.deepEqual([ch.fill?.dm, ch.fill?.dmTails, ch.fill?.groupAnyone], [2, "…1234, …5678", true]);
  assert.ok(!JSON.stringify(r).includes("70001234"), "never a whole number");
  const files = r.items.find((i) => i.key === "bridgefile.wa")!;
  assert.equal(files.state, "broken");
  assert.deepEqual(files.fix, { command: `chmod 600 ${bridgeFile(cfg.stateDir, "wa")} && chmod 700 ${auth}` });
});

test("app source: an app says which sources it was built from — these, older ones, or not said", () => {
  const d = tmpDir("hh-appsrc-");
  const plist = (app: string, src?: string) => { mkdirSync(join(d, app, "Contents"), { recursive: true }); writeFileSync(join(d, app, "Contents", "Info.plist"), `<dict>${src ? `<key>HHSource</key><string>${src}</string>` : ""}</dict>`); };
  plist("now.app", appSource()); plist("old.app", "0123456789abcdef"); plist("before.app");
  assert.deepEqual([builtFromHere(join(d, "now.app")), builtFromHere(join(d, "old.app")), builtFromHere(join(d, "before.app")), builtFromHere(join(d, "none.app"))], [true, false, null, null]);
});

test("config write: a key off the list is refused and the file left alone; an allowed one is written with a backup of the file's mode, a repair log line without the value, and the mark for hhd", async () => {
  const d = tmpDir("hh-cfgw-");
  const cfg = testConfig({ stateDir: join(d, "state"), workspace: join(d, "ws") });
  const file = join(d, "instance.json");
  writeFileSync(file, `${JSON.stringify({ id: "mira", schedule: { timezone: "UTC" }, names: { me: "米拉", owner: "ada" } }, null, 2)}\n`, { mode: 0o640 });
  const before = readFileSync(file, "utf8");
  assert.deepEqual(await writeConfig(cfg, { "names.owner": "eve" }, { by: "owner-app", file }), { ok: false, why: "not-allowed", key: "names.owner" });
  assert.equal((await writeConfig(cfg, { "schedule.timezone": "Mars/Base" }, { by: "owner-app", file })).ok, false, "checked");
  assert.equal(readFileSync(file, "utf8"), before, "refused: nothing written");
  assert.deepEqual(await writeConfig(cfg, { "schedule.timezone": "Australia/Melbourne" }, { by: "owner-app", file }), { ok: true, keys: ["schedule.timezone"], restart: "calm" });
  assert.equal((JSON.parse(readFileSync(file, "utf8")) as { schedule: { timezone: string } }).schedule.timezone, "Australia/Melbourne");
  assert.equal(statSync(file).mode & 0o777, 0o640, "the file keeps its mode");
  const backup = readdirSync(d).find((f) => f.startsWith("instance.json.bak-"))!;
  assert.equal(readFileSync(join(d, backup), "utf8"), before, "the file as it was, beside it");
  assert.equal(statSync(join(d, backup)).mode & 0o777, 0o640);
  const log = readFileSync(join(cfg.stateDir, "repair", "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(log.length, 1);
  assert.deepEqual([log[0]!.kind, log[0]!.by, log[0]!.keys], ["config", "owner-app", ["schedule.timezone"]]);
  assert.ok(!JSON.stringify(log).includes("Melbourne"), "the key, never its value");
  assert.ok(existsSync(configChangedMark(cfg.stateDir)), "hhd takes it up once she is calm");
});

test("config write: kernel.env by variable — one set leaves the others alone, null removes one, a bad name is refused, the log names the variable and never its value", async () => {
  const d = tmpDir("hh-cfgenv-");
  const cfg = testConfig({ stateDir: join(d, "state"), workspace: join(d, "ws") });
  const file = join(d, "instance.json");
  writeFileSync(file, `${JSON.stringify({ id: "mira", kernel: { env: { KEEP: "kept-value", DROP: "gone-value" } } }, null, 2)}\n`, { mode: 0o600 });
  const env = () => (JSON.parse(readFileSync(file, "utf8")) as { kernel: { env: Record<string, string> } }).kernel.env;
  assert.equal((await writeConfig(cfg, { "kernel.env.NEW_ONE": "new-value" }, { by: "owner-app", file })).ok, true);
  assert.deepEqual(env(), { KEEP: "kept-value", DROP: "gone-value", NEW_ONE: "new-value" }, "one set, the others as they were");
  assert.equal((await writeConfig(cfg, { "kernel.env.DROP": null }, { by: "owner-app", file })).ok, true);
  assert.deepEqual(env(), { KEEP: "kept-value", NEW_ONE: "new-value" }, "null removes it");
  assert.deepEqual(await writeConfig(cfg, { "kernel.env.9BAD": "x" }, { by: "owner-app", file }), { ok: false, why: "not-allowed", key: "kernel.env.9BAD" });
  assert.equal((await writeConfig(cfg, { "kernel.env": { ALL: "x" } }, { by: "owner-app", file })).ok, false, "the whole table is not the app's to replace");
  const log = readFileSync(join(cfg.stateDir, "repair", "log.jsonl"), "utf8");
  assert.match(log, /"kernel\.env\.NEW_ONE"/);
  assert.ok(!/value/.test(log), "no value in the log");
});

test("config write: a tier's model is tried first; one that does not answer is not written, its error back; one that does is", async () => {
  const d = tmpDir("hh-cfgmodel-");
  const cfg = testConfig({ stateDir: join(d, "state"), workspace: join(d, "ws") });
  const file = join(d, "instance.json");
  writeFileSync(file, `${JSON.stringify({ id: "mira", models: { opus: "claude-opus-5-5" } }, null, 2)}\n`, { mode: 0o600 });
  const tried: string[] = [];
  const ask = async (a: { model: string }) => { tried.push(a.model); if (a.model === "claude-nope") throw new Error("ask failed: api_error:invalid_request"); return { text: "OK" }; };
  assert.deepEqual(await writeConfig(cfg, { "models.opus": "claude-nope" }, { by: "owner-app", file, ask }), { ok: false, why: "model-failed", key: "models.opus", detail: "invalid_request" });
  assert.equal((JSON.parse(readFileSync(file, "utf8")) as { models: { opus: string } }).models.opus, "claude-opus-5-5", "not written");
  assert.equal((await writeConfig(cfg, { "models.opus": "claude-sonnet-5-5" }, { by: "owner-app", file, ask })).ok, true);
  assert.equal((JSON.parse(readFileSync(file, "utf8")) as { models: { opus: string } }).models.opus, "claude-sonnet-5-5");
  assert.deepEqual(tried, ["claude-nope", "claude-sonnet-5-5"]);
});
