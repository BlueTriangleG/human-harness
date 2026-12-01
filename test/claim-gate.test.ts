// #0117：发出去的话里下了原因、完成类断言，这一轮却没查过（11-25 21:19 主人说电话打不通，她只查了隧道就回「链接是通的…多半是隧道刚开那几秒」，
// 其实是 hhd.voice 嫌机器挤拒接了）。原因类：不管查没查过都先拦一次，列出这一轮查过的，让她自己判断够不够；
// 完成类：这一轮（从对方最近一条起）没有查证类的调用才拦。十分钟内原样再发照发；发给主人的最终回复也拦（走 holdFinal）
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeBrain, flush } from "./helpers.ts";
import * as P from "../src/lang/zh/prompts.ts";

const lastResult = (t: ReturnType<typeof makeBrain>) => t.brain.central.since(0).filter((e) => e.kind === "result").at(-1)!.text;
const sent = (t: ReturnType<typeof makeBrain>) => t.brain.central.since(0).filter((e) => e.kind === "note" && e.meta?.sent === true).map((e) => e.text);

/** ada 发来一句，main 被叫醒 */
async function fromAda(t: ReturnType<typeof makeBrain>, text: string): Promise<ReturnType<ReturnType<typeof makeBrain>["driver"]["latest"]>> {
  t.brain.fromChannel({ channel: "whatsapp", senderId: "+6155500010", text });
  await flush(); await flush();
  return t.driver.latest("main");
}

type Main = Awaited<ReturnType<typeof fromAda>>;
const send = (main: Main, message: string, target = "ada") => main.play({ tool: { name: "message", args: { channel: "whatsapp", target, message } } });
const bash = (main: Main, command: string) => main.play({ tool: { name: "Bash", args: { command } } });

test("#0117 这一轮没查过、话里有「多半是」：先不发，告诉她说了什么、这一轮没查过", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "电话打不通");
  await send(main, "多半是隧道刚开那几秒还没连上");
  assert.equal(sent(t).length, 0, "先不发");
  assert.equal(lastResult(t), P.claimHeld({ words: ["多半是"], who: "ada", checks: [] }, ""));
  assert.match(lastResult(t), /「多半是」[\s\S]*没查过[\s\S]*拿不准[\s\S]*十分钟内原样再发一次就会发出去/);
});

test("#0117 完成类：这一轮跑过 Bash 就不拦", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "稿子呢");
  await bash(main, "wc -l ~/w/script-v2.md");
  await send(main, "稿子改完了，在 script-v2.md");
  assert.deepEqual(sent(t), ["（发给 ada）稿子改完了，在 script-v2.md"]);
});

test("#0117 拦下以后十分钟内原样再发：照发", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "电话打不通");
  await send(main, "多半是隧道刚开那几秒还没连上");
  assert.equal(sent(t).length, 0);
  t.clock.advance(3 * 60_000);
  await send(main, "多半是隧道刚开那几秒还没连上");
  assert.deepEqual(sent(t), ["（发给 ada）多半是隧道刚开那几秒还没连上"], "原样再发：发出去");
});

test("#0117 闲聊没有断言：不拦", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "在干嘛");
  await send(main, "在看番，你吃饭了没");
  await send(main, "这集打得挺好看的", "小贝");
  assert.equal(sent(t).length, 2);
});

test("#0117 「这一轮」从对方最近一条起：whatsapp 号发来的认成 ada，之前那轮跑的 Bash 不算", async () => {
  const t = makeBrain();
  t.brain.wakeRegion("main", "开始");
  await bash(t.driver.latest("main"), "ls ~/w");             // 她那条来之前跑的
  const main = await fromAda(t, "那个弄好了吗");
  await send(main, "弄完了，你看看");
  assert.equal(sent(t).length, 0, "这一轮没查过：拦");
  assert.equal(lastResult(t), P.claimHeld({ words: ["弄完了"], who: "ada", checks: [] }, ""));
});

test("#0117 原因类：这一轮跑过 Bash 也拦一次，提示里列出查过的那条命令", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "怎么又没发出去");
  await bash(main, "tail -3 ~/.hh/gateway.log");
  await send(main, "是因为网关刚重启了");
  assert.equal(sent(t).length, 0);
  assert.match(lastResult(t), /「是因为」/);
  assert.match(lastResult(t), /Bash tail -3 ~\/\.hh\/gateway\.log/, "列出查过的");
  assert.match(lastResult(t), /够撑住吗/);
});

test("#0117 照 11-25 21:18–21:19 复现：「打不通啊」→ 只查了隧道的 Bash → 「链接是通的…多半是隧道刚开那几秒」要拦，列出那条 Bash", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "打不通啊");
  const cmd = "tail -5 /tmp/cf-call.log | cut -c1-200; lsof -iTCP:8765 -sTCP:LISTEN | head -2; curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8765/call";
  await bash(main, cmd);
  await send(main, "查过了，链接是通的，隧道和电话这头都在，你现在不就打进来了嘛。刚才没接通，多半是隧道刚开那几秒还没连上。");
  assert.equal(sent(t).length, 0, "要拦");
  assert.match(lastResult(t), /「多半是」/);
  assert.ok(lastResult(t).includes("Bash tail -5 /tmp/cf-call.log"), "列出那条 Bash");
  assert.doesNotMatch(lastResult(t), /「是通的」|「查过了」/, "跑过 Bash：完成类不报");
});

test("#0117 发给主人的最终回复：有原因类断言也整段先不发、叫醒她（holdFinal），她改过的发出去", async () => {
  const t = makeBrain();
  const main = await fromAda(t, "网关怎么了");
  const n = main.sent.length;
  await main.play({ say: "多半是网关刚重启" });
  await flush(); await flush(); await flush();
  assert.equal(sent(t).length, 0, "整段先不发");
  assert.ok(t.brain.central.since(0).some((e) => e.kind === "note" && e.meta?.finalHeld === true && /网关刚重启/.test(e.text)));
  assert.equal(main.sent.length, n + 1, "叫醒她一次");
  assert.equal(main.sent.at(-1)!.text, P.finalClaimHeld("ada", 90, "多半是网关刚重启", P.claimNote({ words: ["多半是"], who: "ada", checks: [] }, "")));

  await main.play({ tool: { name: "Bash", args: { command: "grep restart ~/.hh/hh.jsonl | tail -2" } }, say: "查了日志：网关 21:10 重启过，刚才没连上就是这个" });
  await flush(); await flush(); await flush();
  assert.deepEqual(sent(t), ["（发给 ada）查了日志：网关 21:10 重启过，刚才没连上就是这个"], "改过的发出去，原话不发");
});

// 11-27: the words moved into the packs' forms; only where they live changed. The Chinese ones are hers word for word, in
// her order; the English ones say the same things; every pack's are read (matched in lower case)
test("#0117 words: the Chinese pack's are hers as they were; the English ones hold an English message too", async () => {
  const zh = await import("../src/lang/zh/brain.ts"), en = await import("../src/lang/en/brain.ts");
  assert.deepEqual(zh.forms.claimCause, ["多半是", "估计是", "是因为", "原因是", "问题出在"]);
  assert.deepEqual(zh.forms.claimDone, ["做完了", "弄完了", "改完了", "读完了", "看完了", "核过了", "查过了", "是通的", "没问题了", "修好了", "已经好了"]);
  assert.deepEqual([en.forms.claimCause.length, en.forms.claimDone.length], [5, 11]);
  const { findClaim } = await import("../src/claim.ts");
  const central = { chatSince: () => [], ownedSince: () => [] } as never;
  assert.deepEqual(findClaim(central, 0, "main", "x", "链接是通的，多半是隧道刚开那几秒", null)?.words, ["多半是"]);
  assert.deepEqual(findClaim(central, 0, "main", "x", "改完了，没问题了", null)?.words, ["改完了", "没问题了"]);
  assert.equal(findClaim(central, 0, "main", "x", "好的，我在看", null), null);
  assert.deepEqual(findClaim(central, 0, "main", "x", "Most likely the tunnel was still opening", null)?.words, ["most likely"]);
});
