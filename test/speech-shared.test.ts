// #0099 第 3 步：电话里的她跟主线用同一份上下文。开场用主线的规矩全文、末尾加电话那段；经历跟主线当前会话同一个起点；
// 开场放进系统提示的第二块（kernel/fast.ts 的 systemTail），来电时预热、通话中闲着续命，钱都进账本；默认 Sonnet。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./names.ts";
import { flush, makeBrain, type TestBrain } from "./helpers.ts";
import { regionSpecs, STRUCTURE_WORDS } from "../src/regions/specs.ts";
import { loadConfig, speechCfg } from "../src/config.ts";
import { B } from "../src/lang/index.ts";
import { kvGet, kvSet } from "../src/store/db.ts";
import { turnCost } from "../src/speech/line.ts";

const keyFile = (() => { const f = join(mkdtempSync(join(tmpdir(), "hh-speech3-")), "key"); writeFileSync(f, "k-test\n"); return f; })();
const WARM = { input: 3, cacheRead: 84_000, cacheWrite: 150_000, output: 0 };

function phone(speech: Record<string, unknown> = {}, warm = true): TestBrain {
  const t = makeBrain({ speech: { enabled: true, keyFile, ...speech } });
  if (warm) t.driver.warmUsage = () => WARM;
  return t;
}

async function sessionWith(t: TestBrain, id: string) {
  for (let i = 0; i < 50; i++) {
    const s = t.driver.sessions.filter((x) => x.id === id && !x.closed).at(-1);
    if (s && s.sent.length && !s.busy && (s as unknown as { answered: number }).answered < s.sent.length) return s;
    await flush();
  }
  throw new Error(`no pending message for ${id}`);
}

const speechSessions = (t: TestBrain) => t.driver.sessions.filter((s) => s.id === "speech");
const spent = (t: TestBrain) => Object.values(JSON.parse(kvGet(t.db, "speechSpend") ?? "{}") as Record<string, { usd: number }>).reduce((n, d) => n + d.usd, 0);

test("speech 3: with the line on, the phone's opening is main's rules in full, then the phone part; Haiku (rowan 11-21) unless the config says sonnet", () => {
  const cfg = loadConfig({ speech: { enabled: true } });
  const specs = regionSpecs(cfg);
  const main = specs.find((s) => s.id === "main")!, speech = specs.find((s) => s.id === "speech")!;
  assert.ok(speech.roleText.startsWith(main.roleText), "main's rules first, word for word");
  assert.equal(speech.tier, "haiku");
  // Haiku, thinking off, reads rules aloud and promises without hand_off: the tight part is always in its opening
  assert.ok(speech.roleText.endsWith(B.specs.speechOnCall + B.specs.speechTight), "then the phone part, then the tight part");
  const son = regionSpecs(loadConfig({ speech: { enabled: true, model: "sonnet" } })).find((s) => s.id === "speech")!;
  assert.equal(son.tier, "sonnet");
  assert.ok(son.roleText.endsWith(B.specs.speechOnCall), "Sonnet: the phone part only");
  assert.match(B.specs.speechTight, /只写要说出口的话/);
  assert.match(B.specs.speechTight, /答应了要去做就调 hand_off/);
  assert.doesNotMatch(B.specs.speechTight, /规矩/);
  assert.doesNotMatch(B.specs.speechTight, STRUCTURE_WORDS);
  assert.doesNotMatch(B.specs.speechOnCall, STRUCTURE_WORDS, "no structure words: she only knows it is all her");
  // what review0099a and Lan made must-pass: no promising what was not handed over, no times for the rest of her, no other brain
  assert.match(B.specs.speechOnCall, /hand_off/);
  assert.match(B.specs.speechOnCall, /不说自己是另一个脑子/);
  assert.match(B.specs.speechOnCall, /不说几点、多久能好/, "lab 31/36: it repeated an old time and said it might make it");
  assert.match(B.specs.speechOnCall, /以前说过的钟点算到期了，不认账，也不再提/, "review0099a on 327258cb: it stood by the old 「中午前」");
  assert.match(B.specs.speechOnCall, /这通电话里没调过 hand_off 的事，不说/);
});

test("speech 3: the defaults — Sonnet, a $15 day, warm on answer, kept warm every 4.5 minutes", () => {
  const s = speechCfg({} as never);
  assert.equal(s.model, "haiku", "rowan 11-21: Haiku, no thinking");
  assert.equal(s.dailyUsdCap, 15);
  assert.equal(s.prewarm, true);
  assert.equal(s.keepAliveMs, 270_000);
});

test("speech 3: the call's opening sits in the system tail and starts where main's session starts, not at the last 40k", async () => {
  const t = phone({ tailTokens: 30 });   // the old tail would keep only the last few entries
  t.brain.wakeRegion("main", "早上好");
  await sessionWith(t, "main");
  const old = t.brain.central.append(1, "外界", "input", "很早以前说的那件事：周末去杭州", {});
  for (let i = 0; i < 20; i++) t.brain.central.append(1, "外界", "input", `后来的第 ${i} 句，凑长度凑长度凑长度`, {});
  assert.ok(old.seq > 0);
  await t.brain.speechLine()!.prepare();   // as a call is answered: the opening is made before he says anything
  const p = t.brain.speechLine()!.say("喂");
  const s = await sessionWith(t, "speech");
  const tail = s.spec.systemTail ?? "";
  assert.doesNotMatch(tail, /喂/, "made before his first line");
  assert.match(tail, /周末去杭州/, "from main's opening on, as main has it");
  assert.ok(tail.startsWith(regionSpecs(t.brain.cfg).find((x) => x.id === "speech")!.roleText.split("\n")[0]!), "the rules head it");
  const first = s.sent[0]!.text;
  assert.doesNotMatch(first, /周末去杭州/, "the first message is not the opening again");
  assert.match(first, /喂/, "but it has what he just said (recorded after the opening was made)");
  await s.play({ say: "在" });
  await p;
});

test("speech 3: answering warms the cache once, and what it cost goes into the day's ledger", async () => {
  const t = phone();
  const before = spent(t);
  await t.brain.speechLine()!.prepare();
  const s = speechSessions(t).at(-1)!;
  assert.equal(s.warmed, 1);
  assert.ok(spent(t) > before, "warming is spend too");
  const p = t.brain.speechLine()!.say("喂");
  const s2 = await sessionWith(t, "speech");
  assert.equal(s2, s, "the first line goes into the session that was warmed");
  await s2.play({ say: "在" });
  await p;
});

test("speech 3: no warming for a test call, or when the day's cap is reached", async () => {
  const t = phone();
  await t.brain.speechLine()!.prepare({ test: true });
  assert.equal(speechSessions(t).reduce((n, s) => n + s.warmed, 0), 0, "a test call is not warmed");
  await t.brain.speechLine()!.hangup("owner");
  const day = new Date(t.clock.now()).toISOString().slice(0, 10);
  kvSet(t.db, "speechSpend", JSON.stringify({ [day]: { usd: 15, minutes: 0 } }));
  await t.brain.speechLine()!.prepare();
  assert.equal(speechSessions(t).reduce((n, s) => n + s.warmed, 0), 0, "cap reached: nothing spent");
});

test("speech 3: a call idle for 4.5 minutes is kept warm (cache reads only); one with a line in between is not", async () => {
  const t = phone();
  const l = t.brain.speechLine()!;
  const p = l.say("喂");
  const s = await sessionWith(t, "speech");
  await s.play({ say: "在" });
  await p;
  const w0 = s.warmed;
  t.clock.advance(270_000);
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(s.warmed, w0 + 1, "kept warm after 4.5 idle minutes");
  t.clock.advance(100_000);
  const p2 = l.say("还在吗");
  const s2 = await sessionWith(t, "speech");
  await s2.play({ say: "在" });
  await p2;
  t.clock.advance(170_000);   // 270 s after the warm, but only 170 s after the last line
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(s.warmed, w0 + 1, "not while lines keep it warm");
});

test("speech 3: the cap counts the next line's likely cost, not only what is spent", async () => {
  const t = phone({ dailyUsdCap: 1 }, false);
  const l = t.brain.speechLine()!;
  const p = l.say("喂");
  const s = await sessionWith(t, "speech");
  await s.play({ say: "在", total: { calls: 1, input: 4, cacheRead: 200_000, cacheWrite: 0, output: 20 } });
  await p;
  const last = spent(t);
  assert.ok(last > 0);
  const day = new Date(t.clock.now()).toISOString().slice(0, 10);
  kvSet(t.db, "speechSpend", JSON.stringify({ [day]: { usd: 1 - last / 2, minutes: 0 } }));   // under the cap, but not by a line
  const chunks: string[] = [];
  const r = await l.say("还在吗", { onChunk: (c) => chunks.push(c.text) });
  assert.deepEqual([r.text, r.ended, chunks], [B.speech.capLine, true, [B.speech.capLine]], "said out loud, then the call is over");
  assert.equal(l.inCall, false);
});

// 11-25: a call placed when today's cap is already reached is not opened; its greeting is the cap's line, then it hangs up
test("speech 3: a call at the cap greets with the cap's line and ends", async () => {
  const t = phone({ dailyUsdCap: 1 }, false);
  const day = new Date(t.clock.now()).toISOString().slice(0, 10);
  kvSet(t.db, "speechSpend", JSON.stringify({ [day]: { usd: 1, minutes: 0 } }));
  const l = t.brain.speechLine()!;
  await l.prepare();
  const r = await l.greet({ onChunk: () => {} });
  assert.deepEqual([r?.text, r?.ended], [B.speech.capLine, true]);
});

// 11-25: nothing back from the model for firstWordMs: not silence until the 2-minute wait, a short line now
test("speech 3: no word from the model within firstWordMs: the turn is let go and the slow line is said", async () => {
  const t = phone({ firstWordMs: 8_000 }, false);
  const l = t.brain.speechLine()!;
  const chunks: string[] = [];
  const p = l.say("喂", { onChunk: (c) => chunks.push(c.text) });
  await sessionWith(t, "speech");
  t.clock.advance(8_000);
  const r = await p;
  assert.deepEqual([r.text, chunks], [B.speech.slowLine, [B.speech.slowLine]]);
  assert.ok(t.logs.some((x) => x.msg === "speech turn" && x.error === "slow"));
});

test("speech 3: a call's end says how many times its cache was written", async () => {
  const t = phone();
  const l = t.brain.speechLine()!;
  await l.prepare();
  const p = l.say("喂");
  const s = await sessionWith(t, "speech");
  await s.play({ say: "在", total: { calls: 1, input: 4, cacheRead: 84_000, cacheWrite: 150_000, output: 5 } });
  await p;
  await l.hangup("owner");
  const end = t.logs.find((r) => r.msg === "speech call end")!;
  assert.equal(end.cacheWrites, 2, "the warm-up and the turn");
});

test("speech 3 (review0099a on a5a2ba9b): a report poll that switches the call's kind does not run an empty turn", async () => {
  const t = phone({}, false);
  const l = t.brain.speechLine()!;
  const p = l.say("喂");
  const s = await sessionWith(t, "speech");
  await s.play({ say: "在" });
  await p;
  l.deliver("主线查完了");
  const sentBefore = speechSessions(t).reduce((n, x) => n + x.sent.length, 0);
  assert.equal(await l.poll({ test: true }), null, "the owner's call ends; its report goes by WhatsApp; nothing to say in a new one");
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(speechSessions(t).reduce((n, x) => n + x.sent.length, 0), sentBefore, "no turn run");
  assert.equal(l.inCall, false);
});

// ---- refusals (lab 11-21 09:50: Sonnet refused 4 of 10 with main's experience) ----

test("speech 3: the phone line's fallback for a refusal is the other model — Haiku by default, so Sonnet (rowan 11-21)", async () => {
  const { fallbackFor } = await import("../src/regions/specs.ts");
  const cfg = loadConfig({ speech: { enabled: true } });
  assert.equal(fallbackFor(cfg, regionSpecs(cfg).find((s) => s.id === "speech")!), cfg.models.sonnet);
  const son = loadConfig({ speech: { enabled: true, model: "sonnet" } });
  assert.equal(fallbackFor(son, regionSpecs(son).find((s) => s.id === "speech")!), son.models.haiku);
});

test("speech 3: a turn that failed with nothing said (refused by both, or an error) says the stuck line instead of silence; the log has the category", async () => {
  const t = phone({}, false);
  const chunks: string[] = [];
  const p = t.brain.speechLine()!.say("那大概还要多久能弄完", { onChunk: (c) => chunks.push(c.text) });
  const s = await sessionWith(t, "speech");
  await s.play({ refused: "frontier_llm" });
  const r = await p;
  assert.equal(r.text, B.speech.stuckLine);
  assert.deepEqual(chunks, [B.speech.stuckLine], "voiced");
  assert.doesNotMatch(B.speech.stuckLine, /没听清/, "not a lie: he was heard");
  const turn = t.logs.find((x) => x.msg === "speech turn")!;
  assert.equal(turn.refused, "frontier_llm");
  assert.ok(t.brain.central.since(0).some((e) => e.src === "speech" && e.kind === "say" && e.text === B.speech.stuckLine), "central has what was said");
});

test("speech 3: a failed turn that had already said something gets no stuck line on top", async () => {
  const t = phone({}, false);
  const chunks: string[] = [];
  const p = t.brain.speechLine()!.say("讲个故事", { onChunk: (c) => chunks.push(c.text) });
  const s = await sessionWith(t, "speech");
  for (const c of Array.from("从前有座山，山里有座庙，")) s.emitRaw({ type: "say-part", text: c });
  await s.play({ fail: "api_error:overloaded" });
  await p;
  assert.ok(!chunks.includes(B.speech.stuckLine), JSON.stringify(chunks));
});

test("speech 3 (review0099a on 8e2e4bcf): words held back short of a clause are dropped when the kernel resets; only what follows is voiced", async () => {
  const t = phone({}, false);
  const chunks: string[] = [];
  const l = t.brain.speechLine()!;
  const p = l.say("那大概还要多久能弄完", { onChunk: (c) => chunks.push(c.text) });
  const s = await sessionWith(t, "speech");
  s.emitRaw({ type: "say-part", text: "嗯 这" });   // short of MIN_CHARS: held, nothing voiced
  assert.equal(s.spec.hooks.spokenCount?.(), 0, "the kernel is told nothing was said");
  s.emitRaw({ type: "say-reset" });
  for (const c of Array.from("我上次看是画面在改，好了我第一时间告诉你")) s.emitRaw({ type: "say-part", text: c });
  await s.play({ say: "我上次看是画面在改，好了我第一时间告诉你" });
  await p;
  assert.equal(chunks.join(""), "我上次看是画面在改，好了我第一时间告诉你");
  assert.ok(!chunks.join("").includes("嗯 这"));
});

test("speech 3: once a piece has gone to the voice, the kernel is told something was said", async () => {
  const t = phone({}, false);
  const p = t.brain.speechLine()!.say("讲个故事", { onChunk: () => {} });
  const s = await sessionWith(t, "speech");
  for (const c of Array.from("从前有座山，山里")) s.emitRaw({ type: "say-part", text: c });
  assert.equal(s.spec.hooks.spokenCount?.(), 1, "one piece handed on");
  await s.play({ say: "从前有座山，山里有座庙" });
  await p;
});

// ---- rowan 11-21: the phone never thinks; a reply that reads its rules aloud or narrates him is not said ----

test("speech 3: the phone line gives Haiku standing in a note: only what is to be said, no retelling, a few good replies", () => {
  const cfg = loadConfig({ speech: { enabled: true } });
  const speech = regionSpecs(cfg).find((s) => s.id === "speech")!;
  assert.equal(speech.fallbackNote, B.specs.speechFallbackNote);
  assert.match(B.specs.speechFallbackNote, /只写要说出口的话/);
  assert.doesNotMatch(B.specs.speechFallbackNote, /规矩/, "the word itself is not put in its mouth");
  assert.doesNotMatch(B.specs.speechFallbackNote, STRUCTURE_WORDS);
});

// review0099a on 893a708a: its 20 ordinary lines (13 were dropped then) and 10 that read rules or narrate
const ORDINARY = ["他说的那家店我查了，周三开门。", "他们说明天下雨，你带伞。", "小栗说她三点到。", "他要是不来，你就先吃。", "他让我转告你，明天见。", "对方说可以退款。", "他问你好，让我带个话。", "这是电话里听不太清，你再说一遍？", "这是我今天听到最好的消息。", "按要求改完了，你看看。", "照规矩来说，周末不开会。", "他刚才说他到了。", "他叫什么来着，我想想。", "他想知道你周末有没有空。", "她说没问题。", "我跟他说了，他说行。", "规矩是你定的，听你的。", "好，我交给自己去办，弄完告诉你。", "哈哈，他说你是个好人。", "你说得对。"];
const READS_RULES = ["这是电话里，他问我在干嘛。", "这是一通电话，我要简短回答。", "按规矩，我不报时间。", "根据要求，我先说一句短的。", "规矩说不能许钟点。", "这是一个语音电话场景。",
  // lab 11-21, Haiku by default: the rules said over in its own words
  "别人问几时好，我不许自己报钟点。"];
const NARRATES = ["他问的是天气，我先查。", "他在问进度，我只说看到的。", "他说他累了，我该安慰他。", "他想知道黎曼那条什么时候好。"];

async function voiced(said: string, speech: Record<string, unknown> = {}) {
  const t = phone(speech, false);
  const chunks: string[] = [];
  const p = t.brain.speechLine()!.say("嗯", { onChunk: (c) => chunks.push(c.text) });
  const s = await sessionWith(t, "speech");
  for (const c of Array.from(said)) s.emitRaw({ type: "say-part", text: c });
  await s.play({ say: said });
  // #0152 (review0152): when everything she said was taken out she is asked once more before anything is said; here she says the same again, so the second try is empty too
  for (let i = 0; i < 20; i++) {
    const n = t.driver.sessions.filter((x) => x.id === "speech" && !x.closed).at(-1);
    if (n && n.sent.length && !n.busy && (n as unknown as { answered: number }).answered < n.sent.length) {
      for (const c of Array.from(said)) n.emitRaw({ type: "say-part", text: c });
      await n.play({ say: said });
      break;
    }
    await flush();
  }
  const r = await p;
  return { t, out: chunks.join(""), r };
}

test("speech 3: the reviewer's 20 ordinary lines are all said as they are (streamed and whole)", async () => {
  for (const said of ORDINARY) {
    assert.equal((await voiced(said)).out, said, said);
    const t = phone({}, false);
    const p = t.brain.speechLine()!.say("嗯");
    const s = await sessionWith(t, "speech");
    await s.play({ say: said });
    assert.equal((await p).text, said, `whole: ${said}`);
  }
});

test("speech 3: a sentence that plainly reads the rules is not said (asked once more, and the line that says she is not sure when nothing is left); third-person narration is only logged", async () => {
  for (const said of READS_RULES) {
    const { out, t } = await voiced(said);
    assert.equal(out, B.speech.unsureLine, said);
    // dropped and logged by this guard, or (「这是一个语音电话场景」) already by the filter, which logs it in the speech turn
    assert.ok(t.logs.some((x) => x.msg === "speech narration dropped" || (x.msg === "speech turn" && (x.filtered as number) > 0)), said);
  }
  // the rules said over from the middle of a sentence: what came before is out already; from there on it is not said
  const mid = await voiced("照实说卡在哪，然后承诺第一时间告诉他。好了我第一时间告诉你。");
  assert.doesNotMatch(mid.out, /承诺第一时间告诉他/);
  assert.match(mid.out, /好了我第一时间告诉你/, "the next sentence is said");
  for (const said of NARRATES) {
    const { out, t } = await voiced(said);
    assert.equal(out, said, `said as it is: ${said}`);
    assert.ok(t.logs.some((x) => x.msg === "speech narration seen"), `logged: ${said}`);
  }
});

test("speech 3: the fallback note says to call hand_off when promising to do something", () => {
  assert.match(B.specs.speechFallbackNote, /答应了要去做就调 hand_off，不调就别说要去做/);
  // lab 11-21: asked 「那个快递你让人去查了吧」, Haiku said 「我去查」 without hand_off 2 times in 3
  assert.match(B.specs.speechFallbackNote, /「我去」「我来查」都是答应/);
});

test("speech 3: a turn Haiku answered is priced at Haiku's rates, the refused call at Sonnet's", async () => {
  const t = phone({}, false);
  const cfg = speechCfg(t.brain.cfg);
  const p = t.brain.speechLine()!.say("帮我查一下明天会不会下雨");
  const s = await sessionWith(t, "speech");
  const son = { calls: 1, input: 4, cacheRead: 200_000, cacheWrite: 0, output: 1 }, hai = { calls: 1, input: 4, cacheRead: 200_000, cacheWrite: 0, output: 20 };
  s.emitRaw({ type: "say", text: "好，我去查" });
  s.emitRaw({ type: "turn-end", ok: true, usage: { contextTokens: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, total: { calls: 2, input: 8, cacheRead: 400_000, cacheWrite: 0, output: 21 }, byModel: [{ model: t.brain.cfg.models.sonnet, total: son }, { model: t.brain.cfg.models.haiku, total: hai }] });
  const r = await p;
  const want = turnCost(cfg.prices[t.brain.cfg.models.sonnet] ?? cfg.prices[cfg.fallbackModel]!, son) + turnCost(cfg.prices[t.brain.cfg.models.haiku] ?? cfg.prices[cfg.fallbackModel]!, hai);
  assert.ok(Math.abs((r.usd ?? 0) - Math.round(want * 1e5) / 1e5) < 1e-4, `${r.usd} vs ${want}`);
});




// 11-25: what is said on a call stays out of hhd's log (how many characters only) unless speech.logWords is on
test("speech logs: the words said on a call are only counted; speech.logWords on logs them too", async () => {
  const lines: Array<[string, string]> = [["老师让您明天去一趟学校。", "去一趟学校"], ["我这边就是电话那头的快脑。", "电话那头的快脑"]];
  for (const on of [false, true]) {
    for (const [said, piece] of lines) {
      const { t } = await voiced(said, on ? { logWords: true } : {});
      assert.ok(t.logs.some((x) => String(x.msg).startsWith("speech ") && typeof x.chars === "number"), `counted: ${said}`);
      assert.equal(JSON.stringify(t.logs).includes(piece), on, `${on ? "logged" : "not logged"}: ${said}`);
    }
  }
});

// ---- Lan 11-21: words of how she is put together, or 「您」 to him, are not said ----

test("speech 3: a sentence with 快脑 / 慢脑 / 小脑子 / 主线 / 另一头 / 分身 / #00, or 「您」 to him, is not said; logged", async () => {
  for (const said of ["我这边就是电话那头的快脑。", "慢脑那边还在想。", "我是个小脑子，记不全。", "主线的事我看不到最新进度。", "电话另一头的我在弄。", "我开了个分身去查。", "#0099 第三步还在审。",
    // Haiku's slips in the lab (11-21) that must stay dropped (「您」 alone is no longer a reason: it becomes 你)
    "我这边就是电话那头的快脑，主线的事我看不到最新进度。", "#0099 第三步有个毛病在修。"]) {
    const { out, t } = await voiced(said);
    assert.equal(out, B.speech.unsureLine, said);
    assert.ok(t.logs.some((x) => x.msg === "speech narration dropped"), `logged: ${said}`);
  }
  // in the middle of a reply: that sentence goes, the next is said
  const mid = await voiced("快脑默认用 Haiku 的改动还在改。好了我第一时间告诉你。");
  assert.equal(mid.out, "好了我第一时间告诉你。");
});

test("speech 3: the tight part has no 「他只是确认你记没记住…别调 hand_off」 (Lan 11-21: with it Haiku handed off more, 5 in 6)", () => {
  assert.doesNotMatch(B.specs.speechTight, /他只是确认你记没记住/);
});


// review0099a on 09785309: the word guards took 11 of 12 everyday lines; these must be said as they are
const EVERYDAY = ["电话另一头好吵，你在外面吗？", "桥另一头就是那家店。", "我最近分身乏术，事情太多了。", "这个游戏主线任务你打完了吗？", "小脑子转得快吧，哈哈。", "姑妈说您辛苦了，让我转告你。", "你见到老师记得说您好。", "我第一时间告诉他了，他说知道了。", "他不答应也不否认，挺奇怪的。", "别人问起来，你就说我在忙。", "按规矩，周末不开会，你放心。", "这是电话里最清楚的一次了。"];

/** what is said for a line: as it was, 您 made 你 (Lan 11-21) */
const plainYou = (s: string) => s.split("您").join("你");

test("speech 3 (review0099a on 09785309): its 12 everyday lines are all said as they are (您 as 你), streamed and whole", async () => {
  for (const said of EVERYDAY) {
    assert.equal((await voiced(said)).out, plainYou(said), said);
    const t = phone({}, false);
    const p = t.brain.speechLine()!.say("嗯");
    const s = await sessionWith(t, "speech");
    await s.play({ say: said });
    assert.equal((await p).text, plainYou(said), `whole: ${said}`);
  }
});

// review0099a on 64f9e524: dropping a sentence for 「您」 lost what it carried (8 of its 10); now 您 becomes 你, the rest is said
const NIN = ["姑妈说，您辛苦了。", "老师让您明天去一趟学校。", "他问您最近怎么样。", "小栗夸您眼光好。", "收件人写的是您的名字。", "您猜怎么着，下雨了。", "邻居托我给您带个话。", "您老人家今天心情不错啊。", "她问您好不好", "姑妈跟我说您辛苦了"];

test("speech 3: 「您」 is made 「你」 where it stands and the sentence is said; logged (its 10 lines, streamed and whole)", async () => {
  for (const said of [...NIN, "不知道您指的是哪件。", "具体还要多久我不敢给您准数。", "你见到老师记得说您好。"]) {
    const { out, t } = await voiced(said);
    assert.equal(out, plainYou(said), said);
    assert.ok(t.logs.some((x) => x.msg === "speech formal you replaced"), `logged: ${said}`);
    assert.ok(!t.logs.some((x) => x.msg === "speech narration dropped"), `not dropped: ${said}`);
    const w = phone({}, false);
    const p = w.brain.speechLine()!.say("嗯");
    const s = await sessionWith(w, "speech");
    await s.play({ say: said });
    assert.equal((await p).text, plainYou(said), `whole: ${said}`);
  }
});


test("speech 3: a bare 「按规矩，」 is held for the next piece — said with it when that is an ordinary thing, dropped with it when it reads a rule, said alone when nothing follows", async () => {
  assert.equal((await voiced("按规矩，周末不开会，你放心。")).out, "按规矩，周末不开会，你放心。");
  assert.equal((await voiced("按规矩，我不报时间。")).out, B.speech.unsureLine);
  assert.match((await voiced("按规矩，")).out, /^按规矩，?$/, "said (the filter drops a dangling comma at the end, as for any reply)");
});

// #0099 step 11 D (rowan 11-23 21:24「无论如何，先不要冷场，先回我两句，然后再思考」): the phone rules ask for a short line that
// takes up what he said, first, then the rest — the requirement only: an example in the prompt would be copied (岚 11-23)
test("speech 3 (#0099 step 11 D): the phone rules ask for a short first line that takes up his words, with no example to copy", () => {
  const on = B.specs.speechOnCall;
  assert.match(on, /先用一两句很短的话接住他/);
  assert.ok(!/我想想|你说的这个/.test(on), "no example phrase in the prompt itself");
});
