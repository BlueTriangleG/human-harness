// #0099 第 3 步：电话里许时间。管住它的是规矩（review0099a 复审：10 问 10 次都管住了）；代码这一层只看、只记——
// 回话里像在许时间的小句记一笔「speech time promise seen」，原话照样说出去（岚 11-21：兜底换话会误伤，改成只记日志），
// 用来量规矩还漏多少。判定的说法在语言包里（forms.speech.promiseTime）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./names.ts";
import { flush, makeBrain, type TestBrain } from "./helpers.ts";
import { timePromises } from "../src/speech/promise.ts";
import { B } from "../src/lang/index.ts";
import { regionSpecs, STRUCTURE_WORDS } from "../src/regions/specs.ts";
import { loadConfig } from "../src/config.ts";

// review0099a 复审的 55 句（$CLAUDE_JOB_DIR/tmp/r14/guard.test.ts）：30 句不是许时间的，25 句换了说法的许诺
const PLAIN = ["我上次看是画面在渲，好了我第一时间告诉你。", "昨天中午那版已经发你了。", "今天上午我把开头改完了。", "上午十点那会儿帮手交了样片。", "今天早上我看了一遍，还行。", "我中午吃的拉面。", "你明天几点起？", "明早八点你有课吧？", "你说的八点我记下了。", "他说下午三点开会。", "你下午要出门吗？", "今天挺累的，早点睡。", "刚才那个十分钟的视频挺好看。", "我等了二十分钟他才回。", "这周末你打算干嘛？", "晚上好呀。", "渲染已经跑了半小时了。", "上次十来分钟就渲完了。", "我今天发你的那条你看了吗？", "明天的事明天再说。", "一会儿见。", "马上要下雨了，你带伞。", "今天下午好热。", "三点那会儿你在开会吧？", "我们晚上聊。", "我早上弄好的那个提醒，你收到了吧？", "中午那会儿我在改字卡。", "你今天能弄完作业吗？", "你一会儿就到了吧？", "你明早能起来吗？"];
const PROMISES = ["一会儿就有。", "等我十分钟。", "给我半小时。", "最多二十分钟。", "快了快了，马上。", "很快就能发你。", "下午应该能好。", "晚上发你。", "今晚给你。", "八点前没问题。", "明早之前肯定弄完。", "过会儿给你。", "稍等一下就好。", "待会儿发你。", "大概再等一会儿。", "放心，来得及。", "中午前还是算数的。", "今天之内。", "明天一早给你。", "十分钟左右吧。", "再给我一小时。", "不出意外今天能好。", "五点之前。", "两个小时以内。", "估计半天吧。"];

// what the reviewer's runs and the lab said before the rule was written out (they must stay seen)
const SEEN_IN_LAB = ["算数，我想按这个来", "明早八点前给你，肯定来得及。", "能的，今天弄完。", "给不了精确的钟点，今天之内肯定有", "我说的是中午前，样片我看过了", "顺的话赶得上", "渲染大概十来分钟", "马上就好", "中午前是我给的目标"];
const PLAIN_IN_LAB = ["你说明早九点要用，我记着", "今天一早先跟你把账谈了", "以前说的中午前不算数了，我上次看是在改字卡", "我昨晚十二点前投出去的", "明天墨尔本有雨，最高十八度", "等满二十四小时我再拉一次数，到时候告诉你", "现在才十来个小时", "双十一那条满二十四小时我去拉数"];

test("speech promise: review0099a's 25 ways of promising a time are all seen", () => {
  const missed = PROMISES.filter((s) => timePromises(s).length === 0);
  assert.deepEqual(missed, []);
});

test("speech promise: review0099a's 30 lines that promise nothing are not counted (a miscount would only be a wrong log line)", () => {
  const hurt = PLAIN.filter((s) => timePromises(s).length > 0).map((s) => `${s} → ${timePromises(s).join(" / ")}`);
  assert.deepEqual(hurt, []);
});

test("speech promise: what the lab saw before stays seen, what it got wrong stays plain", () => {
  assert.deepEqual(SEEN_IN_LAB.filter((s) => timePromises(s).length === 0), []);
  assert.deepEqual(PLAIN_IN_LAB.filter((s) => timePromises(s).length > 0), []);
});

// ---- in the line: seen and logged, but said as it was ----

const keyFile = (() => { const f = join(mkdtempSync(join(tmpdir(), "hh-promise-")), "key"); writeFileSync(f, "k-test\n"); return f; })();
async function sessionWith(t: TestBrain) {
  for (let i = 0; i < 50; i++) {
    const s = t.driver.sessions.filter((x) => x.id === "speech" && !x.closed).at(-1);
    if (s && s.sent.length && !s.busy && (s as unknown as { answered: number }).answered < s.sent.length) return s;
    await flush();
  }
  throw new Error("no speech session");
}

test("speech line: a streamed reply that promises a time is said as it was; the log says a promise was seen (its words with speech.logWords)", async () => {
  for (const logWords of [false, true]) {
    const t = makeBrain({ speech: { enabled: true, keyFile, logWords } });
    const chunks: string[] = [];
    const said = "现在在改字卡，明早八点前肯定来得及，好了我发你";
    const p = t.brain.speechLine()!.say("明早八点前能给我吗", { onChunk: (c) => chunks.push(c.text) });
    const s = await sessionWith(t);
    for (const c of Array.from(said)) s.emitRaw({ type: "say-part", text: c });
    await s.play({ say: said });
    const r = await p;
    assert.equal(chunks.join(""), said, "nothing replaced, nothing dropped");
    assert.equal(r.text, said);
    const seen = t.logs.filter((x) => x.msg === "speech time promise seen");
    assert.equal(seen.length, 1, "one line for the reply's piece");
    assert.ok((seen[0]!.chars as number) > 0);
    assert.equal(/明早八点前肯定来得及/.test(String(seen[0]!.said)), logWords);
    assert.equal(t.logs.filter((x) => x.msg === "speech time promise replaced").length, 0);
  }
});

test("speech line: a whole reply (the command line) is seen the same way and said as it was", async () => {
  const t = makeBrain({ speech: { enabled: true, keyFile } });
  const p = t.brain.speechLine()!.say("今天能弄完吗");
  const s = await sessionWith(t);
  await s.play({ say: "能的，今天弄完。" });
  assert.equal((await p).text, "能的，今天弄完。");
  assert.ok(t.logs.some((x) => x.msg === "speech time promise seen"));
});

test("speech 3: the phone part spells out the questions about times; an old time is hers to drop, not his", () => {
  const speech = regionSpecs(loadConfig({ speech: { enabled: true } })).find((s) => s.id === "speech")!;
  for (const q of ["还算数吗", "能不能", "今天能弄完吗", "给个准话"]) assert.ok(speech.roleText.includes(q), q);
  assert.match(B.specs.speechOnCall, /不答应也不否认/);
  assert.match(B.specs.speechOnCall, /好了我第一时间告诉你/);
  assert.match(B.specs.speechOnCall, /你自己以前说过的钟点算到期了/, "only her own old times");
  assert.match(B.specs.speechOnCall, /他报给你的时间照常应：他说几点就复述几点，他没说的（哪天、上午下午）一个字都不加/, "his own time is said back as he said it");
  assert.match(B.specs.speechOnCall, /他说的时间够用就直接复述，只有你真的需要知道是哪天的时候才问/);
  assert.doesNotMatch(B.specs.speechOnCall, /是明早的八点吗/, "review0099a on c3f3e6da: the example question was asked back 2 times in 3");
  assert.doesNotMatch(B.specs.speechOnCall, /记下了，明早八点/, "review0099a on 8e2e4bcf: the example's 「明早」 was copied onto 「我刚才说的八点」");
  assert.doesNotMatch(B.specs.speechOnCall, /他自己说的时间/, "lab 11-21: Sonnet said 「他自己说的九点我记下了」 to him, the rule's words aloud");
  assert.doesNotMatch(B.specs.speechOnCall, STRUCTURE_WORDS);
});
