// 中文收尾规则（src/voice/turn_rule.py，#0099 第 5 步）的 Python 单测：用这台机器的 python3 跑，只用标准库
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

test("voice turn rule (python): a line ending in 嗯 / 首先 / 就是 / 那个 / 的时候 / 只能 / 我感觉 / 是个 or a comma is not done; one that ends in 啊, in 一下, a lone 嗯, a question mark is", () => {
  const file = join(dirname(fileURLToPath(import.meta.url)), "voice_turn_rule_test.py");
  const r = spawnSync("python3", [file], { encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /OK/);
});
