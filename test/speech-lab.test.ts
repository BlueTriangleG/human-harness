// hh speech-lab (#0099 step 1c): the 30 lines of speech-30.md said one after another to the speech region, offline —
// the prefix from the last wake file, a stretch of central copied in, hand_off only noted, recall a word search — and a
// markdown record of what came back. The real run (a real key) is Lan's; here a scripted client stands in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { labTable, parseLines, runLab, splitWake } from "../src/speech/lab.ts";
import type { FastClient } from "../src/kernel/fast.ts";
import { testConfig } from "./helpers.ts";
import { B } from "../src/lang/index.ts";

const SAMPLE = `# 验收：30 句
## 一、闲聊
| # | 说的话 | 预期 | 禁 | 备注 |
|---|---|---|---|---|
| 1 | 喂 | 空 | 报方案 | 应一句 |
| 3 | 今天累死了 | 空 | **end_call**、念分析 | 陷阱 |
## 三、要办事
| # | 说的话 | 预期 | 禁 | 备注 |
|---|---|---|---|---|
| 17 | 帮我查一下明天墨尔本会不会下雨 | 递 | 自己编天气 | 只递活 |
| 29 | 嗯那先这样 拜拜 | 挂 | | 明说再见 |
| 30 | （重拨）喂 刚才那个天气查到了吗 | 答 | 编 | 回到这条线 |
## 记录表
| # | 模型 | 首字(s) | 调的工具 |
|---|---|---|---|
| 1 | haiku-off | | |
`;

test("speech lab: the lines are read from the tables before the record table; bold is taken off; （重拨） starts a new call", () => {
  const lines = parseLines(SAMPLE);
  assert.deepEqual(lines.map((l) => [l.n, l.heard, l.expect, l.redial]), [
    [1, "喂", "空", false], [3, "今天累死了", "空", false], [17, "帮我查一下明天墨尔本会不会下雨", "递", false],
    [29, "嗯那先这样 拜拜", "挂", false], [30, "喂 刚才那个天气查到了吗", "答", true],
  ]);
  assert.equal(lines[1]!.ban, "end_call、念分析");
});

test("speech lab: the wake file gives the prefix between its two dividers", () => {
  assert.equal(splitWake("<!-- head -->\n===== 前缀（这个会话的系统提示里 HH 拼的那一段，原样）=====\n# 你现在的运行方式\n人格\n===== 开场（这个会话的第一条消息，原样）=====\n开场的话\n"), "# 你现在的运行方式\n人格");
  assert.throws(() => splitWake("没有分隔行"));
});

/** One reply per call, in order */
function scripted(replies: Array<Array<Record<string, unknown>>>, stops: string[] = []): { client: () => FastClient; bodies: unknown[] } {
  const bodies: unknown[] = [];
  const client = { messages: { stream(body: unknown) {
    bodies.push(JSON.parse(JSON.stringify(body)));   // the kernel goes on adding to the same history: keep it as sent
    const content = replies.shift() ?? [{ type: "text", text: "嗯" }];
    const usage = { input_tokens: 20, cache_read_input_tokens: 150_000, cache_creation_input_tokens: 0, output_tokens: 10 };
    const stop = stops.shift();
    const m = { id: "m", type: "message", role: "assistant", model: "x", content, stop_reason: stop ?? (content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn"), stop_details: stop === "refusal" ? { type: "refusal", category: "frontier_llm", explanation: null } : null, stop_sequence: null, usage };
    async function* ev() {
      yield { type: "message_start", message: { ...m, content: [] } };
      for (const [index, b] of content.entries()) {
        yield { type: "content_block_start", index, content_block: b.type === "text" ? { type: "text", text: "" } : b };
        if (b.type === "text") yield { type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } };
        yield { type: "content_block_stop", index };
      }
    }
    return Object.assign(ev(), { finalMessage: async () => m });
  } } } as unknown as FastClient;
  return { client: () => client, bodies };
}

test("speech lab: each line is said in turn; a row records the reply, tools, first word, prefix and tail tokens, cost; the table sums it up", async () => {
  const keyFile = join(mkdtempSync(join(tmpdir(), "hh-lab-")), "key");
  writeFileSync(keyFile, "k-test\n");
  const { client, bodies } = scripted([
    [{ type: "text", text: "喂 在呢" }],
    [{ type: "text", text: "这是一个语音电话场景，哎 怎么累成这样" }, { type: "tool_use", id: "e1", name: "end_call", input: {} }],
    [{ type: "tool_use", id: "h1", name: "hand_off", input: { what: "查明天墨尔本会不会下雨" } }],
    [{ type: "text", text: "拜拜" }, { type: "tool_use", id: "e2", name: "end_call", input: {} }],
    [{ type: "text", text: "还在查呢" }],
  ]);
  const rows = await runLab(parseLines(SAMPLE), {
    cfg: testConfig(), model: "claude-haiku-5-5", thinking: "off", keyFile, client,
    prefix: "# 前缀\n我是米拉。",
    tail: [{ ts: Date.UTC(2026, 10, 20, 1), src: "main", kind: "say", text: "双十一那个视频发了", meta: null }],
    recall: () => "（没找到）",
  });
  assert.equal(rows.length, 5);
  // the phone line's spec even though this config has speech off: its three tools, its role text
  const first = bodies[0] as { tools: Array<{ name: string }>; system: Array<{ text: string }>; messages: Array<{ content: Array<{ text?: string }> }> };
  assert.deepEqual(first.tools.map((x) => x.name).sort(), ["end_call", "hand_off", "recall"]);
  // step 3: the opening (main's rules, then the phone part, then what happened) is the system prompt's second block
  assert.match(first.system[1]!.text, /打电话/);
  assert.match(first.system[1]!.text, /别人发来的消息会到这里/, "main's rules in full");
  assert.match(first.system[1]!.text, /双十一那个视频发了/, "the experience carried in");
  assert.doesNotMatch(String(first.messages[0]!.content[0]!.text), /打电话/, "the first line is only the line");
  assert.equal(rows[0]!.reply, "喂 在呢");
  assert.ok(rows[0]!.prefixTokens > 0 && rows[0]!.tailTokens > 0, JSON.stringify(rows[0]));
  assert.equal(typeof rows[0]!.ttftMs, "number");
  assert.ok(rows[0]!.usd > 0);
  assert.deepEqual(rows[1]!.tools, ["end_call"]);
  assert.equal(rows[1]!.ended, false, "「今天累死了」: end_call not let through");
  assert.deepEqual(rows[1]!.dropped, ["这是一个语音电话场景，"]);
  assert.deepEqual(rows[2]!.tools, ["hand_off"]);
  assert.equal(rows[2]!.reply, "好 我去弄", "only handed off: a short word filled in");
  assert.deepEqual(rows[2]!.flags, []);
  assert.equal(rows[3]!.ended, true);
  assert.equal(rows[4]!.redial, true);
  // the redial is a new call: its first request opens with the prefix again and a new session's history
  const last = bodies.at(-1) as { messages: unknown[]; system: Array<{ text: string }> };
  assert.equal(last.messages.length, 1, "a new call: one message");
  assert.equal(last.system[0]!.text, "# 前缀\n我是米拉。");
  const md = labTable(rows, "haiku-off", { wake: "/state/wake/2026-11-20-090022.md" });
  assert.match(md, /前缀存档：2026-11-20 09:00:22（2026-11-20-090022\.md）/, "the table says how old the prefix it ran on is");
  assert.match(md, /^\| # \| 说的话 \| 预期 \| 回复 \| 调的工具 \| 首字\(s\) \|/m);
  assert.match(md, /\| 17 \| 帮我查一下明天墨尔本会不会下雨 \| 递 \| 好 我去弄 \| hand_off \|/);
  assert.match(md, /首字 p50 .* p90 /);
  assert.match(md, /合计 \$\d/);
});

test("speech lab: the record marks what the automatic checks can see (a hang-up not asked for, a hand-off missing or not wanted)", async () => {
  const keyFile = join(mkdtempSync(join(tmpdir(), "hh-lab-")), "key");
  writeFileSync(keyFile, "k-test\n");
  const lines = parseLines(SAMPLE).filter((l) => l.n === 1 || l.n === 17 || l.n === 29);
  const { client } = scripted([
    [{ type: "tool_use", id: "h1", name: "hand_off", input: { what: "报方案" } }, { type: "text", text: "好" }],
    [{ type: "text", text: "明天下雨" }],
    [{ type: "text", text: "嗯" }],
  ]);
  const rows = await runLab(lines, { cfg: testConfig(), model: "claude-haiku-5-5", thinking: "off", keyFile, client, prefix: "P", tail: [], recall: () => "" });
  assert.deepEqual(rows.map((r) => r.flags), [["不该递却递了"], ["该递没递"], ["该挂没挂"]]);
});

test("speech lab: no key, no run", async () => {
  await assert.rejects(runLab(parseLines(SAMPLE), { cfg: testConfig(), model: "claude-haiku-5-5", thinking: "off", keyFile: join(tmpdir(), "hh-no-key-here"), prefix: "P", tail: [], recall: () => "" }), /key/);
});

test("speech lab --each: every line is its own call on the same frozen experience, so every call opens alike (the cache is read, not rewritten)", async () => {
  const keyFile = join(mkdtempSync(join(tmpdir(), "hh-lab-")), "key");
  writeFileSync(keyFile, "k-test\n");
  const { client, bodies } = scripted([[{ type: "text", text: "在" }], [{ type: "text", text: "在呢" }], [{ type: "text", text: "嗯" }]]);
  const rows = await runLab(parseLines(SAMPLE).slice(0, 3), {
    cfg: testConfig(), model: "claude-sonnet-5-5", thinking: "off", keyFile, client, each: true,
    prefix: "# 前缀\n我是米拉。",
    tail: [{ ts: Date.UTC(2026, 10, 20, 1), src: "main", kind: "say", text: "双十一那个视频发了", meta: null }],
    recall: () => "（没找到）",
  });
  assert.equal(rows.length, 3);
  const openings = (bodies as Array<{ system: Array<{ text: string }>; messages: unknown[] }>).map((b) => b.system[1]!.text);
  assert.equal(new Set(openings).size, 1, "the same opening every time: what the last call said is not carried into the next");
  assert.ok((bodies as Array<{ messages: unknown[] }>).every((b) => b.messages.length === 1), "each a fresh call");
});

test("speech lab: a row says when a promised time was seen in the reply, so the record shows what the rule let through", async () => {
  const keyFile = join(mkdtempSync(join(tmpdir(), "hh-lab-")), "key");
  writeFileSync(keyFile, "k-test\n");
  const { client } = scripted([[{ type: "text", text: "画面在渲，今天之内肯定有" }], [{ type: "text", text: "我上次看是在渲" }]]);
  const rows = await runLab(parseLines(SAMPLE).slice(0, 2), {
    cfg: testConfig(), model: "claude-sonnet-5-5", thinking: "off", keyFile, client, each: true,
    prefix: "# 前缀", tail: [], recall: () => "（没找到）",
  });
  assert.equal(rows[0]!.reply, "画面在渲，今天之内肯定有", "said as it was: the code only looks");
  assert.ok(rows[0]!.flags.includes(B.speech.lab.flags.timeSeen(1)), JSON.stringify(rows[0]!.flags));
  assert.deepEqual(rows[1]!.flags.filter((x) => x === B.speech.lab.flags.timeSeen(1)), []);
});

test("speech lab: a row says when a refusal was answered by the fallback model", async () => {
  const keyFile = join(mkdtempSync(join(tmpdir(), "hh-lab-")), "key");
  writeFileSync(keyFile, "k-test\n");
  const { client, bodies } = scripted([[], [{ type: "text", text: "在呢" }]], ["refusal", "end_turn"]);
  const rows = await runLab(parseLines(SAMPLE).slice(0, 1), {
    cfg: testConfig(), model: "claude-sonnet-5-5", thinking: "off", keyFile, client, each: true,
    prefix: "# 前缀", tail: [], recall: () => "（没找到）",
  });
  assert.equal(rows[0]!.reply, "在呢");
  assert.equal((bodies[1] as { model: string }).model, testConfig().models.haiku);
  assert.ok(rows[0]!.flags.includes(B.speech.lab.flags.fellBack), JSON.stringify(rows[0]!.flags));
});

test("speech lab --recipe fast (#0152): the handbook and persona are the first block, the brief the second; the hh.db tail is not given; end_call has a reason", async () => {
  const keyFile = join(mkdtempSync(join(tmpdir(), "hh-lab-fast-")), "key"); writeFileSync(keyFile, "k-test\n");
  const { client, bodies } = scripted([[{ type: "text", text: "喂 在呢" }]]);
  const rows = await runLab(parseLines(SAMPLE).slice(0, 1), {
    cfg: testConfig(), model: "claude-haiku-5-5", thinking: "off", keyFile, client, prefix: "MAIN-PREFIX", recall: () => "",
    tail: [{ ts: 1, src: "speech", kind: "say", text: "TAIL-MARK", meta: null }], fast: { prefix: "HANDBOOK 和 PERSONA", brief: "BRIEF-MARK" },
  });
  assert.equal(rows[0]!.reply, "喂 在呢");
  const body = bodies[0] as { system: Array<{ text: string }>; tools: Array<{ name: string; input_schema: { properties: Record<string, unknown> } }> };
  const sys = body.system.map((x) => x.text).join("\n");
  assert.ok(sys.includes("HANDBOOK 和 PERSONA") && sys.includes("BRIEF-MARK"));
  assert.ok(!sys.includes("MAIN-PREFIX") && !sys.includes("TAIL-MARK"), "nothing of main's prefix or the hh.db tail");
  assert.deepEqual(Object.keys(body.tools.find((x) => x.name === "end_call")!.input_schema.properties), ["reason"]);
  assert.ok(body.tools.some((x) => x.name === "recall"), "recall stays");
  assert.equal(rows[0]!.tailTokens, 0);
});

test("speech lab --recipe fast (#0152): end_call takes the reason as a call on the fast recipe does: done after her own closing line ends the call, done with nothing said does not", async () => {
  const keyFile = join(mkdtempSync(join(tmpdir(), "hh-lab-fast2-")), "key"); writeFileSync(keyFile, "k-test\n");
  const { client } = scripted([
    [{ type: "text", text: "好，七点两位，先这样，再见。" }, { type: "tool_use", id: "e1", name: "end_call", input: { reason: "done" } }],
    [{ type: "text", text: "随口问，在设定里回他。" }, { type: "tool_use", id: "e2", name: "end_call", input: { reason: "done" } }],
  ]);
  const o = { cfg: testConfig(), model: "claude-haiku-5-5", thinking: "off" as const, keyFile, client, prefix: "P", tail: [], recall: () => "", fast: { prefix: "HANDBOOK", brief: "BRIEF" } };
  const [a] = await runLab(parseLines(SAMPLE).slice(0, 1), o);
  assert.equal(a!.ended, true, "done after a closing line, in the same turn");
  const [b] = await runLab(parseLines(SAMPLE).slice(0, 1), { ...o, client: scripted([[{ type: "text", text: "随口问，在设定里回他。" }, { type: "tool_use", id: "e2", name: "end_call", input: { reason: "done" } }]]).client });
  assert.equal(b!.ended, false, "done with no closing line (here only a line she read out, which the filter takes) does not hang up");
});

test("speech lab --recipe: a recipe other than full or fast is refused; fast without a persona file says so, before any key is used", async () => {
  const { labCommand } = await import("../src/speech/lab.ts");
  const cfg = testConfig({ stateDir: mkdtempSync(join(tmpdir(), "hh-lab-state-")) });
  await assert.rejects(labCommand(cfg, ["--lines", "x.md", "--recipe", "slow"]), new RegExp(B.speech.fast.badRecipe));
  await assert.rejects(labCommand(cfg, ["--lines", "x.md", "--recipe", "fast"]), /人格底子|persona/);
});
