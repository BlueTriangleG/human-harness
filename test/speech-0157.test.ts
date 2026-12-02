// #0157 (11-30 real call): her fast-line replies ran long (174 tokens in 12 pieces; 82). Two guards: the fast handbook says to stop
// after one or two sentences and wait, and the phone line's model request has a max_tokens that is a config item.
import { test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { speechDriver } from "../src/speech/line.ts";
import { speechCfg, SPEECH_DEFAULTS } from "../src/config.ts";
import { B } from "../src/lang/index.ts";
import type { FastClient } from "../src/kernel/fast.ts";
import type { KernelEvent, SessionSpec } from "../src/kernel/types.ts";

async function maxTokensSent(cfgSpeech: Record<string, unknown>, fast: boolean): Promise<unknown> {
  const bodies: Array<Record<string, unknown>> = [];
  const message = { id: "m", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: "喂" }], stop_reason: "end_turn", usage: { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } };
  const client = { messages: { stream(body: unknown) {
    bodies.push(JSON.parse(JSON.stringify(body)) as Record<string, unknown>);
    async function* ev() { yield { type: "message_start", message: { ...message, content: [] } }; yield { type: "message_stop" }; }
    return Object.assign(ev(), { finalMessage: async () => message });
  } } } as unknown as FastClient;
  const keyFile = join(mkdtempSync(join(tmpdir(), "hh-0157-")), "key"); writeFileSync(keyFile, "k-test\n");
  const driver = speechDriver(() => speechCfg({ speech: { keyFile, ...cfgSpeech } } as never), () => client, fast);
  let done: () => void = () => {};
  const spec: SessionSpec = {
    id: "speech", model: "claude-haiku-5-5", systemAppend: "P", cwd: "/", permissionMode: "default", tools: [], builtinTools: [],
    hooks: { afterTool: () => undefined, beforeTool: () => undefined },
    onEvent: (e: KernelEvent) => { if (e.type === "turn-end") done(); },
  } as unknown as SessionSpec;
  const s = driver.open(spec);
  await new Promise<void>((res) => { done = res; s.send("hi"); });
  return bodies[0]!.max_tokens;
}

test("speech (#0157): the fast line's request carries speech.fast.maxTokens (300 by default); the full line keeps 4096", async () => {
  assert.equal(SPEECH_DEFAULTS.fast.maxTokens, 300);
  assert.equal(await maxTokensSent({ fast: { maxTokens: 77 } }, true), 77);
  assert.equal(await maxTokensSent({}, true), 300);
  assert.equal(await maxTokensSent({ fast: { maxTokens: 77 } }, false), 4096);
});

test("speech (#0157): the fast handbook tells her to say one or two sentences and stop to wait for him", () => {
  assert.match(B.speech.fast.manual, /说完就停下等他接|stop and wait/);
});
