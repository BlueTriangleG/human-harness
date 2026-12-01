// 配音编话的判定（src/voice/overrun.py，#0110）的 Python 单测：用这台机器的 python3 跑，只用标准库
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

test("voice overrun (python): Fish's made-up talk in the two kept recordings is cut at the pause before it; audio within the words is not judged", () => {
  const file = join(dirname(fileURLToPath(import.meta.url)), "voice_overrun_test.py");
  const r = spawnSync("python3", [file], { encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /OK/);
});
