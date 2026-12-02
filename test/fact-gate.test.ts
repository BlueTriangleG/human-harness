// #0125：发出去的话里顺口说出的事实（价钱、年份、奖项、「修好了」）这一轮、最近 6 小时查过的东西里找不到出处，也要先拦一次。
// #0117 只看词和有没有调过工具；这里看数和奖项词在不在工具结果、对方的话里。主人（owner）：数、奖项、修好了都拦；
// 微信里别的人：奖项拦、数只在事后提示；其他人不管。微信是 Bash phone wx_send 发的，在 Bash 执行前的 guard 里看。
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeBrain, flush } from "./helpers.ts";
import * as P from "../src/lang/zh/prompts.ts";

const lastResult = (t: ReturnType<typeof makeBrain>) => t.brain.central.since(0).filter((e) => e.kind === "result").at(-1)!.text;
const sent = (t: ReturnType<typeof makeBrain>) => t.brain.central.since(0).filter((e) => e.kind === "note" && e.meta?.sent === true).map((e) => e.text);
const held = (t: ReturnType<typeof makeBrain>) => t.brain.central.since(0).filter((e) => e.kind === "note" && e.meta?.finalHeld === true);

async function fromAda(t: ReturnType<typeof makeBrain>, text: string): Promise<ReturnType<ReturnType<typeof makeBrain>["driver"]["latest"]>> {
  t.brain.fromChannel({ channel: "whatsapp", senderId: "+6155500010", text });
  await flush(); await flush();
  return t.driver.latest("main");
}
type Main = Awaited<ReturnType<typeof fromAda>>;
const send = (main: Main, message: string, target = "ada") => main.play({ tool: { name: "message", args: { channel: "whatsapp", target, message } } });
const bash = (main: Main, command: string) => main.play({ tool: { name: "Bash", args: { command } } });
const wx = (main: Main, to: string, text: string) => bash(main, `cd ~/w && phone wx_send ${to} "${text}" 2>&1 | tail -3`);
let n = 0;
/** 一次查证调用和它回来的内容（假内核里没有 WebSearch 这类工具，直接灌一对 act/result 进记忆） */
const found = (main: Main, text: string, tool = "WebSearch", input: Record<string, unknown> = { query: "q" }, err = false) => {
  const id = `toolu_${++n}`;
  main.emitRaw({ type: "act", tool, input, id });
  main.emitRaw({ type: "result", tool: id, text, isError: err });
};
const say = async (main: Main, text: string) => { await main.play({ say: text }); await flush(); await flush(); await flush(); };

test("#0125 1 微信群里讲诺贝尔奖、这几小时没查过：Bash 执行前被拒，理由里有「诺贝尔」；原样再发放行", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "群里有人问某种材料");
  const text = "最早是两个科学家做出来的，后来还拿了诺贝尔奖";
  await wx(main, "读书群", text);
  assert.equal(main.denied.length, 1);
  assert.match(main.denied[0]!, /诺贝尔/);
  await wx(main, "读书群", text);
  assert.equal(main.denied.length, 1, "原样再发：放行");
});

test("#0125 2 查过、结果里有「诺贝尔」：放行；只有英文的 Nobel：中文草稿还是拦（中英互认留到第二版）", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "群里有人问某种材料");
  await wx(main, "读书群", "后来还拿了诺贝尔奖");
  assert.equal(main.denied.length, 1, "没出处：拦");
  found(main, "2010 年诺贝尔物理学奖授予 Geim 和 Novoselov，表彰这项研究");
  await wx(main, "读书群", "这种材料的发现者拿了诺贝尔奖，不是传说");
  assert.equal(main.denied.length, 1, "有出处：放行");
  const t2 = makeBrain();
  const m2 = await fromAda(t2, "群里有人问");
  found(m2, "Geim and Novoselov received the Nobel Prize in Physics");
  await wx(m2, "读书群", "他们拿了诺贝尔奖");
  assert.equal(m2.denied.length, 1, "英文出处对不上中文词：拦");
});

test("#0125 3 微信群里的数只提示：照发，同一次工具调用之后带一句提示", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "群里在聊古人");
  await wx(main, "读书群", "他都走了两千年了");
  assert.equal(main.denied.length, 0, "数：不拦");
  assert.ok(main.injected.some((x) => x.includes("两千年") && x.includes("读书群")), main.injected.join("|"));
});

test("#0125 4 发给主人的最终回复里有没出处的价钱：整段先不发，叫醒她，理由里有「110」", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "那家钓鱼的多少钱");
  const k = main.sent.length;
  await say(main, "那家店一人 110，五个钟头");
  assert.equal(sent(t).length, 0);
  assert.equal(held(t).length, 1);
  assert.equal(main.sent.length, k + 1);
  assert.match(main.sent.at(-1)!.text, /「110」/);
});

test("#0125 5 出处里是 180、她说 110：拦；她说 180：放行", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "多少钱");
  found(main, "Harbour Fishing Charters 5 hours $180 per person");
  await send(main, "一人 110 刀，五个钟头");
  assert.equal(sent(t).length, 0);
  assert.match(lastResult(t), /「110」/);
  await send(main, "一人 180 刀，五个钟头");
  assert.equal(sent(t).length, 1);
});

test("#0125 6 规范化：$1,100 对 1100 放行、对 110 拦；85°C 对「八十五度」放行；2538 对「两千五块出头」放行（±15%）", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "多少");
  found(main, "price $1,100 total; core temp 85°C; 2538 yuan");
  await send(main, "一共 1100 刀");
  await send(main, "烤到八十五度就行");
  await send(main, "机票两千五块出头");
  assert.equal(sent(t).length, 3, lastResult(t));
  await send(main, "一共 110 刀");
  assert.equal(sent(t).length, 3, "110 对不上 1,100：拦");
});

test("#0125 7 认知限定词：「我记得是 110 左右」放行", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "多少");
  await send(main, "我记得是 110 左右，没核");
  assert.equal(sent(t).length, 1);
});

test("#0125 8 不算事实记号：钟点、编号、BV 号、电话号码、两位数小数目：放行", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "号码");
  for (const m of ["12:30 到", "#0125 在排队", "投了 BV1xx411c7mD", "你直接拨 03 5550 1234", "拿 2 张", "21号晚上9点"]) await send(main, m);
  assert.equal(sent(t).length, 6, lastResult(t));
});

test("#0125 9 主人 自己说的数算出处：他问「不是 180 吗」，她答「对，180 刀」放行", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "那家店不是 180 吗");
  await say(main, "对，180 刀");
  assert.equal(sent(t).length, 1);
});

test("#0125 10 超过 6 小时的结果不算出处", async () => {
  const t = makeBrain();
  const m0 = await fromAda(t, "多少");
  found(m0, "$180 per person");
  t.clock.advance(7 * 3600_000);
  const main = await fromAda(t, "那家多少");
  await send(main, "一人 180 刀");
  assert.equal(sent(t).length, 0, "7 小时前的不算：拦");
});

test("#0125 11 30 分钟内看过图：主人的数只提示不拦", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "看下截图");
  found(main, "(image)", "Read", { file_path: "/tmp/shot.png" });
  await send(main, "价签上写的一人 275 刀");
  assert.equal(sent(t).length, 1, "不拦");
  assert.ok(main.injected.some((x) => x.includes("275")), main.injected.join("|"));
});

test("#0125 12 「修好了」跟主人 说：这一轮查过也拦，提示改成「合进去了，等你试」", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "电话怎么样了");
  await bash(main, "hh fix check fix/0134");
  await send(main, "#0134 电话修好了，测试全过");
  assert.equal(sent(t).length, 0);
  assert.match(lastResult(t), /合进去了，等你试/);
});

test("#0125 13 「修好了」主人 确认过放行；他发的是问句、或是别的事的确认就照样拦", async () => {
  const t = makeBrain();
  const m1 = await fromAda(t, "刚打了一通，通了，可以用了");
  await bash(m1, "ls");
  await send(m1, "那就是修好了，我记进毛病本");
  assert.equal(sent(t).length, 1);
  const t2 = makeBrain();
  const m2 = await fromAda(t2, "通了吗？");
  await bash(m2, "ls");
  await send(m2, "修好了，你再试");
  assert.equal(sent(t2).length, 0, "问句不算确认");
  const t3 = makeBrain();
  const m3 = await fromAda(t3, "#0150 通了");
  await bash(m3, "ls");
  await send(m3, "#0134 修好了");
  assert.equal(sent(t3).length, 0, "草稿带编号：他确认的不是这一件");
});

test("#0125 14 「修好了」的将来时不拦", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "今天做什么");
  await bash(main, "ls");
  await send(main, "修好了先自己测，再找你试");
  assert.equal(sent(t).length, 1);
});

test("#0125 15 发给别的人（小贝）：没出处的价钱不管、不提示", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "问下小贝");
  await send(main, "一人 180 刀，拿过诺贝尔奖那家", "小贝");
  assert.equal(sent(t).length, 1);
  assert.equal(main.injected.length, 0);
});

test("#0125 16 找出处出错：话照发，日志里记一条", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "多少");
  (t.brain.central as unknown as { sourcesSince: () => never }).sourcesSince = () => { throw new Error("boom"); };
  await send(main, "一人 180 刀");
  assert.equal(sent(t).length, 1);
  assert.ok(t.logs.some((l) => /claim check failed/.test(l.msg)));
});

test("#0125 17 微信命令：变量认不出放行；python3 scripts/phone.py 的写法照样拦", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "群里问");
  await bash(main, 'MSG="拿了诺贝尔奖"; phone wx_send 读书群 "$MSG"');
  assert.equal(main.denied.length, 0);
  await bash(main, 'cd ~/w && python3 scripts/phone.py wx_send 读书群 "他拿了诺贝尔奖"');
  assert.equal(main.denied.length, 1);
});

test("#0125 18 #0117 的词和提示照旧：只有词、没有事实记号时，输出跟以前一个字不差", () => {
  assert.equal(P.claimNote({ words: ["多半是"], who: "ada", checks: [] }, ""), "你说了「多半是」，这一轮（从 ada 那条起）没查过。查一下，或写拿不准。");
});

test("#0125 19 拦截提示、wx_send 回显的原话不替下一稿作证", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "群里问");
  await wx(main, "读书群", "他拿了诺贝尔奖");
  assert.equal(main.denied.length, 1);
  await wx(main, "读书群", "他还拿了诺贝尔奖呢");
  assert.equal(main.denied.length, 2, "拒绝理由里引过「诺贝尔」，不算出处");
  const m2 = await fromAda(t, "多少钱");
  found(m2, "输入了：一人 110 刀（没核对，look 确认一下） 点了 (493,722) 发了 done", "Bash", { command: 'phone wx_send 读书群 "一人 110 刀"' });
  await send(m2, "一人 110 刀");
  assert.equal(sent(t).length, 0, "回显自己发的话不算出处");
});

test("#0125 20 提示不占放行名额：群里的数提示过以后，另一条带奖项的照样拦", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "群里在聊");
  await wx(main, "读书群", "他走了两千年了");
  assert.equal(main.denied.length, 0);
  await wx(main, "读书群", "他拿了诺贝尔奖");
  assert.equal(main.denied.length, 1);
});

test("#0125 21 最终回复被扣着、她用 message 发改过的：事实检查不再拦第二次", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "多少钱");
  await say(main, "一人 110 刀");
  assert.equal(held(t).length, 1);
  await send(main, "改成一人 110 刀");
  assert.equal(sent(t).length, 1);
});

test("#0125 22 两位数光秃秃的不算（等了 40 分钟）；带钱的单位算（花了 40 块）", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "多久");
  await send(main, "等了 40 分钟");
  assert.equal(sent(t).length, 1);
  await send(main, "花了 40 块");
  assert.equal(sent(t).length, 1, "40 块没出处：拦");
});

test("#0125 23 她自己发的话的结果（message 的拦截提示）不算出处：同一个数换个说法再发，照样拦", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "多少钱");
  await send(main, "一人 110 刀");
  assert.match(lastResult(t), /「110」/);
  await send(main, "我看是一人 110 刀吧");
  assert.equal(sent(t).length, 0);
  assert.match(lastResult(t), /「110」/);
});

test("#0125 24 工具结果里原样有这句草稿（读到自己写的稿）不算出处", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "多少钱");
  found(main, "草稿.txt：一人 110 刀五个钟头，写好了", "Bash", { command: "cat 草稿.txt" });
  await send(main, "一人 110 刀五个钟头");
  assert.equal(sent(t).length, 0);
});

test("#0125 25 看过图、最终回复里的数：不扣（不叫醒她），照发，下一次工具调用之后带一句提示", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "看下截图");
  found(main, "(image)", "Read", { file_path: "/tmp/shot.png" });
  await say(main, "价签上写的是一人 275 刀");
  assert.equal(sent(t).length, 1);
  assert.equal(held(t).length, 0);
  await bash(main, "ls");
  assert.ok(main.injected.some((x) => x.includes("275")), main.injected.join("|"));
});

test("#0125 26 她口头取整的数对得上出处：「101 秒」对 101.4、「0.29 刀」对 0.2893、「129万」对 1290000、「1.8万字」对 18342", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "结果呢");
  found(main, "duration 101.4 s; cost 0.2893 USD; price 1290000; chars 18342");
  for (const m of ["整条缩到 101 秒", "一共 0.29 刀", "129万的药", "说明有 1.8万字"]) await send(main, m);
  assert.equal(sent(t).length, 4, lastResult(t));
  await send(main, "整条缩到 109 秒");
  assert.equal(sent(t).length, 4, "差一秒以上：拦");
});

test("#0125 27 四位年份不核：「2026年」「1998年」放行；两位数加年（三十年）不属于这条", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "哪年的事");
  await send(main, "是 2026年 的事");
  await send(main, "1998年 就有了");
  assert.equal(sent(t).length, 2, lastResult(t));
});

test("#0125 28 版本号不核：Opus 5.5、Sonnet 4.1、gpt4.1、v2、v2.3 放行", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "用哪个模型");
  for (const m of ["用 Opus 5.5 跑的", "换成 Sonnet 4.1", "是 gpt4.1 那版", "接口是 v2", "升到 v2.3 了"]) await send(main, m);
  assert.equal(sent(t).length, 5, lastResult(t));
});

test("#0125 29 行号不核：brain.ts:1702、第 120 行、120 行代码、see lines 120 放行", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "在哪");
  for (const m of ["在 brain.ts:1702 那里", "看第 120 行", "大概 120 行代码", "see lines 120"]) await send(main, m);
  assert.equal(sent(t).length, 4, lastResult(t));
});

test("#0125 30 端口不核：8080 端口、localhost:8080 放行", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "连哪个口");
  await send(main, "连 8080 端口");
  await send(main, "地址是 localhost:8080");
  assert.equal(sent(t).length, 2, lastResult(t));
});

test("#0125 31 带 %、元块刀、普通小数的数照旧要核：0.5、50%、30块 没出处都拦", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "概率多少");
  await send(main, "概率大概是 0.5");
  await send(main, "涨了 50%");
  await send(main, "一人 30块");
  assert.equal(sent(t).length, 0, lastResult(t));
});

test("#0125 32 一条 Bash 里串多条 wx_send：每条都查，后面那条带奖项的也被拦", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "群里在聊");
  await bash(main, 'phone wx_send 读书群 "早上好"; phone wx_send 读书群 "他拿了诺贝尔奖"');
  assert.equal(main.denied.length, 1);
  assert.match(main.denied[0]!, /诺贝尔/);
});

test("#0125 33 出处是中文数字也算：结果里写「八十五度」，她说「85 度」放行", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "烤多少度");
  found(main, "核心温度要到八十五度才算熟");
  await send(main, "烤到 85 度");
  assert.equal(sent(t).length, 1, lastResult(t));
  await send(main, "烤到 75 度");
  assert.equal(sent(t).length, 1, "75 不在出处里：拦");
});

test("#0125 34 冒号后面的数不一概放过：price:110 刀、total:1500 没出处照拦；文件名:行号、example.com:8080 放行", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "多少");
  await send(main, "price:110 刀");
  await send(main, "total:1500");
  assert.equal(sent(t).length, 0, lastResult(t));
  await send(main, "在 claim.ts:192 和 example.com:8080");
  assert.equal(sent(t).length, 1, lastResult(t));
});

test("#0125 35 微信一条命令串了「只提示」和「要拦」：被拒时提示不入队，原样重发放行后才提示一次", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "群里在聊");
  const cmd = 'phone wx_send 读书群 "他走了两千年了"; phone wx_send 读书群 "他拿了诺贝尔奖"';
  await bash(main, cmd);
  assert.equal(main.denied.length, 1);
  assert.equal(main.injected.filter((x) => x.includes("两千年")).length, 0, "被拒：不提示");
  await bash(main, cmd);
  assert.equal(main.denied.length, 1, "原样重发：放行");
  assert.equal(main.injected.filter((x) => x.includes("两千年")).length, 1, "放行后提示一次");
});
