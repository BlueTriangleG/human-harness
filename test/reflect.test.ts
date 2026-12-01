// The evening reflection (schedule.reflect, src/reflect.ts): started as focus leadMinutes before the night's sleep, once a
// night; one item a turn — k of N named each time whether or not the turn before did anything — ended when the list is
// through or time is up, and a night out of time leaves the item it stopped at for the next. It waits while she is in a
// turn or on a call, starts late with what is left, and is skipped with a reason when too little is left, the login is
// lost or it is off. The list file is written once and never overwritten; the waking text names only the places whose
// modules are on and starts from the last page's next steps; each item and the night are counted for hh numbers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeBrain, flush } from "./helpers.ts";
import * as P from "../src/lang/zh/prompts.ts";
import { countCites, countNextSteps, ensureTopics, lastPage, ledgerText, readTool, readTopics, reflectOf, reflectText, reflectWindow, rotateTopics } from "../src/reflect.ts";
import { numbers, renderNumbers } from "../src/metrics/numbers.ts";
import type { Db } from "../src/store/db.ts";

const T0 = Date.UTC(2026, 10, 26, 2, 40);   // 02:40 UTC: tonight's sleep is 03:00, the day reflected on (04:00 split) is 11-25
const DAY = "2026-11-25";
const PAGE = `reflect/${DAY}.md`;
const MIN = 60_000;
const LIST = (topics: string[]) => `# 单子\n${topics.map((x) => `- ${x}`).join("\n")}\n`;
const THREE = ["目标：近了还是远了", "流程：哪一步绕了", "又犯：页在眼前为什么没照做"];

/** a role whose modules are these names (no learning runtime), and the lines they give the ledger */
const fakeModules = (names: string[], lines: string[] = []): never => ({
  reflectLines: async () => lines,
  loaded: names.map((name) => ({ spec: { name }, ctx: { dir: "/nonexistent" } })),
  kernel: (k: { env: unknown; mcpServers: unknown }) => ({ env: k.env, mcpServers: k.mcpServers }),
  withTools: (own: unknown) => own,
  guides: () => "",
  run: () => null,
}) as never;

function setup(o: { reflect?: object | null; start?: number; modules?: string[]; moduleLines?: string[]; files?: Record<string, string>; ws?: string; db?: Db } = {}) {
  const ws = o.ws ?? mkdtempSync(join(tmpdir(), "hh-reflect-"));
  for (const [rel, text] of Object.entries(o.files ?? {})) {
    mkdirSync(dirname(join(ws, rel)), { recursive: true });
    writeFileSync(join(ws, rel), text);
  }
  const schedule = { timezone: "UTC", focusSlots: [], focusMinutes: 30, nightSleep: "03:00", wanderEveryMinutes: 0, ...(o.reflect === null ? {} : { reflect: o.reflect ?? { enabled: true } }) };
  const t = makeBrain({ workspace: ws, schedule }, o.start ?? T0, { ...(o.modules ? { modules: fakeModules(o.modules, o.moduleLines) } : {}), ...(o.db ? { db: o.db } : {}) });
  // a log line's own fields (the record has them beside t, level, mod and msg)
  const msgs = (m: string) => t.logs.filter((l) => l.msg === m).map(({ t: _t, level: _l, mod: _m, msg: _g, ...data }) => ({ data }));
  return { t, ws, msgs };
}
type T = ReturnType<typeof setup>["t"];

/** move the clock to a minute past 02:00 (of the given day of November) and tick */
async function at(t: T, minute: number, date = 26): Promise<void> {
  const target = Date.UTC(2026, 10, date, 2, minute);
  if (target > t.clock.now()) t.clock.advance(target - t.clock.now());
  await t.brain.tick();
  await flush();
}

/** one main turn played, then the nudge's few seconds */
async function turn(t: T, script: object): Promise<void> {
  await t.driver.latest("main").play(script as never);
  await flush();
  t.clock.advance(2_000); await flush();
}

test("reflection: not before its window; at 02:45 main is woken with item 1 of N only, a 10-minute focus to 02:55, once a night", async () => {
  const { t, ws, msgs } = setup({ modules: ["repair", "goals"] });
  await at(t, 44);
  assert.equal(msgs("reflect: started").length, 0, "02:44: not yet");
  await at(t, 45);
  assert.deepEqual(msgs("reflect: started").map((l) => l.data), [{ minutes: 10, day: DAY }]);
  const text = t.driver.latest("main").sent.at(-1)!.text;
  const topics = readTopics(join(ws, "reflect/topics.md"));
  assert.equal(readFileSync(join(ws, "reflect/topics.md"), "utf8"), P.REFLECT.defaultList, "no list: the default one is written");
  assert.ok(text.includes(P.REFLECT.head(10, "02:55")), text);
  assert.ok(text.includes(P.REFLECT.list("reflect/topics.md", topics.length)));
  assert.ok(text.includes(P.REFLECT.item(1, topics.length, topics[0]!)));
  assert.ok(!text.includes(topics[1]!), "only the first item: the rest come one at a time");
  assert.ok(text.includes(`${ledgerText([P.REFLECT.lineFocus(0, 0)])}\n\n${P.REFLECT.item(1, topics.length, topics[0]!)}\n${P.REFLECT.how(PAGE)}`), "the ledger, then the item and how");
  assert.equal(t.brain.status().focusSlot, "睡前反思");
  // its time is up at 02:55 with item 1 still under way: 0 of 5 covered; later in the window nothing starts again
  await at(t, 56);
  assert.deepEqual(msgs("reflect: done").map((l) => l.data), [{ minutes: 10, nextSteps: 0, items: 0, of: topics.length, cited: 0, none: 0, day: DAY }]);
  await at(t, 57);
  assert.equal(msgs("reflect: started").length, 1, "once a night");
});

test("reflection: one item a turn — the next is named whether or not the turn before did anything; through the list it ends early, counted", async () => {
  const { t, ws, msgs } = setup({ files: { "reflect/topics.md": LIST(THREE) } });
  await at(t, 45);
  const main = t.driver.latest("main");
  assert.ok(main.sent.at(-1)!.text.includes(P.REFLECT.item(1, 3, THREE[0]!)));
  await turn(t, { tool: { name: "Read", args: { file_path: "memory/bugs.md" } }, say: "NO_REPLY" });
  assert.equal(main.sent.at(-1)!.text, P.REFLECT.next(2, 3, THREE[1]!, "02:55", PAGE));
  await turn(t, { say: "NO_REPLY" });
  assert.equal(main.sent.at(-1)!.text, P.REFLECT.next(3, 3, THREE[2]!, "02:55", PAGE), "the turn before did nothing: the next item all the same");
  mkdirSync(join(ws, "reflect"), { recursive: true });
  writeFileSync(join(ws, PAGE), "## 目标\n对应：第 2 行\n- 下一步：明早先做剪辑\n## 流程\n对应：今天没有\n下一步：回人之前先看笔记\n- 想到的：不算\n");
  const before = main.sent.length;
  await turn(t, { tool: { name: "jot_down", args: { text: "记完第三条" } }, say: "NO_REPLY" });
  assert.deepEqual(msgs("reflect: item").map((l) => l.data), [
    { k: 1, tools: 1, reads: 1, day: DAY }, { k: 2, tools: 0, reads: 0, day: DAY }, { k: 3, tools: 1, reads: 0, day: DAY },
  ]);
  assert.deepEqual(msgs("reflect: done").map((l) => l.data), [{ minutes: 0, nextSteps: 2, items: 3, of: 3, cited: 1, none: 1, day: DAY }], "through the list at 02:45: ends early, not padded to 10 minutes");
  t.clock.advance(5 * MIN); await flush();
  assert.equal(main.sent.length, before, "over: no more nudges");
  assert.equal(t.brain.status().focusSlot, null);
});

test("reflection: a turn woken by someone else in it (a person's message) is not an item: not counted, and the item is named again after it", async () => {
  const { t, msgs } = setup({ files: { "reflect/topics.md": LIST(THREE) } });
  await at(t, 45);
  const main = t.driver.latest("main");
  await main.play({ tool: { name: "Read", args: { file_path: "memory/bugs.md" } }, say: "NO_REPLY" } as never);   // item 1 done
  await flush();
  t.brain.inbound({ from: "ada", text: "在吗", human: true });   // before the nudge's second is up
  await flush();
  assert.ok(main.sent.at(-1)!.text.includes("在吗"), "she has the person's message before the nudge");
  main.busy = true;   // answering (the fake kernel is busy only while a turn plays; a real one from the send)
  t.clock.advance(5_000); await flush();
  await turn(t, { tool: { name: "Read", args: { file_path: "notes/x.md" } }, say: "在的" });
  assert.deepEqual(msgs("reflect: item").map((l) => l.data), [{ k: 1, tools: 1, reads: 1, day: DAY }], "the person's turn is not an item");
  const after = main.sent.at(-1)!.text;   // after a person's turn the wake also carries what that turn left (hints), below
  assert.ok(after.startsWith(P.REFLECT.next(2, 3, THREE[1]!, "02:55", PAGE)), `item 2 is still the one named:\n${after}`);
  await turn(t, { say: "NO_REPLY" });
  assert.deepEqual(msgs("reflect: item").map((l) => (l.data as { k: number }).k), [1, 2]);
});

test("reflection: with a last page its next steps take the first turn, then item 1; the list that is there is never overwritten", async () => {
  const mine = LIST(["实现短期长期目标：离目标近了没有", "做视频好不好玩：今天做的片子自己爱不爱看"]);
  const { t, ws } = setup({ files: { "reflect/topics.md": mine, "reflect/2026-11-23.md": "- 下一步：早点睡\n", "reflect/2026-11-24.md": "- 下一步：先回人\n" } });
  await at(t, 45);
  const main = t.driver.latest("main");
  const text = main.sent.at(-1)!.text;
  assert.equal(readFileSync(join(ws, "reflect/topics.md"), "utf8"), mine, "untouched");
  assert.ok(text.includes(P.REFLECT.last("reflect/2026-11-24.md")), "the newest earlier page, by path only");
  assert.ok(text.includes(P.REFLECT.list("reflect/topics.md", 2)) && !text.includes("实现短期长期目标"), "no item yet: that turn is the last page's");
  await turn(t, { tool: { name: "Bash", args: { command: "cat reflect/2026-11-24.md" } }, say: "NO_REPLY" });
  assert.equal(main.sent.at(-1)!.text, P.REFLECT.next(1, 2, "实现短期长期目标：离目标近了没有", "02:55", PAGE));
  assert.equal(ensureTopics(join(ws, "reflect/topics.md")), false);
});

test("reflection: time up partway leaves the item it stopped at, and the next night starts there", async () => {
  const four = [...THREE, "人：谁在等回音"];
  const first = setup({ files: { "reflect/topics.md": LIST(four) } });
  await at(first.t, 45);
  await turn(first.t, { tool: { name: "jot_down", args: { text: "第一条" } }, say: "NO_REPLY" });   // item 2 named next
  await at(first.t, 56);
  assert.deepEqual(first.msgs("reflect: done").map((l) => l.data), [{ minutes: 10, nextSteps: 0, items: 1, of: 4, cited: 0, none: 0, day: DAY }]);
  // the next night, same role: item 2 of the list comes first, the ones before it after the rest
  const next = setup({ ws: first.ws, db: first.t.db, start: Date.UTC(2026, 10, 27, 2, 40) });
  await at(next.t, 45, 27);
  assert.ok(next.t.driver.latest("main").sent.at(-1)!.text.includes(P.REFLECT.item(1, 4, four[1]!)));
  // gone through, it leaves nothing: the night after starts at the top again
  for (let k = 0; k < 4; k++) await turn(next.t, { tool: { name: "jot_down", args: { text: `第 ${k + 1} 条` } }, say: "NO_REPLY" });
  assert.deepEqual(next.msgs("reflect: done").map((l) => (l.data as { items: number }).items), [4]);
  const third = setup({ ws: first.ws, db: first.t.db, start: Date.UTC(2026, 10, 28, 2, 40) });
  await at(third.t, 45, 28);
  assert.ok(third.t.driver.latest("main").sent.at(-1)!.text.includes(P.REFLECT.item(1, 4, four[0]!)));
});

test("reflection: while main is in a turn it waits, then starts late with what is left before the sleep", async () => {
  const { t, msgs } = setup();
  await at(t, 44);
  t.brain.inbound({ from: "ada", text: "在吗", human: true });
  await flush(); t.clock.advance(1_000); await flush();
  const main = t.driver.latest("main");
  assert.ok(main.sent.at(-1)!.text.includes("在吗"), "main has the person's message");
  main.busy = true;   // the fake kernel is busy only while a turn plays; a real one is from the send: she is answering
  await at(t, 45);
  await at(t, 50);
  assert.equal(msgs("reflect: started").length, 0, "she is answering a person: it waits");
  t.clock.advance(3 * MIN);   // 02:53
  await main.play({ say: "在的" });
  await flush();
  await t.brain.tick();
  await flush();
  assert.deepEqual(msgs("reflect: started").map((l) => l.data), [{ minutes: 7, day: DAY }], "7 minutes left before 03:00: shortened, not past the sleep");
  assert.ok(main.sent.at(-1)!.text.includes(P.REFLECT.head(7, "03:00")));
});

test("reflection: on a call it waits; with fewer than 3 minutes left it is skipped and says why", async () => {
  const { t, msgs } = setup();
  (t.brain as unknown as { speech: { inCall: boolean } }).speech = { inCall: true };
  await at(t, 45);
  await at(t, 55);
  assert.equal(msgs("reflect: started").length, 0);
  assert.equal(msgs("reflect: skipped").length, 0, "5 minutes left: still waiting");
  await at(t, 58);
  assert.deepEqual(msgs("reflect: skipped").map((l) => l.data), [{ why: "call", day: DAY }]);
  (t.brain as unknown as { speech: { inCall: boolean } }).speech = { inCall: false };
  await at(t, 59);
  assert.equal(msgs("reflect: started").length, 0, "skipped counts as the night's one");
});

test("reflection: first seen with under 3 minutes left it is skipped as late; off, the login lost or stuck on another error, it does not start", async () => {
  const late = setup({ start: Date.UTC(2026, 10, 26, 2, 58) });
  await late.t.brain.tick();
  assert.deepEqual(late.msgs("reflect: skipped").map((l) => l.data), [{ why: "late", day: DAY }]);

  for (const reflect of [null, { enabled: false }]) {
    const off = setup({ reflect });
    await at(off.t, 45);
    await at(off.t, 50);
    assert.equal(off.msgs("reflect: started").length + off.msgs("reflect: skipped").length, 0, `off: ${JSON.stringify(reflect)}`);
  }

  // she is stuck (the login lost, or main's turns failing on something else that does not mend): no reflection tonight
  for (const [kind, why] of [["login", "login"], ["error", "stuck"]] as const) {
    const lost = setup();
    (lost.t.brain as unknown as { stuck: object }).stuck = { kind, since: T0, turns: 3, code: kind === "login" ? "authentication_failed" : "invalid_request", told: true, held: 0, gone: 0 };
    await at(lost.t, 45);
    assert.equal(lost.msgs("reflect: started").length, 0, kind);
    assert.deepEqual(lost.msgs("reflect: skipped").map((l) => l.data), [{ why, day: DAY }]);
  }
});

// 11-26: stuck while it reflects (its turns failing on what does not mend): the reflection's next wake is a focus one, let go
// like focus's while she is stuck, not kept, so it neither piles up behind the stuck state nor starts a turn
test("reflection: stuck in the middle of it, its next wake is let go, not kept, and starts no turn", async () => {
  for (const stuck of [false, true]) {
    const { t, msgs } = setup();
    await at(t, 45);
    assert.equal(msgs("reflect: started").length, 1);
    const main = t.driver.latest("main");
    const b = t.brain as unknown as { stuck: object | null; stuckHeld: unknown[] };
    // she got stuck during this turn (its turn-end comes after); a turn that did something is followed 2 s later by the next
    if (stuck) b.stuck = { kind: "error", since: t.clock.now(), turns: 3, code: "invalid_request", told: true, held: 0, gone: 0 };
    await main.play({ tool: { name: "jot_down", args: { text: "过了第一条" } }, say: "NO_REPLY" });
    await flush();
    const sent = main.sent.length;
    t.clock.advance(2_000); await flush(); await flush();
    if (!stuck) { assert.ok(t.driver.latest("main").sent.length > sent, "not stuck: the reflection goes on to its next turn"); continue; }
    assert.equal(t.driver.latest("main").sent.length, sent, "stuck: no turn");
    assert.equal(b.stuckHeld.length, 0, "the reflection's wake is not kept for later");
  }
});

test("reflection: the text names only the places whose modules are on; their facts of the day head the ledger", async () => {
  const bare = setup({ modules: [] });
  await at(bare.t, 45);
  const a = bare.t.driver.latest("main").sent.at(-1)!.text;
  for (const s of [P.REFLECT.outputs.notebook, P.REFLECT.outputs.goals, P.REFLECT.outputs.bugs]) assert.ok(!a.includes(s), `a role without the module does not read: ${s}`);

  const some = setup({ modules: ["repair", "goals"], moduleLines: ["目标 ✓ 剪完第五集", "毛病本：截图权限又掉了｜11-25"] });
  await at(some.t, 45);
  const b = some.t.driver.latest("main").sent.at(-1)!.text;
  assert.ok(b.includes(P.REFLECT.outputs.goals) && b.includes(P.REFLECT.outputs.bugs));
  assert.ok(!b.includes(P.REFLECT.outputs.notebook), "no learning: no notebook");
  assert.ok(b.includes(ledgerText(["目标 ✓ 剪完第五集", "毛病本：截图权限又掉了｜11-25", P.REFLECT.lineFocus(0, 0)])), b);
});

test("reflection: the ledger has the day's tasks, scheduled focus, who she talked with and her own sentences of causes and things done — nobody else's words", async () => {
  const { t, msgs } = setup({ start: Date.UTC(2026, 10, 26, 2, 0), files: { "reflect/topics.md": LIST(THREE) } });
  const ada = "+6155500010", stranger = "+6155500099";
  const say = (text: string, to: string, min: number) => t.brain.central.append(1, "main", "note", text, { sent: true, to }, Date.UTC(2026, 10, 26, 2, min));
  const hear = (text: string, from: string, target: string, min: number) => t.brain.central.append(1, "外界", "input", text, { from, replyTo: { channel: "whatsapp", target } }, Date.UTC(2026, 10, 26, 2, min));
  hear("ada：剪片的事做完了吗？原因是什么", "ada", ada, 1);
  say("好了，改完了。明天见", ada, 2);
  hear("在吗", "陌生人", stranger, 3);
  say("原因是网络断了", stranger, 4);
  say("晚安", ada, 5);
  const cut = t.brain.tasks.start({ topic: "剪第五集", owner: "main", aboutMin: 30, pri: "T1", askedBy: null });
  t.brain.tasks.finish(cut.id, "done", 25);
  t.brain.tasks.start({ topic: "回编辑", owner: "main", aboutMin: null, pri: "T2", askedBy: null });
  t.brain.addWork("now", 10, "剪片");   // scheduled focus 02:00–02:10, over before the reflection
  await t.brain.tick(); await flush();
  await at(t, 45);
  const L = P.REFLECT;
  const text = t.driver.latest("main").sent.at(-1)!.text;
  assert.ok(text.includes(ledgerText([
    L.lineTask("done", "剪第五集"), L.lineTask("doing", "回编辑"), L.lineFocus(0, 1), L.lineTalked("ada", 1, 2), L.lineTalkedOthers(1),
    L.lineSaid("好了，改完了", "ada", "02:02"), L.lineSaid("原因是网络断了", L.someone, "02:04"),
  ])), text);
  assert.ok(!text.includes("剪片的事做完了吗") && !text.includes("在吗"), "what others said is not in it");
  assert.equal(msgs("reflect: started").length, 1);
});

test("reflect.ts: window, defaults, next steps, cites, rotation, reads and the numbered ledger", () => {
  assert.equal(reflectOf({}), null);
  assert.equal(reflectOf({ reflect: { enabled: false } }), null);
  assert.deepEqual(reflectOf({ reflect: { enabled: true, minutes: 8 } }), { enabled: true, leadMinutes: 15, minutes: 8, minMinutes: 3, file: "reflect/topics.md" });
  const w = reflectWindow(Date.UTC(2026, 10, 25, 20, 0), "UTC", "03:00", 15);
  assert.deepEqual(w, { night: "2026-11-25", start: Date.UTC(2026, 10, 26, 2, 45), sleep: Date.UTC(2026, 10, 26, 3, 0) });
  assert.equal(countNextSteps("- 下一步：a\n下一步: b\n- Next step: c\n- 下一步不算\n"), 3);
  assert.deepEqual(countCites("## 目标\n对应：第 3、5 行\n- 对应: 1\n对应：今天没有\nLedger: line 2\nLedger: nothing today\n对应的不算\n"), { cited: 3, none: 2 });
  assert.deepEqual(rotateTopics(["a", "b", "c"], "b"), ["b", "c", "a"]);
  assert.deepEqual(rotateTopics(["a", "b", "c"], "gone"), ["a", "b", "c"], "an item no longer on the list: from the top");
  assert.deepEqual(rotateTopics(["a", "b"], ""), ["a", "b"]);
  const reads = [["Read", { file_path: "x" }], ["recall_period", {}], ["goals", { args: ["ls"] }], ["Bash", { command: "cat memory/bugs.md" }],
    ["Bash", { command: "grep -n x notes/a.md 2>/dev/null" }], ["Bash", { command: "cd /ws && grep -n 'a|b' memory/毛病本.md | tail -5" }],
    ["Bash", { command: "cd /ws && ls reflect/ && tail -40 reflect/2026-11-24.md 2>&1" }], ["Bash", { command: "cd /ws\ngit log --oneline -5" }]] as const;
  for (const [tool, input] of reads) assert.ok(readTool(tool, input), `${tool} ${JSON.stringify(input)} looks something up`);
  const not = [["Bash", { command: "cat > reflect/x.md <<EOF\ngrep this is the body\nEOF" }], ["Bash", { command: "cd /ws && cat >> reflect/x.md <<'EOF'\n- 对应：第 1 行\nEOF" }],
    ["Bash", { command: "grep -n x notes/a.md && cat >> reflect/x.md <<EOF\nbody\nEOF" }], ["Bash", { command: "grep x a.md > out.txt" }], ["Bash", { command: "ls | tee list.txt" }],
    ["Bash", { command: "echo hi > x" }], ["Bash", { command: "cd /ws" }], ["jot_down", {}], ["goals", { args: ["set", "x"] }]] as const;
  for (const [tool, input] of not) assert.ok(!readTool(tool, input), `${tool} ${JSON.stringify(input)} is not a read`);
  assert.ok(readTool("Bash", { command: "grep -n \"a > b\" x.md" }), "a > inside quotes is not a redirect");
  const ws = mkdtempSync(join(tmpdir(), "hh-reflect-"));
  assert.equal(lastPage(ws, "reflect/topics.md", DAY), null);
  assert.equal(ledgerText(["甲", "乙"]), `${P.REFLECT.ledgerHead}\n1. 甲\n2. 乙`);
  assert.equal(ledgerText([]), P.REFLECT.ledgerNone);
  const text = reflectText({ minutes: 10, end: "02:55", file: "reflect/topics.md", page: PAGE, last: "reflect/2026-11-24.md", topics: ["目标：近了没有"], ledger: ["甲"], has: { notebook: true, goals: false, bugs: true } });
  assert.equal(text, [P.REFLECT.head(10, "02:55"), P.REFLECT.list("reflect/topics.md", 1), "", ledgerText(["甲"]), "", P.REFLECT.last("reflect/2026-11-24.md"), P.REFLECT.how(PAGE),
    P.REFLECT.land([P.REFLECT.outputs.notebook, P.REFLECT.outputs.bugs])].join("\n"));
});

test("numbers: the reflection column has its minutes, next steps, how many times it looked up and how many items named their ledger lines, or why it was skipped, by the day it names", () => {
  const line = (t: string, msg: string, data: object) => JSON.stringify({ t, level: "info", msg, ...data });
  const rows = numbers({
    days: 2, now: Date.UTC(2026, 10, 26, 12, 0), tz: "UTC", db: null, transcripts: [], dirs: { workspace: "/ws", replay: [] },
    logLines: [
      line("2026-11-25T02:58:00.000Z", "reflect: skipped", { why: "call", day: "2026-11-24" }),
      line("2026-11-26T02:46:00.000Z", "reflect: item", { k: 1, tools: 3, reads: 2, day: "2026-11-25" }),
      line("2026-11-26T02:48:00.000Z", "reflect: item", { k: 2, tools: 4, reads: 3, day: "2026-11-25" }),
      line("2026-11-26T02:55:00.000Z", "reflect: done", { minutes: 10, nextSteps: 3, items: 8, of: 8, cited: 6, none: 2, day: "2026-11-25" }),
    ],
  } as never);
  assert.deepEqual(rows.map((r) => [r.day, r.reflect]), [["2026-11-25", { minutes: 10, nextSteps: 3, reads: 5, cited: 6, items: 8 }], ["2026-11-26", null]]);
  const table = renderNumbers(rows, { tz: "UTC" });
  assert.match(table, /\| 10 分 \/ 3 \/ 翻 5 \/ 有据 6\/8 \|/);
  assert.match(table, /\| 1 晚 \/ 3 \/ 翻 5 \/ 有据 6\/8 \|/);
  const three = numbers({ days: 3, now: Date.UTC(2026, 10, 26, 12, 0), tz: "UTC", db: null, transcripts: [], dirs: { workspace: "/ws", replay: [] },
    logLines: [line("2026-11-25T02:58:00.000Z", "reflect: skipped", { why: "call", day: "2026-11-24" })] } as never);
  assert.deepEqual(three.map((r) => r.reflect), [{ skipped: "call" }, null, null]);
  assert.match(renderNumbers(three, { tz: "UTC" }), /\| 跳过（在通话） \|/);
});
