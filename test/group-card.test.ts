// 群里有人 @ 她：叫醒她的话里带上发言人的卡（公开那一面）。感官只给显示名，名字在事件库里认得出的才给，不要求登记在名单上（#0023 第 6 条）
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeBrain, flush, TEST_ROLE } from "./helpers.ts";
import { EventMemory } from "../src/memory/events/memory.ts";
import { parseTemplate } from "../src/memory/events/people.ts";
import { openDb } from "../src/store/db.ts";
import { Situation } from "../src/memory/situation.ts";
import { Logger } from "../src/log.ts";
import { tmpDir } from "./tmp.ts";

const NOW = Date.UTC(2026, 9, 29, 3, 0);

function setup() {
  const tpl = parseTemplate(TEST_ROLE.memory.people.template);
  const db = openDb(":memory:");
  const mem = new EventMemory({ db, embedder: null, now: () => NOW, tz: "UTC", peopleTemplate: tpl });
  const ws = tmpDir("hh-gcard-");
  const situation = new Situation({
    workspace: ws, loadStatusFile: `${ws}/load/status.json`, timezone: "UTC", log: new Logger("t", () => {}), now: () => NOW, events: { mem, inject: true },
  });
  const t = makeBrain({}, NOW, { db, mem, situation });
  const e = mem.store.createEvent({ title: "依据", summary: "依据", gist: "依据", importance: 1 }, "b0");
  const card = (who: string, text: string, secret?: string) => {
    if (!mem.store.entity(who)) mem.store.upsertEntity({ name: who, kind: "person", importance: 2 }, "b0");
    mem.store.setSection({ who, section: "是谁", text, sources: [e.id], why: "测试" }, "b1");
    if (secret) mem.store.setSection({ who, section: "她私下说的", text: secret, sources: [e.id], why: "测试" }, "b1");
  };
  let n = 0;
  const at = (sender: string, o: { mentionsMe?: boolean } = {}) => ({
    src: "wx", id: `g${++n}`, text: `枫湾之家：${sender}: @米拉 在吗`, conv: "枫湾之家", sender, isGroup: true, mentionsMe: o.mentionsMe ?? true, unread: 1,
  });
  return { t, mem, db, card, at, e };
}
const lastText = (t: ReturnType<typeof makeBrain>): string => t.driver.latest("main").sent.at(-1)!.text;
const cardsIn = (s: string, name: string): number => s.split(`关于${name}（`).length - 1;

test("群里 @ 她：叫醒的话里带发言人的卡，只有公开的那一面，说明显示名未必是同一个人；他不在名单上也行", async () => {
  const { t, card, at } = setup();
  card("Maxx", "ada 的朋友，爱半夜查岗");
  card("小贝", "名单上的朋友", "- 她说考试很紧张");
  t.brain.wakeRegion("main", "开始");
  await flush();
  await t.driver.latest("main").play({});
  const n = t.driver.latest("main").sent.length;
  t.brain.fromSenses("x", [at("Maxx")]);
  await t.brain.gate!.idle(); await flush(); await flush();
  assert.equal(t.driver.latest("main").sent.length, n + 1, "叫醒一次");
  const s = lastText(t);
  assert.match(s, /关于Maxx（你记得的，只有公开的部分；全文 ledger\/people\/t\d+\.md）：\n## 是谁\nada 的朋友，爱半夜查岗/);
  assert.match(s, /显示名叫「Maxx」.*未必/);
  t.brain.fromSenses("x", [at("小贝")]);
  await t.brain.gate!.idle(); await flush(); await flush();
  const b = lastText(t);
  assert.match(b, /关于小贝（你记得的，只有公开的部分/);
  assert.doesNotMatch(b, /考试很紧张|她私下说的/, "群里不带私密字段");
});

test("没 @ 她的群消息、库里认不出的人 @ 她：不带卡", async () => {
  const { t, card, at } = setup();
  card("Maxx", "ada 的朋友");
  t.brain.wakeRegion("main", "开始");
  await flush();
  await t.driver.latest("main").play({});
  t.brain.fromSenses("x", [at("路人甲")]);
  await t.brain.gate!.idle(); await flush(); await flush();
  assert.doesNotMatch(lastText(t), /关于路人甲|关于Maxx/);
});

test("压着的叫醒重跑后卡不丢：主线在忙、@ 压着，她这一轮完了才叫醒，那一次带卡且只一次", async () => {
  const { t, card, at } = setup();
  card("Maxx", "ada 的朋友");
  t.brain.wakeRegion("main", "开始");
  await flush();
  const main = t.driver.latest("main");
  await main.play({});
  main.busy = true;                                   // 她在忙自己的一轮
  const n = main.sent.length;
  t.brain.fromSenses("x", [at("Maxx")]);
  await t.brain.gate!.idle(); await flush();
  assert.equal(main.sent.length, n, "压着，没插进这一轮");
  main.busy = false;
  await main.play({});                                // 这一轮完了：压着的重跑
  await flush(); await flush();
  const woke = main.sent.slice(n).map((m) => m.text).filter((x) => /感官|看到/.test(x) || /关于Maxx/.test(x));
  assert.equal(woke.filter((x) => /关于Maxx（/.test(x)).length, 1, `重跑的那次叫醒带卡：${JSON.stringify(woke)}`);
});

test("叫醒抛错：卡放回去，下一次叫醒还带", async () => {
  const { t, card, at } = setup();
  card("Maxx", "ada 的朋友");
  t.brain.wakeRegion("main", "开始");
  await flush();
  const main = t.driver.latest("main");
  await main.play({});
  const r = (t.brain as unknown as { region(id: string): { wake: (...a: unknown[]) => string } }).region("main");
  const orig = r.wake.bind(r);
  let fail = true;
  r.wake = (...a: unknown[]) => { if (fail) { fail = false; throw new Error("boom"); } return orig(...a); };
  t.brain.fromSenses("x", [at("Maxx")]);
  await t.brain.gate!.idle(); await flush(); await flush();
  assert.equal(fail, false, "第一次叫醒抛了错");
  t.brain.fromSenses("x", [at("Maxx")]);               // 又来一条：重送
  await t.brain.gate!.idle(); await flush(); await flush();
  assert.match(lastText(t), /关于Maxx（/);
});

test("同批好几个人 @：没卡的不占名额，有卡的第 4 个照样带；同一会话里同一个人只附一次，换了新会话再附", async () => {
  const { t, card, at } = setup();
  card("阿四", "第四个人");
  t.brain.wakeRegion("main", "开始");
  await flush();
  const main = t.driver.latest("main");
  await main.play({});
  t.brain.fromSenses("x", [at("甲"), at("乙"), at("丙"), at("阿四")]);
  await t.brain.gate!.idle(); await flush(); await flush();
  assert.equal(cardsIn(lastText(t), "阿四"), 1, "有卡的第 4 个带上了");
  t.brain.fromSenses("x", [at("阿四")]);
  await t.brain.gate!.idle(); await flush(); await flush();
  assert.equal(cardsIn(lastText(t), "阿四"), 0, "同一会话里不重复附");
  await (t.brain as unknown as { region(id: string): { rotate(): Promise<void> } }).region("main").rotate();
  t.brain.fromSenses("x", [at("阿四")]);
  await t.brain.gate!.idle(); await flush(); await flush();
  assert.equal(cardsIn(lastText(t), "阿四"), 1, "新会话从头再给");
});

test("主人 @ 她、昵称写成别人的编号或名单 key、库里同名两个人：都不附卡", async () => {
  const { t, mem, db, card, at } = setup();
  card("ada", "主人的卡");
  card("小贝", "名单上的人（昵称写成他的 person_key 也不行）");
  card("Maxx", "朋友");
  card("Dup", "甲");
  const maxx = mem.store.entity("Maxx")!;
  db.prepare("INSERT INTO mem_entity (id, kind, name, aliases, person_key, note, importance, why) VALUES ('t9999', 'person', 'dup', '[]', NULL, '', 2, NULL)").run();   // 老数据里大小写不同的两个同名
  mem.store.setSection({ who: "t9999", section: "是谁", text: "乙", sources: [mem.store.createEvent({ title: "依", summary: "依", gist: "依", importance: 1 }, "b2").id], why: "测试" }, "b3");
  t.brain.wakeRegion("main", "开始");
  await flush();
  await t.driver.latest("main").play({});
  for (const sender of ["ada", maxx.id, "xiaobei", "DUP"]) {
    t.brain.fromSenses("x", [at(sender)]);
    await t.brain.gate!.idle(); await flush(); await flush();
    assert.doesNotMatch(lastText(t), /关于.{1,8}（你记得的/, `${sender}：不附卡`);
  }
});
