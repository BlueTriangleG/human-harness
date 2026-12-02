// The phone line's kernel (#0099): straight to the Messages API, streamed, no Claude Code in between. These tests hand it
// a scripted client (no network, no key): what it sends (cache breakpoints, thinking, the tool loop) and what it reports
// back (the same events as the SDK driver, the turn's usage summed, when the first word came, one log line a call).
// The history it keeps must always be one the API takes: whatever goes wrong in a turn (an error, a refusal, an empty
// reply, a hook or an event handler that throws, a cut-off tool call, an interrupt), the turn is rolled back whole and
// what the last turn left for the next one is put back (review0099a 1–3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { FastDriver, defaultClient, thinkingFor } from "../src/kernel/fast.ts";
import type { FastClient } from "../src/kernel/fast.ts";
import type { KernelEvent, SessionSpec, ToolDef } from "../src/kernel/types.ts";

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> } | { type: "thinking"; thinking: string };
type Usage = { input_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number; output_tokens: number };
/** One call's answer: a reply, an error thrown when the call is made, or a reply that waits on `hold` after its start (to cut it off) */
type Reply = { content: Block[]; stop?: string; usage?: Usage; hold?: Promise<void>; category?: string } | { throws: Error };

/** A client that answers each call with the next reply, moving a clock: 300 ms to the start, 400 more to the first word. It honours the signal. */
function scripted(replies: Reply[], clock: { t: number }): { client: FastClient; calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = [];
  const client = {
    messages: {
      stream(body: unknown, opts?: { signal?: AbortSignal }) {
        calls.push(JSON.parse(JSON.stringify(body)) as Record<string, unknown>);
        const r = replies.shift();
        if (!r) throw new Error("no more replies scripted");
        if ("throws" in r) throw r.throws;
        const rr = r;
        const usage = r.usage ?? { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 5 };
        const message = { id: "m", type: "message", role: "assistant", model: "x", content: r.content.map((b) => (b.type === "text" ? { ...b, text: b.text.replaceAll("|", "") } : b)), stop_reason: r.stop ?? (r.content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn"), stop_details: r.category ? { type: "refusal", category: r.category, explanation: null } : null, stop_sequence: null, usage };
        const aborted = () => { if (opts?.signal?.aborted) throw Object.assign(new Error("Request was aborted."), { name: "AbortError" }); };
        async function* events() {
          clock.t += 300;
          yield { type: "message_start", message: { ...message, content: [], usage: { ...usage, output_tokens: 1 } } };
          if (rr.hold) await rr.hold;
          aborted();
          for (const [index, b] of rr.content.entries()) {
            yield { type: "content_block_start", index, content_block: b.type === "text" ? { type: "text", text: "" } : b };
            // a text block may arrive in several deltas: "|" in the scripted text marks where one ends (the full text has no "|")
            if (b.type === "text") { clock.t += 400; for (const part of b.text.split("|")) yield { type: "content_block_delta", index, delta: { type: "text_delta", text: part } }; }
            yield { type: "content_block_stop", index };
            aborted();
          }
          yield { type: "message_delta", delta: { stop_reason: message.stop_reason }, usage: { output_tokens: usage.output_tokens } };
          yield { type: "message_stop" };
        }
        const it = events();
        return Object.assign(it, { finalMessage: async () => { aborted(); return message; } });
      },
    },
  } as unknown as FastClient;
  return { client, calls };
}

function tool(name: string, out: string | (() => Promise<string>), seen: unknown[] = []): ToolDef {
  return { name, description: `${name} tool`, shape: { q: z.string() }, handler: async (a) => { seen.push(a); return typeof out === "string" ? out : out(); } };
}

interface Opts { truncatedLine?: string; tools?: ToolDef[]; deny?: string; key?: () => string | null; makeClient?: () => FastClient; rolledBack?: (done: Array<{ name: string; input: unknown; result: string; isError: boolean }>) => string | undefined; model?: string; thinking?: "off" | "adaptive"; afterTool?: () => string | undefined; beforeTool?: (t: string) => string | undefined; onEvent?: (e: KernelEvent) => void }

function open(replies: Reply[], o: Opts = {}) {
  const clock = { t: 0 };
  const { client, calls } = scripted(replies, clock);
  const events: KernelEvent[] = [];
  const logs: Array<[string, Record<string, unknown>]> = [];
  const driver = new FastDriver({
    apiKey: o.key ?? (() => "k-test"),
    thinking: () => o.thinking ?? "off",
    noFollowUp: ["hand_off", "end_call"],
    ...(o.truncatedLine ? { truncatedLine: o.truncatedLine } : {}),
    client: o.makeClient ?? (() => client),
    now: () => clock.t,
    ...(o.rolledBack ? { rolledBack: o.rolledBack } : {}),
  });
  let done: () => void = () => {};
  const spec: SessionSpec = {
    id: "speech", model: o.model ?? "claude-haiku-5-5", systemAppend: "PREFIX", cwd: "/", permissionMode: "default",
    tools: o.tools ?? [], builtinTools: [],
    log: (msg, fields) => { logs.push([msg, fields]); },
    hooks: { afterTool: () => o.afterTool?.(), beforeTool: (t) => o.beforeTool?.(t) ?? (o.deny === t ? "not allowed" : undefined) },
    onEvent: (ev) => { events.push(ev); o.onEvent?.(ev); if (ev.type === "turn-end") done(); },
  };
  const session = driver.open(spec);
  const say = (text: string) => new Promise<void>((res) => { done = res; session.send(text); });
  return { session, say, events, calls, logs };
}

/** Resolves once there are n turn-ends; fails after 2 s instead of hanging */
const waitEnds = (events: KernelEvent[], n: number): Promise<void> => new Promise((res, rej) => {
  const t0 = Date.now();
  const t = setInterval(() => {
    if (events.filter((e) => e.type === "turn-end").length >= n) { clearInterval(t); res(); }
    else if (Date.now() - t0 > 2000) { clearInterval(t); rej(new Error(`no turn-end ${n} within 2 s`)); }
  }, 2);
});
const ends = (events: KernelEvent[]) => events.filter((e): e is Extract<KernelEvent, { type: "turn-end" }> => e.type === "turn-end");
const end = (events: KernelEvent[]) => ends(events).at(-1)!;
type Msg = { role: string; content: Array<Record<string, unknown>> };
const msgs = (call: Record<string, unknown>) => call.messages as Msg[];

/** The history a request carries is one the API takes: user and assistant take turns, starting with user; every tool_use
 *  is answered by tool_results at the head of the very next user message, and no tool_result answers nothing */
function legal(m: Msg[]): string | null {
  if (m[0]?.role !== "user") return "does not start with user";
  for (let i = 0; i < m.length; i++) {
    if (i > 0 && m[i]!.role === m[i - 1]!.role) return `two ${m[i]!.role} messages in a row at ${i}`;
    const uses = m[i]!.role === "assistant" ? m[i]!.content.filter((b) => b.type === "tool_use").map((b) => b.id) : [];
    const results = m[i]!.role === "user" ? m[i]!.content.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id) : [];
    const before = i > 0 && m[i - 1]!.role === "assistant" ? m[i - 1]!.content.filter((b) => b.type === "tool_use").map((b) => b.id) : [];
    if (m[i]!.role === "user" && JSON.stringify([...results].sort()) !== JSON.stringify([...before].sort())) return `user at ${i} answers ${JSON.stringify(results)}, the turn before asked ${JSON.stringify(before)}`;
    if (uses.length && i === m.length - 1) return "ends on an unanswered tool_use";
  }
  return null;
}

const HAND = (id: string): Reply => ({ content: [{ type: "tool_use", id, name: "hand_off", input: { q: "天气" } }] });
const RECALL = (id: string): Reply => ({ content: [{ type: "tool_use", id, name: "recall", input: { q: "x" } }] });
const TEXT = (text: string): Reply => ({ content: [{ type: "text", text }] });
const REFUSED: Reply = { content: [], stop: "refusal" };
const EMPTY: Reply = { content: [] };

test("fast kernel: the prefix and the newest user message carry the cache breakpoints, older ones lose theirs", async () => {
  const k = open([TEXT("喂"), TEXT("嗯")]);
  await k.say("一");
  await k.say("二");
  const second = k.calls[1]!;
  assert.deepEqual(second.system, [{ type: "text", text: "PREFIX", cache_control: { type: "ephemeral" } }]);
  const m = msgs(second);
  assert.deepEqual(m.map((x) => x.role), ["user", "assistant", "user"]);
  assert.deepEqual(m[2]!.content.at(-1), { type: "text", text: "二", cache_control: { type: "ephemeral" } });
  assert.equal(JSON.stringify(m.slice(0, 2)).includes("cache_control"), false);
});

test("fast kernel: what it says and does comes back as the SDK driver's events", async () => {
  const k = open([{ content: [{ type: "thinking", thinking: "" }, { type: "text", text: "好 我去弄" }, { type: "tool_use", id: "t1", name: "hand_off", input: { q: "天气" } }] }], { tools: [tool("hand_off", "递过去了")] });
  await k.say("查天气");
  assert.deepEqual(k.events.map((e) => e.type), ["say-part", "say", "act", "result", "turn-end"], "the words as they stream, then as a whole (step 2a)");
  assert.deepEqual(k.events[2], { type: "act", tool: "hand_off", input: { q: "天气" }, id: "t1" });
  assert.deepEqual(k.events[3], { type: "result", tool: "t1", text: "递过去了", isError: false });
});

test("fast kernel: recall is called and the turn goes on with its result (and the memory that came in meanwhile)", async () => {
  const seen: unknown[] = [];
  const k = open([RECALL("r1"), TEXT("PS5 呀")], { tools: [tool("recall", "买过 PS5", seen)], afterTool: () => "<记忆>新的一条</记忆>" });
  await k.say("我买的游戏机叫啥");
  assert.equal(k.calls.length, 2);
  assert.deepEqual(seen, [{ q: "x" }]);
  const last = msgs(k.calls[1]!).at(-1)!;
  assert.equal(last.content[0]!.type, "tool_result");
  assert.match(JSON.stringify(last.content[0]!.content), /买过 PS5[\s\S]*新的一条/);
  assert.equal(legal(msgs(k.calls[1]!)), null);
});

test("fast kernel: after hand_off or end_call the turn ends at once; the result goes in front of the next line", async () => {
  const k = open([HAND("h1"), TEXT("嗯")], { tools: [tool("hand_off", "递过去了")] });
  await k.say("查天气");
  assert.equal(k.calls.length, 1, "no second call after hand_off");
  await k.say("好了吗");
  const last = msgs(k.calls[1]!).at(-1)!;
  assert.deepEqual(last.content.map((b) => b.type), ["tool_result", "text"]);
  assert.equal(legal(msgs(k.calls[1]!)), null);
});

// ---- whatever goes wrong, the turn is rolled back whole (review0099a 1, 2 and the two users in a row) ----

/** hand_off in the first line, then `bad` for the second; the third line's request must be legal and carry hand_off's result */
/** carried: the failed turn's line comes again in front of the next one (not after a refusal: it would be refused again) */
async function afterHandOff(bad: Reply[], o: Opts = {}, carried = true) {
  const k = open([HAND("h1"), ...bad, TEXT("在")], { tools: [tool("hand_off", "递过去了"), tool("recall", "记得")], ...o });
  await k.say("查天气");
  await k.say("好了吗");
  const second = end(k.events);
  await k.say("还在吗");
  const third = msgs(k.calls.at(-1)!);
  assert.equal(legal(third), null, JSON.stringify(third.map((m) => [m.role, m.content.map((b) => b.type)])));
  assert.deepEqual(third.map((m) => m.role), ["user", "assistant", "user"], "the bad turn left nothing behind");
  assert.deepEqual(third[2]!.content.map((b) => b.type), carried ? ["tool_result", "text", "text"] : ["tool_result", "text"], "hand_off's result is put back in front of the next line");
  assert.deepEqual(third[2]!.content.slice(1).map((b) => b.text), carried ? ["好了吗", "还在吗"] : ["还在吗"], carried ? "his failed line is not lost" : "a refused line is not sent again");
  return second;
}

test("fast kernel: a refusal after hand_off is rolled back; the next line is legal and carries hand_off's result", async () => {
  const e = await afterHandOff([REFUSED], {}, false);
  assert.equal(e.ok, false);
  assert.equal(e.refused, "unknown");
});

test("fast kernel: an empty reply after hand_off is rolled back the same way (it says nothing, the turn is not failed)", async () => {
  const e = await afterHandOff([EMPTY]);
  assert.equal(e.ok, true);
});

test("fast kernel: recall, then a refusal on the second call: the whole turn goes, recall's round trip with it", async () => {
  const e = await afterHandOff([RECALL("r1"), REFUSED], {}, false);
  assert.equal(e.ok, false);
});

test("fast kernel: recall, then an empty second call: the whole turn goes", async () => {
  await afterHandOff([RECALL("r1"), EMPTY]);
});

test("fast kernel: the API throwing is rolled back (no two user messages in a row next time)", async () => {
  const e = await afterHandOff([{ throws: Object.assign(new Error("overloaded"), { status: 529 }) }]);
  assert.equal(e.ok, false);
});

test("fast kernel: afterTool throwing is rolled back (no tool_use left without its result)", async () => {
  let n = 0;
  const e = await afterHandOff([RECALL("r1")], { afterTool: () => { n += 1; if (n === 2) throw new Error("hook broke"); return undefined; } });
  assert.equal(e.ok, false);
});

test("fast kernel: beforeTool throwing is rolled back", async () => {
  let n = 0;
  const e = await afterHandOff([RECALL("r1")], { beforeTool: () => { n += 1; if (n === 2) throw new Error("guard broke"); return undefined; } });
  assert.equal(e.ok, false);
});

test("fast kernel: the say or act handler throwing is rolled back", async () => {
  for (const kind of ["say", "act"] as const) {
    let armed = false;
    const k = open([HAND("h1"), { content: [{ type: "text", text: "嗯" }, { type: "tool_use", id: "r1", name: "recall", input: { q: "x" } }] }, TEXT("在")], {
      tools: [tool("hand_off", "递过去了"), tool("recall", "记得")],
      onEvent: (ev) => { if (armed && ev.type === kind) { armed = false; throw new Error(`${kind} handler broke`); } },
    });
    await k.say("查天气");
    armed = true;
    await k.say("好了吗");
    assert.equal(end(k.events).ok, false, kind);
    await k.say("还在吗");
    const third = msgs(k.calls.at(-1)!);
    assert.equal(legal(third), null, kind);
    assert.deepEqual(third.map((m) => m.role), ["user", "assistant", "user"], kind);
  }
});

test("fast kernel: stop max_tokens with a tool_use does not run the tool (its input may be cut) and is rolled back", async () => {
  const seen: unknown[] = [];
  const k = open([{ content: [{ type: "tool_use", id: "r1", name: "recall", input: { q: "x" } }], stop: "max_tokens" }, TEXT("在")], { tools: [tool("recall", "记得", seen)] });
  await k.say("记得吗");
  assert.deepEqual(seen, []);
  assert.equal(end(k.events).ok, false);
  await k.say("还在吗");
  assert.equal(legal(msgs(k.calls.at(-1)!)), null);
});

// ---- close and interrupt stop the session (review0099a 3) ----

test("fast kernel: closed while a tool runs — no further call, no event after the close", async () => {
  let release: () => void = () => {};
  const k = open([RECALL("r1"), TEXT("不该有这一次")], { tools: [tool("recall", () => new Promise<string>((r) => { release = () => r("记得"); }))] });
  k.session.send("记得吗");
  await new Promise((r) => setImmediate(r));
  const before = k.calls.length;
  const seen = k.events.length;
  await k.session.close();
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(k.calls.length - before, 0, "no call after close");
  assert.equal(k.events.length, seen, "no event after close");
  k.session.send("还在吗");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(k.calls.length - before, 0, "a closed session takes no more lines");
});

test("fast kernel: interrupted while a tool runs — no further call, the turn ends failed, the next line is legal", async () => {
  let release: () => void = () => {};
  const k = open([RECALL("r1"), TEXT("不该有这一次"), TEXT("在")], { tools: [tool("recall", () => new Promise<string>((r) => { release = () => r("记得"); }))] });
  const first = waitEnds(k.events, 1);
  k.session.send("记得吗");
  await new Promise((r) => setImmediate(r));
  await k.session.interrupt();
  release();
  await first;
  assert.equal(end(k.events).ok, false);
  assert.equal(end(k.events).error, "interrupted");
  assert.equal(k.calls.length, 1, "no call after the interrupt");
  k.calls.length = 0;
  await k.say("还在吗");
  assert.equal(legal(msgs(k.calls.at(-1)!)), null);
  assert.equal(end(k.events).ok, true, "the session goes on after an interrupt");
});

test("fast kernel: interrupted mid-stream — failed, and the tokens the cut call already took are counted", async () => {
  let release: () => void = () => {};
  const hold = new Promise<void>((r) => { release = r; });
  const k = open([{ content: [{ type: "text", text: "说到一半" }], hold, usage: { input_tokens: 40, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 0, output_tokens: 9 } }]);
  const p = waitEnds(k.events, 1);
  k.session.send("喂");
  await new Promise((r) => setTimeout(r, 5));
  await k.session.interrupt();
  release();
  await p;
  const e = end(k.events);
  assert.equal(e.ok, false);
  assert.equal(e.error, "interrupted");
  assert.deepEqual(e.total, { calls: 1, input: 40, cacheRead: 200_000, cacheWrite: 0, output: 1 }, "message_start's usage counts");
  assert.ok(!k.events.some((x) => x.type === "say"), "nothing said");
});

// ---- the rest ----

test("fast kernel: the turn's usage is summed over its calls; the first call and the first word's time are reported", async () => {
  const k = open([
    { content: [{ type: "tool_use", id: "r1", name: "recall", input: { q: "a" } }], usage: { input_tokens: 100, cache_read_input_tokens: 170_000, cache_creation_input_tokens: 2000, output_tokens: 20 } },
    { content: [{ type: "text", text: "记得" }], usage: { input_tokens: 50, cache_read_input_tokens: 172_000, cache_creation_input_tokens: 300, output_tokens: 8 } },
  ], { tools: [tool("recall", "x")] });
  await k.say("记得吗");
  const e = end(k.events);
  assert.equal(e.ok, true);
  assert.deepEqual(e.total, { calls: 2, input: 150, cacheRead: 342_000, cacheWrite: 2300, output: 28 });
  assert.deepEqual(e.first, { input: 100, cacheRead: 170_000, cacheWrite: 2000 });
  assert.equal(e.usage.contextTokens, 50 + 172_000 + 300);
  assert.deepEqual(e.timing, { firstTextMs: 1000, firstBlockMs: 300, ms: 1000 });
});

test("fast kernel: each call is a log line with its own usage and timing (plan ①, test (f))", async () => {
  const k = open([
    { content: [{ type: "tool_use", id: "r1", name: "recall", input: { q: "a" } }], usage: { input_tokens: 100, cache_read_input_tokens: 170_000, cache_creation_input_tokens: 2000, output_tokens: 20 } },
    { content: [{ type: "text", text: "记得" }], usage: { input_tokens: 50, cache_read_input_tokens: 172_000, cache_creation_input_tokens: 300, output_tokens: 8 } },
  ], { tools: [tool("recall", "x")] });
  await k.say("记得吗");
  const calls = k.logs.filter(([m]) => m === "fast call").map(([, f]) => f);
  assert.equal(calls.length, 2);
  assert.deepEqual({ ...calls[0], ms: undefined }, { n: 1, model: "claude-haiku-5-5", input: 100, cacheRead: 170_000, cacheWrite: 2000, output: 20, stop: "tool_use", ms: undefined, startMs: 300 }, "startMs: when the reply started (step 11)");
  assert.equal(calls[1]!.firstTextMs, 700);
  assert.equal(calls[1]!.stop, "end_turn");
  assert.ok(!JSON.stringify(k.logs).includes("k-test"), "the key is never logged");
});

test("fast kernel: the last call a turn may make is asked to speak (tool_choice none), so the line is never silent", async () => {
  const k = open([RECALL("r1"), RECALL("r2"), TEXT("想起来了")], { tools: [tool("recall", "x")] });
  await k.say("记得吗");
  assert.equal(k.calls.length, 3);
  assert.equal(k.calls[0]!.tool_choice, undefined);
  assert.equal(k.calls[1]!.tool_choice, undefined);
  assert.deepEqual(k.calls[2]!.tool_choice, { type: "none" });
  assert.deepEqual(k.events.filter((e) => e.type === "say"), [{ type: "say", text: "想起来了" }]);
});

test("fast kernel: thinking off is disabled on Haiku and Sonnet 5, between_tools only on Sonnet 5.5; adaptive is adaptive", () => {
  assert.deepEqual(thinkingFor("claude-haiku-5-5", "off"), { type: "disabled" });
  assert.deepEqual(thinkingFor("claude-sonnet-5-5", "off"), { type: "between_tools" });
  assert.deepEqual(thinkingFor("claude-sonnet-5", "off"), { type: "disabled" });
  assert.deepEqual(thinkingFor("claude-haiku-5-5", "adaptive"), { type: "adaptive" });
  assert.deepEqual(thinkingFor("claude-sonnet-5-5", "adaptive"), { type: "adaptive" });
});

test("fast kernel: the request carries the model, the thinking setting and the tools as JSON schema", async () => {
  const k = open([TEXT("嗯")], { tools: [tool("recall", "x")], model: "claude-sonnet-5-5" });
  await k.say("喂");
  const c = k.calls[0]!;
  assert.equal(c.model, "claude-sonnet-5-5");
  assert.deepEqual(c.thinking, { type: "between_tools" });
  const tools = c.tools as Array<{ name: string; input_schema: Record<string, unknown> & { type: string; properties: Record<string, unknown> } }>;
  assert.equal(tools[0]!.name, "recall");
  assert.equal(tools[0]!.input_schema.type, "object");
  assert.ok(tools[0]!.input_schema.properties.q);
  assert.equal(tools[0]!.input_schema.$schema, undefined);
});

test("fast kernel: the key is read at each turn, never kept on the session (inspect shows none)", async () => {
  let key: string | null = null;
  const k = open([TEXT("嗯"), TEXT("在")], { key: () => key });
  await k.say("喂");
  assert.equal(end(k.events).error, "no-key");
  assert.equal(k.calls.length, 0);
  key = "k-secret-1";
  await k.say("喂");
  assert.equal(end(k.events).ok, true);
  // the real SDK client is given the key as a function: nothing on it shows the key (review0099a: util.inspect)
  assert.ok(!inspect(defaultClient(() => "k-secret-2"), { depth: 12, showHidden: true }).includes("k-secret-2"));
});

/** A local stand-in for the Messages API that streams one short reply, and the key each request came with */
async function localApi(): Promise<{ url: string; keys: string[]; close: () => void }> {
  const keys: string[] = [];
  const server = createServer((req, res) => {
    keys.push(String(req.headers["x-api-key"] ?? req.headers.authorization ?? ""));
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const ev = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`);
      ev("message_start", { message: { id: "m1", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "喂" } });
      ev("content_block_stop", { index: 0 });
      ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } });
      ev("message_stop", {});
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { url: ["http", "://127.0.0.1:", port].join(""), keys, close: () => server.close() };
}

test("fast kernel: a session on the real SDK (against a local stand-in) answers, and inspect of it shows no key", async () => {
  const api = await localApi();
  try {
    const events: KernelEvent[] = [];
    const driver = new FastDriver({ apiKey: () => "k-secret-3", thinking: () => "off", baseURL: api.url });
    const session = driver.open({ id: "speech", model: "claude-haiku-5-5", systemAppend: "P", cwd: "/", permissionMode: "default", tools: [], builtinTools: [], hooks: { afterTool: () => undefined, beforeTool: () => undefined }, onEvent: (e) => { events.push(e); } });
    session.send("喂");
    await waitEnds(events, 1);
    assert.equal(end(events).ok, true, JSON.stringify(end(events)));
    assert.deepEqual(events.filter((e) => e.type === "say"), [{ type: "say", text: "喂" }]);
    assert.ok(api.keys.some((k) => k.includes("k-secret-3")), "the key reached the API");
    assert.ok(!inspect(session, { depth: 12, showHidden: true }).includes("k-secret-3"), "nothing on the session shows the key");
    assert.ok(!JSON.stringify(events).includes("k-secret-3"));
  } finally { api.close(); }
});

// ---- review0099a round 2 ----

test("fast kernel: the key or the client throwing still ends the turn (failed), and the session goes on", async () => {
  let n = 0;
  const k = open([TEXT("在")], { key: () => { n += 1; if (n === 1) throw new Error("keychain locked"); return "k-test"; } });
  await k.say("喂");
  assert.equal(end(k.events).ok, false);
  await k.say("还在吗");
  assert.equal(end(k.events).ok, true);
  const c = open([], { makeClient: () => { throw new Error("no client"); } });
  await c.say("喂");
  assert.equal(end(c.events).ok, false);
});

test("fast kernel: a successful turn whose turn-end handler throws is not rolled back and ends once", async () => {
  let armed = true;
  const k = open([TEXT("喂"), TEXT("在")], { onEvent: (e) => { if (armed && e.type === "turn-end") { armed = false; throw new Error("handler broke"); } } });
  k.session.send("一");
  await waitEnds(k.events, 1);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ends(k.events).length, 1, "one turn-end");
  assert.equal(end(k.events).ok, true);
  await k.say("二");
  assert.deepEqual(msgs(k.calls.at(-1)!).map((m) => m.role), ["user", "assistant", "user"], "the first turn stayed in the history");
});

test("fast kernel: work already handed off in a rolled-back turn is said in front of the next line (so it is not handed off twice)", async () => {
  const seen: unknown[] = [];
  const k = open([
    { content: [{ type: "tool_use", id: "r1", name: "recall", input: { q: "x" } }, { type: "tool_use", id: "h1", name: "hand_off", input: { q: "查天气" } }] },
    { throws: Object.assign(new Error("overloaded"), { status: 529 }) },
    TEXT("在"),
  ], {
    tools: [tool("hand_off", "递过去了", seen), tool("recall", "记得")],
    rolledBack: (done) => done.filter((d) => d.name === "hand_off").map((d) => `（刚才已经递出去：${JSON.stringify(d.input)}）`).join("") || undefined,
  });
  await k.say("查天气 顺便看看记不记得");
  assert.equal(end(k.events).ok, false);
  assert.equal(seen.length, 1, "hand_off really ran once");
  await k.say("好了吗");
  const last = msgs(k.calls.at(-1)!).at(-1)!;
  assert.equal(legal(msgs(k.calls.at(-1)!)), null);
  assert.deepEqual(last.content.map((b) => b.text), ["查天气 顺便看看记不记得", "（刚才已经递出去：{\"q\":\"查天气\"}）", "好了吗"]);
});

test("fast kernel: a line sent while a turn runs waits for it, then goes as its own turn", async () => {
  const k = open([TEXT("一"), TEXT("二")]);
  const both = waitEnds(k.events, 2);
  k.session.send("a");
  assert.equal(k.session.busy, true);
  k.session.send("b");
  await both;
  assert.equal(k.calls.length, 2);
  assert.deepEqual(msgs(k.calls[1]!).map((m) => m.role), ["user", "assistant", "user"]);
});

// ---- review0099a round 3 ----

const userTexts = (call: Record<string, unknown>) => msgs(call).at(-1)!.content.filter((b) => b.type === "text").map((b) => b.text);

test("fast kernel: a refusal drops only its own new line; lines carried from before stay", async () => {
  const k = open([{ throws: new Error("overloaded") }, REFUSED, TEXT("在")]);
  await k.say("一");
  await k.say("二");
  await k.say("三");
  assert.deepEqual(userTexts(k.calls.at(-1)!), ["一", "三"]);
});

test("fast kernel: what is carried is capped (3 lines, 2000 characters): the oldest go first", async () => {
  const k = open([{ throws: new Error("x") }, { throws: new Error("x") }, { throws: new Error("x") }, { throws: new Error("x") }, TEXT("在")]);
  for (const t of ["一", "二", "三", "四"]) await k.say(t);
  await k.say("五");
  assert.deepEqual(userTexts(k.calls.at(-1)!), ["二", "三", "四", "五"], "three carried, then the new line");
  const long = open([{ throws: new Error("x") }, { throws: new Error("x") }, TEXT("在")]);
  await long.say("长".repeat(1500));
  await long.say("短".repeat(800));
  await long.say("新");
  assert.deepEqual(userTexts(long.calls.at(-1)!).map((t) => String(t).length), [800, 1], "over 2000 characters: the oldest is dropped");
});

test("fast kernel: rolledBack is given only the tools whose handler ran, each with isError", async () => {
  const given: unknown[] = [];
  const k = open([
    { content: [
      { type: "tool_use", id: "r1", name: "recall", input: { q: "x" } },
      { type: "tool_use", id: "b1", name: "broken", input: { q: "y" } },
      { type: "tool_use", id: "h1", name: "hand_off", input: { q: "天气" } },
      { type: "tool_use", id: "h2", name: "hand_off", input: {} },
    ] },
    { throws: new Error("overloaded") },
  ], {
    tools: [tool("recall", "记得"), tool("broken", () => Promise.reject(new Error("broke"))), tool("hand_off", "递过去了")],
    beforeTool: (t) => (t === "hand_off" ? "not allowed" : undefined),
    rolledBack: (done) => { given.push(...done); return undefined; },
  });
  await k.say("喂");
  assert.deepEqual(given, [
    { name: "recall", input: { q: "x" }, result: "记得", isError: false },
    { name: "broken", input: { q: "y" }, result: "broke", isError: true },
  ], "refused by the hook (h1) and invalid input (h2) never ran: not given");
});

test("fast kernel: rolledBack throwing still ends the turn, and his line is still carried", async () => {
  const k = open([
    { content: [{ type: "tool_use", id: "r1", name: "recall", input: { q: "x" } }] },
    { throws: new Error("overloaded") },
    TEXT("在"),
  ], { tools: [tool("recall", "记得")], rolledBack: () => { throw new Error("note broke"); } });
  await k.say("一");
  assert.equal(end(k.events).ok, false);
  await k.say("二");
  assert.deepEqual(userTexts(k.calls.at(-1)!), ["一", "二"]);
});

// ---- step 2a: the words as they come ----

test("fast kernel: each piece of text is reported as it streams (say-part), and the whole text once at the end (say)", async () => {
  const k = open([{ content: [{ type: "text", text: "好 我|去查 查完|告诉你" }] }]);
  await k.say("查天气");
  assert.deepEqual(k.events.filter((e) => e.type === "say-part").map((e) => (e as { text: string }).text), ["好 我", "去查 查完", "告诉你"]);
  assert.deepEqual(k.events.filter((e) => e.type === "say"), [{ type: "say", text: "好 我去查 查完告诉你" }]);
  const firstPart = k.events.findIndex((e) => e.type === "say-part");
  assert.ok(firstPart < k.events.findIndex((e) => e.type === "say"), "the pieces come before the whole");
});

// ---- #0099 step 3: the opening experience in the system prompt, and a warm-up that writes the cache before the first line ----

function withCreate(replies: Reply[], clock: { t: number }) {
  const s = scripted(replies, clock);
  const creates: Array<Record<string, unknown>> = [];
  const client = {
    messages: {
      stream: (s.client.messages.stream as (...a: unknown[]) => unknown).bind(s.client.messages),
      create: async (body: unknown) => {
        creates.push(JSON.parse(JSON.stringify(body)) as Record<string, unknown>);
        return { id: "w", type: "message", role: "assistant", model: "x", content: [], stop_reason: "max_tokens", stop_sequence: null, usage: { input_tokens: 3, cache_read_input_tokens: 84_000, cache_creation_input_tokens: 150_000, output_tokens: 0 } };
      },
    },
  } as unknown as FastClient;
  return { client, calls: s.calls, creates };
}

function openTail(replies: Reply[], o: { key?: () => string | null; model?: string } = {}) {
  const clock = { t: 0 };
  const { client, calls, creates } = withCreate(replies, clock);
  const events: KernelEvent[] = [];
  const driver = new FastDriver({ apiKey: o.key ?? (() => "k-test"), thinking: () => "off", noFollowUp: ["hand_off", "end_call"], client: () => client, now: () => clock.t });
  let done: () => void = () => {};
  const session = driver.open({
    id: "speech", model: o.model ?? "claude-sonnet-5-5", systemAppend: "PREFIX", systemTail: "ROLE AND WHAT HAPPENED", cwd: "/", permissionMode: "default",
    tools: [tool("recall", "r")], builtinTools: [], hooks: { afterTool: () => undefined, beforeTool: () => undefined },
    onEvent: (ev) => { events.push(ev); if (ev.type === "turn-end") done(); },
  });
  const say = (text: string) => new Promise<void>((res) => { done = res; session.send(text); });
  return { session, say, events, calls, creates };
}

test("fast kernel: a system tail is a second system block with its own cache breakpoint, not part of the first message", async () => {
  const { say, calls } = openTail([{ content: [{ type: "text", text: "在" }] }]);
  await say("喂");
  const system = calls[0]!.system as Array<{ text: string; cache_control?: unknown }>;
  assert.deepEqual(system.map((b) => b.text), ["PREFIX", "ROLE AND WHAT HAPPENED"]);
  assert.ok(system.every((b) => b.cache_control), "both cached on their own");
  const msgs = calls[0]!.messages as Array<{ content: Array<{ text: string }> }>;
  assert.equal(msgs.length, 1);
  assert.deepEqual(msgs[0]!.content.map((b) => b.text), ["喂"]);
});

test("fast kernel: warm() writes the cache with one unstreamed max_tokens 0 request shaped like a turn's, and leaves no history", async () => {
  const { session, say, calls, creates } = openTail([{ content: [{ type: "text", text: "在" }] }]);
  const u = await session.warm!();
  assert.deepEqual(u, { input: 3, cacheRead: 84_000, cacheWrite: 150_000, output: 0 });
  assert.equal(creates.length, 1);
  const w = creates[0]!;
  assert.equal(w.max_tokens, 0);
  assert.equal(w.stream, undefined, "not streamed: max_tokens 0 is refused with stream");
  await say("喂");
  const t = calls[0]!;
  for (const k of ["model", "system", "tools", "thinking"]) assert.deepEqual(w[k], t[k], `${k} the same as the turn's, so the turn reads what warm wrote`);
  assert.equal((t.messages as unknown[]).length, 1, "the warm-up left nothing in the history");
});

test("fast kernel: warm() without a key does nothing", async () => {
  const { session, creates } = openTail([], { key: () => null });
  assert.equal(await session.warm!(), null);
  assert.equal(creates.length, 0);
});


// ---- #0099 step 3: a refusal on the phone is answered again by the fallback model (Haiku), same history, same opening ----

/** spoken: true = count what reached the voice as the phone line does (every say-part counts as handed on) */
function openFallback(replies: Reply[], fallbackModel = "claude-haiku-5-5", spoken = false, tools: ToolDef[] = []) {
  const clock = { t: 0 };
  const { client, calls } = scripted(replies, clock);
  const events: KernelEvent[] = [];
  const logs: Array<[string, Record<string, unknown>]> = [];
  const driver = new FastDriver({ apiKey: () => "k-test", thinking: () => "off", noFollowUp: ["hand_off", "end_call"], client: () => client, now: () => clock.t });
  let done: () => void = () => {};
  let voiced = 0;
  const session = driver.open({
    id: "speech", model: "claude-sonnet-5-5", fallbackModel, fallbackNote: "FALLBACK NOTE", systemAppend: "PREFIX", systemTail: "ROLE", cwd: "/", permissionMode: "default",
    tools, builtinTools: [], log: (msg, fields) => { logs.push([msg, fields]); },
    hooks: { afterTool: () => undefined, beforeTool: () => undefined, ...(spoken ? { spokenCount: () => voiced } : {}) },
    onEvent: (ev) => { events.push(ev); if (ev.type === "say-part") voiced += 1; if (ev.type === "turn-end") done(); },
  });
  const say = (text: string) => new Promise<void>((res) => { done = res; session.send(text); });
  return { say, events, calls, logs };
}

test("fast kernel: a refusal before any word is asked again of the fallback model, with the same system, history and tools", async () => {
  const { say, events, calls, logs } = openFallback([{ content: [], stop: "refusal", category: "frontier_llm" }, TEXT("在呢")]);
  await say("那大概还要多久能弄完");
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.model, "claude-haiku-5-5");
  assert.deepEqual(calls[1]!.thinking, { type: "disabled" }, "rowan 11-21: the phone never thinks, Haiku standing in neither");
  const last = (calls[1]!.messages as Array<{ role: string; content: unknown }>).at(-1)!;
  assert.equal(last.role, "system", "a note for this one call, after the line");
  assert.equal(last.content, "FALLBACK NOTE");
  assert.deepEqual(calls[1]!.system, calls[0]!.system);
  assert.deepEqual((calls[1]!.messages as unknown[]).slice(0, -1), calls[0]!.messages, "the same history, then the one-call note");
  const e = end(events);
  assert.equal(e.ok, true);
  assert.ok(events.some((x) => x.type === "say-part" && x.text === "在呢"));
  const fb = logs.find(([m]) => m === "fast refusal fallback");
  assert.ok(fb, "logged");
  assert.equal(fb![1].category, "frontier_llm");
  assert.equal(fb![1].to, "claude-haiku-5-5");
});

test("fast kernel: the fallback refuses too — the turn fails as a refusal, its category reported", async () => {
  const { say, events } = openFallback([{ content: [], stop: "refusal", category: "frontier_llm" }, { content: [], stop: "refusal", category: "cyber" }]);
  await say("x");
  const e = end(events);
  assert.equal(e.ok, false);
  assert.equal(e.error, "refusal");
  assert.equal(e.refused, "cyber");
});

test("fast kernel: a refusal after words were already said is not asked again (what was said cannot be unsaid)", async () => {
  const { say, events, calls } = openFallback([{ content: [{ type: "text", text: "嗯 这个" }], stop: "refusal", category: "frontier_llm" }]);
  await say("x");
  assert.equal(calls.length, 1);
  assert.equal(end(events).refused, "frontier_llm");
});


test("fast kernel: what decides is whether the phone said anything — words held back unspoken are dropped (say-reset) and the fallback answers", async () => {
  // the line holds a piece this short: nothing reached the voice
  const { say, events, calls } = openFallbackHeld([{ content: [{ type: "text", text: "嗯 这" }], stop: "refusal", category: "frontier_llm" }, TEXT("在呢")]);
  await say("x");
  assert.equal(calls.length, 2, "asked again: nothing reached the voice");
  const kinds = events.map((e) => e.type === "say-part" ? `part:${e.text}` : e.type);
  const reset = kinds.indexOf("say-reset");
  assert.ok(reset > kinds.indexOf("part:嗯 这") && reset < kinds.indexOf("part:在呢"), kinds.join(","));
  assert.equal(end(events).ok, true);
});

test("fast kernel: when this call's words reached the voice, a refusal is not asked again", async () => {
  const { say, events, calls } = openFallback([{ content: [{ type: "text", text: "好的，我这就去看看，" }], stop: "refusal", category: "frontier_llm" }], "claude-haiku-5-5", true);
  await say("x");
  assert.equal(calls.length, 1);
  assert.equal(end(events).refused, "frontier_llm");
});

test("fast kernel (review0099a on c3f3e6da, case 4): said a line and called recall, then the second call is refused before a word — Haiku goes on", async () => {
  const { say, events, calls } = openFallback([
    { content: [{ type: "text", text: "我翻一下记录。" }, { type: "tool_use", id: "r1", name: "recall", input: { q: "x" } }] },
    { content: [], stop: "refusal", category: "frontier_llm" },
    TEXT("找到了，是上周三。"),
  ], "claude-haiku-5-5", true, [tool("recall", "上周三")]);
  await say("x");
  assert.equal(calls.length, 3, "the refused second call is asked again of Haiku");
  assert.equal(calls[2]!.model, "claude-haiku-5-5");
  const parts = events.filter((e) => e.type === "say-part").map((e) => (e as { text: string }).text).join("");
  assert.equal(parts, "我翻一下记录。找到了，是上周三。", "what was said stays said, once; Haiku goes on from there");
  assert.ok(!events.some((e) => e.type === "say-reset"), "nothing to drop: the refused call said nothing");
  assert.equal(end(events).ok, true);
});


/** like openFallback, with the phone line's hook reporting that nothing reached the voice (the piece is held, short of a clause) */
function openFallbackHeld(replies: Reply[]) {
  const clock = { t: 0 };
  const { client, calls } = scripted(replies, clock);
  const events: KernelEvent[] = [];
  const driver = new FastDriver({ apiKey: () => "k-test", thinking: () => "off", noFollowUp: ["hand_off", "end_call"], client: () => client, now: () => clock.t });
  let done: () => void = () => {};
  const session = driver.open({
    id: "speech", model: "claude-sonnet-5-5", fallbackModel: "claude-haiku-5-5", systemAppend: "PREFIX", systemTail: "ROLE", cwd: "/", permissionMode: "default",
    tools: [], builtinTools: [], hooks: { afterTool: () => undefined, beforeTool: () => undefined, spokenCount: () => 0 },
    onEvent: (ev) => { events.push(ev); if (ev.type === "turn-end") done(); },
  });
  const say = (text: string) => new Promise<void>((res) => { done = res; session.send(text); });
  return { say, events, calls };
}


test("fast kernel: the fallback's note is for that call only; the next turn's history has no system message in it", async () => {
  const { say, calls } = openFallback([{ content: [], stop: "refusal", category: "frontier_llm" }, TEXT("在呢"), TEXT("好")]);
  await say("x");
  await say("y");
  const next = calls[2]!.messages as Array<{ role: string }>;
  assert.ok(next.every((m) => m.role !== "system"), JSON.stringify(next.map((m) => m.role)));
});


test("fast kernel: Haiku standing in gets the same tools (hand_off with them); the turn's usage is reported by model", async () => {
  const { say, events, calls } = openFallback([{ content: [], stop: "refusal", category: "frontier_llm", usage: { input_tokens: 4, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 0, output_tokens: 1 } }, TEXT("好，我去查")], "claude-haiku-5-5", false, [tool("hand_off", "ok")]);
  await say("帮我查一下明天会不会下雨");
  assert.deepEqual(calls[1]!.tools, calls[0]!.tools, "hand_off is there for Haiku too");
  assert.ok((calls[1]!.tools as Array<{ name: string }>).some((t) => t.name === "hand_off"));
  const e = end(events);
  const by = Object.fromEntries((e.byModel ?? []).map((x) => [x.model, x.total.cacheRead]));
  assert.deepEqual(by, { "claude-sonnet-5-5": 200_000, "claude-haiku-5-5": 1000 });
});

// #0099 step 10 (review0099a r44): the phone line leans on this — a turn cut mid-stream is not lost: its words go in front
// of the next line, so the line does not write them again
test("fast kernel: a turn interrupted mid-stream is carried — its words go in front of the next line", async () => {
  let release: () => void = () => {};
  const hold = new Promise<void>((r) => { release = r; });
  const k = open([{ content: [{ type: "text", text: "说到一半" }], hold }, TEXT("在")]);
  const p = waitEnds(k.events, 1);
  k.session.send("好伤心哦");
  await new Promise((r) => setTimeout(r, 5));
  await k.session.interrupt();
  release();
  await p;
  await k.say("你快分析吧");
  const last = msgs(k.calls.at(-1)!).at(-1)!;
  const text = last.content.map((b) => String(b.text ?? "")).join("|");
  assert.ok(text.includes("好伤心哦") && text.includes("你快分析吧"), text);
});

// #0099 step 11 (DIAG-1123-call3, rowan 11-23 21:31): the first word took 4 s and the log could not tell sending and
// queueing from reading. Each call now logs when its reply started (message_start) beside its first word
test("fast kernel (step 11): each call logs when the reply started (startMs) beside its first word (firstTextMs)", async () => {
  const k = open([TEXT("在呢")]);
  await k.say("喂");
  const call = k.logs.find(([m]) => m === "fast call")![1];
  assert.equal(call.startMs, 300, "send → message_start");
  assert.equal(call.firstTextMs, 700, "send → first word");
});

// #0157: the token cap cut a reply off. Plain text: the turn is over (ok) and says it was cut, so the phone line drops the unfinished
// sentence; a tool call: nothing is run, a fixed short line is said instead (she is never silent), and the history stays one the API takes.
test("fast kernel (#0157): a reply cut by max_tokens is a finished turn marked truncated", async () => {
  const k = open([{ content: [{ type: "text", text: "好的。我先说到这里然后" }], stop: "max_tokens" }]);
  await k.say("一");
  assert.equal(end(k.events).ok, true);
  assert.equal(end(k.events).error, "truncated");
});

test("fast kernel (#0157): a tool call cut by max_tokens is not run; the fixed line is said and the next request is legal", async () => {
  const seen: unknown[] = [];
  const k = open([
    { content: [{ type: "text", text: "好 我去弄" }, { type: "tool_use", id: "t1", name: "hand_off", input: { q: "天" } }], stop: "max_tokens" },
    TEXT("嗯"),
  ], { tools: [tool("hand_off", "ok", seen)], truncatedLine: "我再想一下。" });
  await k.say("查天气");
  assert.deepEqual(seen, [], "the cut tool call is not run");
  assert.equal(end(k.events).ok, true);
  assert.ok(k.events.some((e) => e.type === "say" && e.text.endsWith("我再想一下。")), JSON.stringify(k.events.filter((e) => e.type === "say")));
  await k.say("二");
  assert.equal(legal(msgs(k.calls[1]!)), null);
});
