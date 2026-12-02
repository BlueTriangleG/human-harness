// The voice worker as a Pipecat pipeline (#0099 step 5, rowan 11-21「能用 Pipecat 开源的流程就用它开源的」): the real worker
// script on the voice python, with Pipecat's own VAD, user turn strategies, interruption and output transport, and fake
// STT / TTS services (no network, no keys). The hhd protocol is the one step 2 made; what is checked here is that the
// pipeline speaks it: a line he says ends in vad start, vad end and stt; a piece to say comes back as audio of that piece
// with tts_first and tts_done; and while it speaks, two words of his stop it (barge), one does not.
// Skipped where the voice python (voice-pipeline's venv with pipecat) is not installed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnWorker, workerConfig } from "../src/voice/worker.ts";
import type { WorkerEvent } from "../src/voice/worker.ts";
import { speechCfg } from "../src/config.ts";
import { forms as formsZh } from "../src/lang/zh/brain.ts";
import { forms as formsEn } from "../src/lang/en/brain.ts";
const B_ZH = { forms: formsZh }, B_EN = { forms: formsEn };

const PY = join(homedir(), ".openclaw/workspace/projects/voice-pipeline/.venv/bin/python");
const skip = existsSync(PY) ? false : "the voice python is not installed here";
const FIX = join(import.meta.dirname, "fixtures/voice");
const F = 640;   // 20 ms of 16 kHz PCM16
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function pcmOf(file: string): Buffer {
  const b = readFileSync(file);
  for (let off = 12; off < b.length;) {
    const id = b.toString("ascii", off, off + 4), n = b.readUInt32LE(off + 4);
    if (id === "data") return b.subarray(off + 8, off + 8 + n);
    off += 8 + n;
  }
  throw new Error("no data chunk");
}

function call(fake: Record<string, unknown>, extra: Record<string, unknown> = {}, o: { logWords?: boolean } = {}) {
  const events: Array<WorkerEvent & { at: number }> = [];
  const logs: string[] = [];
  const audio: Array<{ chunk: number; at: number; bytes: number }> = [];
  const show = (_m: string, f?: { text?: string }) => { if (f?.text) logs.push(f.text); if (process.env.VOICE_TEST_LOG && f?.text && (process.env.VOICE_TEST_LOG === "all" || /should_trigger|Bot (started|stopped)|broadcasting interruption|User started/.test(f.text))) console.error(Date.now(), f.text.trim().slice(-170)); };
  const log = { info: show, warn: show };
  // logWords: these tests read the worker's own lines (its stderr is only counted in the log otherwise)
  const w = spawnWorker({ python: PY, config: { ...workerConfig(speechCfg({} as never).voice), fake, ...extra }, log, readyMs: 60_000, logWords: o.logWords ?? true });
  w.onEvent((e) => events.push({ ...e, at: Date.now() }));
  w.onAudio((chunk, pcm) => audio.push({ chunk, at: Date.now(), bytes: pcm.length }));
  // the microphone: 20 ms frames on a clock, silence when nothing is queued
  const queue: Buffer[] = [];
  let on = true;
  let micFrames = 0;   // 20 ms frames sent so far: the worker's microphone clock (#0135 echo_ref is placed on it)
  const mic = (async () => {
    const t0 = Date.now();
    for (let n = 1; on; n++) {
      w.audio(queue.shift() ?? Buffer.alloc(F));
      micFrames = n;
      const due = t0 + n * 20 - Date.now();
      if (due > 0) await sleep(due);
    }
  })();
  const speak = (file: string) => { const p = pcmOf(file); for (let o = 0; o + F <= p.length; o += F) queue.push(p.subarray(o, o + F)); };
  const until = async (ok: () => boolean, ms: number) => { for (const end = Date.now() + ms; Date.now() < end && !ok();) await sleep(20); return ok(); };
  const stop = async () => { on = false; await mic; await w.close(); };
  return { w, events, audio, speak, until, stop, logs, micMs: () => micFrames * 20 };
}

test("voice worker (Pipecat): a line he says comes back as vad start, vad end and the transcript", { skip, timeout: 90_000 }, async (tc) => {
  const c = call({ stt: [{ final: "喂你在干嘛呢" }] });
  try {
    await c.w.ready;
    await sleep(500);
    c.speak(join(FIX, "hello-zh.wav"));
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "stt"), 15_000), JSON.stringify(c.events));
    const kinds = c.events.filter((e) => e.ev === "vad" || e.ev === "stt").map((e) => (e.ev === "vad" ? `vad:${e.state}` : "stt"));
    assert.deepEqual(kinds, ["vad:start", "vad:end", "stt"]);
    // his last sound → his turn judged over: at least the VAD's silence (0.2 s) and the wait after it (0.3 s), well under the 2 s cap
    const end = c.events.find((e) => e.ev === "vad" && e.state === "end") as { stopMs?: number };
    assert.ok(end.stopMs !== undefined && end.stopMs >= 450 && end.stopMs < 2_500, JSON.stringify(end));
    tc.diagnostic(`measured: vad end stopMs=${end.stopMs}`);
    const stt = c.events.find((e) => e.ev === "stt") as Extract<WorkerEvent, { ev: "stt" }>;
    assert.equal(stt.text, "喂你在干嘛呢");
    assert.equal(stt.final, true);
  } finally { await c.stop(); }
});

test("voice worker (Pipecat): a piece to say comes back as audio of that piece, tts_first first and tts_done last", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [], ttsMs: 600 });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 7, text: "在呢" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 10_000), JSON.stringify(c.events));
    assert.ok(c.audio.length > 0 && c.audio.every((a) => a.chunk === 7), "every frame is piece 7's");
    const first = c.events.find((e) => e.ev === "tts_first")!, done = c.events.find((e) => e.ev === "tts_done")!;
    assert.equal((first as { chunk: number }).chunk, 7);
    assert.equal((done as { chunk: number }).chunk, 7);
    assert.ok(first.at <= c.audio[0]!.at + 50 && done.at >= c.audio.at(-1)!.at - 50, "first before the audio, done after it");
  } finally { await c.stop(); }
});

// 11-25: the voice service fails on a turn (fake.ttsFail, the way FishStream fails: an error, the stop, no audio): the worker
// says so (error tts) and still ends the turn (tts_done), so hhd does not wait on it; the next turn is voiced
test("voice worker (Pipecat): a turn the voice fails on ends with error tts and tts_done, nothing voiced; the next is voiced", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [], ttsMs: 600, ttsFail: 1 });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "在呢" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 10_000), JSON.stringify(c.events));
    assert.ok(c.events.some((e) => e.ev === "error" && e.code === "tts"), JSON.stringify(c.events));
    assert.equal((c.events.find((e) => e.ev === "tts_done") as { chunk: number }).chunk, 1);
    assert.equal(c.audio.length, 0, "nothing voiced");
    c.w.send({ op: "say", chunk: 2, text: "我这边刚才没出声，你再说一遍？" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.audio.some((a) => a.chunk === 2) && c.events.filter((e) => e.ev === "tts_done").length >= 2, 10_000), JSON.stringify(c.events));
    assert.equal(c.events.filter((e) => e.ev === "error" && e.code === "tts").length, 1, "only the failed turn");
  } finally { await c.stop(); }
});

test("voice worker (Pipecat): while it speaks, two words of his stop it (barge) and its audio stops at once, though the voice takes 0.7 s to pass the interruption on (Fish reconnects); one word does not", { skip, timeout: 90_000 }, async (tc) => {
  const c = call({ stt: [{ interim: "嗯", final: "嗯" }, { interim: "等一下", final: "等一下我还没说完" }], ttsMs: 8_000, interruptMs: 700 });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "从前有座山，山里有座庙，庙里有个老和尚" });
    assert.ok(await c.until(() => c.audio.length > 0, 10_000), "it speaks");
    await sleep(500);
    c.speak(join(FIX, "one-zh.wav"));   // one stretch of voice the VAD hears (a lone 「嗯」 is too short for it); the fake hears one word, 「嗯」
    await sleep(2_500);
    assert.ok(!c.events.some((e) => e.ev === "barge"), `one word does not stop it: ${JSON.stringify(c.events.map((e) => [e.ev, (e as { state?: string }).state ?? "", e.at - c.events[0]!.at]))}`);
    assert.ok(c.audio.at(-1)!.at > Date.now() - 300, "still speaking");
    const heardAt = Date.now();
    c.speak(join(FIX, "cut-in-zh.wav"));   // 「等一下」: two words and more
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "barge"), 5_000), JSON.stringify(c.events.map((e) => e.ev)));
    const barge = c.events.find((e) => e.ev === "barge")!;
    await sleep(600);
    const after = c.audio.filter((a) => a.at > barge.at + 150);
    assert.equal(after.length, 0, `audio stopped at the barge (${after.length} frames after it)`);
    assert.ok(barge.at - heardAt < 2_000, `stopped ${barge.at - heardAt} ms after he began`);
    const hush = (barge as { hushMs?: number }).hushMs;   // the VAD hearing him → her audio hushed
    assert.ok(hush !== undefined && hush > 0 && hush < 2_000, JSON.stringify(barge));
    tc.diagnostic(`measured: barge hushMs=${hush}`);
  } finally { await c.stop(); }
});

// #0142: gavin 11-29, the call was cut by 「Hello」 and 「OK OK」 — a back-channel is not a barge-in, and four words are the default
test("voice worker (Pipecat, #0142): while it speaks, 「Hello」 and 「OK OK」 from him do not stop it; a real cut-in of four words does", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ interim: "Hello", final: "Hello" }, { interim: "OK OK", final: "OK OK" }, { interim: "不是这个我要", final: "不是这个我要的不是这个" }], ttsMs: 12_000 });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "从前有座山，山里有座庙，庙里有个老和尚" });
    assert.ok(await c.until(() => c.audio.length > 0, 10_000), "it speaks");
    await sleep(500);
    for (const n of [1, 2]) {
      c.speak(join(FIX, "one-zh.wav"));
      await sleep(2_500);
      assert.ok(!c.events.some((e) => e.ev === "barge"), `back-channel #${n} does not stop it: ${JSON.stringify(c.events.map((e) => e.ev))}`);
    }
    assert.ok(c.audio.at(-1)!.at > Date.now() - 300, "still speaking");
    c.speak(join(FIX, "cut-in-zh.wav"));
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "barge"), 5_000), JSON.stringify(c.events.map((e) => e.ev)));
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, #0142): even with the threshold at two, a stretch made only of back-channel words (嗯嗯好的行) is no barge-in, while 「等一下我还没说完」 is", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ interim: "嗯嗯，好的好的，行", final: "嗯嗯，好的好的，行。" }, { interim: "等一下我还没说完", final: "等一下我还没说完" }], ttsMs: 12_000 }, { bargeWords: 2 });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "从前有座山，山里有座庙，庙里有个老和尚" });
    assert.ok(await c.until(() => c.audio.length > 0, 10_000), "it speaks");
    await sleep(500);
    c.speak(join(FIX, "one-zh.wav"));
    await sleep(2_500);
    assert.ok(!c.events.some((e) => e.ev === "barge"), `no barge: ${JSON.stringify(c.events.map((e) => e.ev))}`);
    c.speak(join(FIX, "cut-in-zh.wav"));
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "barge"), 5_000), JSON.stringify(c.events.map((e) => e.ev)));
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, #0159): on a phone call, before he has said anything, a back-channel answer (「嗯嗯，好的好的，行」, the 「喂」 kind) while her greeting plays is his line, not thrown away", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ interim: "嗯嗯，好的好的，行", final: "嗯嗯，好的好的，行。" }, { interim: "嗯嗯，好的好的，行", final: "嗯嗯，好的好的，行。" }], ttsMs: 14_000 }, PHONE);
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "从前有座山，山里有座庙，庙里有个老和尚" });
    assert.ok(await c.until(() => c.audio.length > 0, 10_000), "it speaks");
    await sleep(500);
    c.speak(join(FIX, "one-zh.wav"));
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "stt"), 8_000), `his first line reaches hhd: ${JSON.stringify(c.events.map((e) => e.ev))}`);
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, #0159): a transcript the barge-in threshold swallows is logged with the rule and the counts, not the words", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ interim: "嗯嗯，好的好的，行", final: "嗯嗯，好的好的，行。" }], ttsMs: 12_000 }, { bargeWords: 2 });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "从前有座山，山里有座庙，庙里有个老和尚" });
    assert.ok(await c.until(() => c.audio.length > 0, 10_000), "it speaks");
    await sleep(500);
    c.speak(join(FIX, "one-zh.wav"));
    assert.ok(await c.until(() => c.logs.some((l) => /swallowed: rule=backchannel words=\d+ chars=\d+ need=2/.test(l)), 8_000), c.logs.join("|").slice(-600));
  } finally { await c.stop(); }
});

test("voice worker (#0159): before he has spoken, a back-channel answer or two Chinese characters count as his opening; a one-character echo tail (outside the echo window) does not", { timeout: 20_000 }, () => {
  const code = "import sys, json; sys.path.insert(0, sys.argv[1]); import voice_worker as v; print(json.dumps([v.first_line_counts(t) for t in ['喂', '嗯嗯，好的。', 'Hello', '你好', '我是岚', '山', '的', 'a', '', '。']]))";
  const r = spawnSync(PY, ["-c", code, join(import.meta.dirname, "../src/voice")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [true, true, true, true, true, false, false, false, false, false]);
});

// The list the tests run the worker with (same shape as the packs': "|"-separated, "=" = the whole line only). Their own words, so that
// the comparison with a worker without the rule is about behaviour, not about the packs having no list there
const STOP = "不是|不对|等下|等一下|等等|停|别说了|打住|慢点|wait|stop|=no|hold on".split("|");

test("voice worker (#0175): the packs carry the stop-word lists (Chinese words in the Chinese pack, English in both; 「no」 only as the whole line)", { timeout: 20_000 }, () => {
  const zh = ((B_ZH.forms.speech as { stopWords?: string }).stopWords ?? "").split("|"), en = ((B_EN.forms.speech as { stopWords?: string }).stopWords ?? "").split("|");
  for (const w of ["不是", "不对", "等下", "等等", "停", "别说了", "打住", "慢点", "wait", "stop", "=no", "hold on"]) assert.ok(zh.includes(w), `zh pack: ${w}`);
  for (const w of ["wait", "stop", "=no", "hold on"]) assert.ok(en.includes(w), `en pack: ${w}`);
  assert.ok(!zh.includes("no") && !en.includes("no"), "a bare 「no」 would stop her on 「no problem」");
});

test("voice worker (#0175): which lines are a stop word — the word alone or at the head followed by punctuation / space; not inside another word; 「=」 words only as the whole line; a half-heard end never counts early", { timeout: 20_000 }, () => {
  // on a worker without the rule nothing is a stop word (so this fails on its behaviour there, not on a missing name)
  const code = "import sys, json; sys.path.insert(0, sys.argv[1]); import voice_worker as v; f = getattr(v, 'is_stop_word', lambda *a, **k: False); w = json.loads(sys.argv[2]); print(json.dumps([f(t, w, fin) for t, fin in json.loads(sys.argv[3])]))";
  const run = (lines: Array<[string, boolean]>) => {
    const r = spawnSync(PY, ["-c", code, join(import.meta.dirname, "../src/voice"), JSON.stringify(STOP), JSON.stringify(lines)], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout) as boolean[];
  };
  const yes = ["不是", "不是。", "不是，我是说", "不对", "等下", "等下，", "等一下！", "等等", "停", "停！", "别说了", "打住", "慢点", "慢点，慢点", "Wait", "wait, wait", "Stop.", "stop it", "Hold on", "hold on a second", "No", "No.", "no！", "，不是"];
  assert.deepEqual(run(yes.map((t) => [t, true])), yes.map(() => true), "final lines that stop her");
  const no = [
    "不是很", "不是说", "不对称", "不对劲", "停车", "停下来", "等下班", "等下午", "慢点吃", "等等看",
    "waiting", "wait5", "stopper", "stopping", "no problem", "no way", "no worries", "no no no", "nobody", "now", "hold onto it",
    "嗯", "对", "好", "哦", "嗯嗯，好的", "行", "Hello", "OK OK", "uh", "", "。", "是不是", "我想等下",
  ];
  assert.deepEqual(run(no.map((t) => [t, true])), no.map(() => false), "final lines that only look like one");
  // a line still being heard: the last word may be unfinished (no → no problem, 不是 → 不是很, wait → waiting)
  const early = ["不是", "等下", "停", "wait", "stop", "hold on", "no", "no.", "不是很", "wait5"];
  assert.deepEqual(run(early.map((t) => [t, false])), early.map(() => false), "heard so far, nothing after the word yet");
  const sure = ["不是，", "停！", "wait, ", "stop ", "hold on, ", "不是，我是说"];
  assert.deepEqual(run(sure.map((t) => [t, false])), sure.map(() => true), "a heard stop that is followed by punctuation or space is sure");
  assert.deepEqual(run([["no, ", false], ["no problem", false]]), [false, false], "「=no」 is never early");
});

test("voice worker (Pipecat, #0175): while she speaks, lines that only look like a stop word do not stop her (and are logged as swallowed); a real 「不是，」 (two words, under the threshold) does", { skip, timeout: 150_000 }, async () => {
  const look = [
    { interim: "不是", final: "不是很" }, { interim: "no", final: "no problem" }, { interim: "不对称", final: "不对称" }, { interim: "停车", final: "停车" },
    { interim: "等下班", final: "等下班" }, { interim: "慢点吃", final: "慢点吃" }, { interim: "no way", final: "no way" }, { interim: "no worries", final: "no worries" },
  ];
  const c = call({ stt: [...look, { interim: "不是", final: "不是，" }], ttsMs: 12_000 }, { stopWords: STOP });
  try {
    await c.w.ready;
    // the fake voice talks for about ten seconds: say again every two lines
    for (let n = 1; n <= look.length; n++) {
      if (n % 2 === 1) {
        const chunk = Math.ceil(n / 2);
        c.w.send({ op: "say", chunk, text: "从前有座山，山里有座庙，庙里有个老和尚" });
        assert.ok(await c.until(() => c.audio.some((x) => x.chunk === chunk), 10_000), "it speaks");
        await sleep(500);
      }
      c.speak(join(FIX, "one-zh.wav"));
      await sleep(2_500);
      assert.ok(!c.events.some((e) => e.ev === "barge"), `#${n} (${look[n - 1]!.final}) does not stop her`);
    }
    const count = () => c.logs.filter((l) => /swallowed: rule=/.test(l)).length;
    await c.until(() => count() >= look.length, 4_000);
    const swallowed = count();
    assert.ok(swallowed >= look.length, `every look-alike reached the threshold and was swallowed (${swallowed}): ${c.logs.filter((l) => /swallowed/.test(l)).join("|")}`);
    c.speak(join(FIX, "cut-in-zh.wav"));
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "barge"), 6_000), `「不是，」 stops her: ${JSON.stringify(c.events.map((e) => e.ev))}`);
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, #0159): once he has spoken, the four-character threshold and the back-channel rule are back on a phone call", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ interim: "等一下我还没说完", final: "等一下我还没说完" }, ...Array(4).fill({ interim: "嗯嗯，好的好的，行", final: "嗯嗯，好的好的，行。" })], ttsMs: 12_000 }, PHONE);   // his first line may take two VAD stops: the rest of the script is back-channel
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "从前有座山，山里有座庙，庙里有个老和尚" });
    assert.ok(await c.until(() => c.audio.length > 0, 10_000), "it speaks");
    await sleep(500);
    c.speak(join(FIX, "cut-in-zh.wav"));
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "stt"), 8_000), "his first line reaches hhd");
    await sleep(3_000);
    const barges = c.events.filter((e) => e.ev === "barge").length, lines = c.events.filter((e) => e.ev === "stt").length;
    c.w.send({ op: "say", chunk: 2, text: "从前有座山，山里有座庙，庙里有个老和尚" });
    assert.ok(await c.until(() => c.audio.some((a) => a.chunk === 2), 10_000), "it speaks again");
    await sleep(500);
    c.speak(join(FIX, "one-zh.wav"));
    await sleep(2_500);
    assert.equal(c.events.filter((e) => e.ev === "barge").length, barges, "a back-channel answer no longer stops her");
    assert.equal(c.events.filter((e) => e.ev === "stt").length, lines, "and is not a line for hhd");
    assert.ok(await c.until(() => c.logs.some((l) => /swallowed: rule=backchannel/.test(l)), 6_000), c.logs.join("|").slice(-400));
  } finally { await c.stop(); }
});

const stderrRun = async (logWords: boolean) => {
  const dir = mkdtempSync(join(tmpdir(), "hh0159-"));
  const script = join(dir, "w.sh");
  writeFileSync(script, `echo "voice_worker: swallowed: rule=min-words words=2 chars=3 need=4" >&2\necho "2026-12-01 07:24:41 | ERROR | pipecat.services.assemblyai.stt:_connect:99 - AssemblyAISTTService#0 error: ConnectionClosedError: SECRETWORDS ${"x".repeat(400)}" >&2\necho "DEBUG something else" >&2\nsleep 1\n`);
  const lines: Array<{ msg: string; f: Record<string, unknown> }> = [];
  const log = { info: (msg: string, f?: Record<string, unknown>) => { lines.push({ msg, f: f ?? {} }); }, warn: () => {} };
  const w = spawnWorker({ python: "/bin/sh", script, config: {} as never, log, readyMs: 500, logWords });
  w.ready.catch(() => {});
  for (let i = 0; i < 100 && !lines.some((l) => l.msg === "voice swallowed"); i++) await sleep(50);
  await sleep(200);
  await w.close().catch(() => {});
  return lines;
};

test("voice worker (#0159): with logWords off hhd logs a swallowed transcript (counts only) and, for an ERROR line, only the processor and the exception type — no text after 'error:'", { timeout: 20_000 }, async () => {
  const lines = await stderrRun(false);
  assert.deepEqual(lines.find((l) => l.msg === "voice swallowed")?.f, { rule: "min-words", words: 2, chars: 3, need: 4 });
  const er = lines.filter((l) => l.msg === "voice worker error");
  assert.equal(er.length, 1);
  assert.deepEqual(er[0]!.f, { processor: "AssemblyAISTTService#0", errorType: "ConnectionClosedError" }, JSON.stringify(er[0]!.f));
  assert.ok(!JSON.stringify(lines).includes("SECRETWORDS"), "the text of the error is not in the log");
});

test("voice worker (#0159): with logWords on the ERROR line's first 300 chars are in the log as before (the says line), no extra error line", { timeout: 20_000 }, async () => {
  const lines = await stderrRun(true);
  const says = lines.find((l) => l.msg === "voice worker says" && String(l.f.text).includes("ERROR"));
  assert.ok(says && String(says.f.text).includes("SECRETWORDS") && String(says.f.text).length <= 300, JSON.stringify(says));
  assert.ok(!lines.some((l) => l.msg === "voice worker error"));
});

test("voice worker (Pipecat, #0099 step 5): a pause after 「我觉得」 does not end his turn; what he says after it is the same line, and that ends soon though its words come late", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ final: "我觉得" }, { final: "首先要把问题拆开" }], finalDelayMs: 300 });
  try {
    await c.w.ready;
    await sleep(500);
    const t0 = Date.now();
    c.speak(join(FIX, "pause-zh.wav"));   // 「我觉得」, 0.8 s of quiet, 「首先要把问题拆开」
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "stt"), 15_000), JSON.stringify(c.events));
    const lastVoice = t0 + pcmOf(join(FIX, "pause-zh.wav")).length / 32;   // 16 kHz PCM16: 32 bytes a ms
    const ended = c.events.find((e) => e.ev === "stt")!.at;
    assert.ok(ended - lastVoice < 1_200, `ended ${ended - lastVoice} ms after his last word (lab 11-21: the late last piece held it to 2 s)`);
    await sleep(2_000);
    const stt = c.events.filter((e) => e.ev === "stt") as Array<Extract<WorkerEvent, { ev: "stt" }>>;
    assert.deepEqual(stt.map((e) => e.text), ["我觉得首先要把问题拆开"], "one line, not two");
  } finally { await c.stop(); }
});

// #0149 (11-29 real call): 「所以你可以试着下一次聊的时候。」 read as done, the turn ended 0.5 s after it and her answer came while he went on
test("voice worker (Pipecat, #0149): a pause after a line ending in 的时候 does not end his turn; what he says after it is the same line", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ final: "所以你可以试着下一次聊的时候。" }, { final: "嗯，临时压一个底" }], finalDelayMs: 300 });
  try {
    await c.w.ready;
    await sleep(500);
    c.speak(join(FIX, "pause-zh.wav"));   // two stretches of speech with 0.8 s of quiet between them
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "stt"), 15_000), JSON.stringify(c.events));
    await sleep(2_000);
    const stt = c.events.filter((e) => e.ev === "stt") as Array<Extract<WorkerEvent, { ev: "stt" }>>;
    assert.deepEqual(stt.map((e) => e.text), ["所以你可以试着下一次聊的时候。嗯，临时压一个底"], "one line, not two");
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, #0099 step 5): he starts again while her answer is on its way but not heard yet — barge, and none of that piece comes out", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ interim: "我还没说完", final: "我还没说完" }], ttsMs: 2_000, ttsDelayMs: 1_500 });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 3, text: "嗯，你说" });   // the voice takes 1.5 s to its first audio
    await sleep(200);
    c.speak(join(FIX, "cut-in-zh.wav"));
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "barge"), 5_000), JSON.stringify(c.events.map((e) => e.ev)));
    await sleep(2_500);
    assert.equal(c.audio.filter((a) => a.chunk === 3).length, 0, "none of piece 3 was handed out");
  } finally { await c.stop(); }
});

// review0099a (step 5): the real wiring of the transcriber — Pipecat's ServiceSwitcher over AssemblyAI and whisper, and the
// 0.8 s wait after he stops — with a fake AssemblyAI (ok / error / silent) and a fake whisper in place of the network and mlx
test("voice worker (Pipecat, review0099a): AssemblyAI reports an error it cannot go on from — ServiceSwitcher moves to whisper, says so, and the line has its words at once", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ final: "喂你在干嘛呢" }], aai: "error", whisperText: "喂你在干嘛呢" });
  try {
    await c.w.ready;
    await sleep(500);
    c.speak(join(FIX, "one-zh.wav"));
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "stt"), 15_000), JSON.stringify(c.events));
    assert.ok(c.events.some((e) => e.ev === "error" && (e as { code: string }).code === "asr" && /switched to whisper/.test(String((e as { detail?: string }).detail))), "it says it switched");
    const stt = c.events.find((e) => e.ev === "stt") as Extract<WorkerEvent, { ev: "stt" }>;
    assert.equal(stt.text, "喂你在干嘛呢");
    assert.equal(stt.src, "whisper");
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, review0099a): with AssemblyAI in use, hanging up reports the seconds it was open (asr_used)", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [], aai: "ok" });
  await c.w.ready;
  await sleep(1_200);
  await c.stop();
  const used = c.events.find((e) => e.ev === "asr_used") as (WorkerEvent & { seconds: number }) | undefined;
  assert.ok(used, JSON.stringify(c.events.map((e) => e.ev)));
  assert.ok(used.seconds >= 1, `${used.seconds} s`);
});

// #0177 (12-02: the first seven or eight seconds of a call he could not be heard): ready is said only when the speech-to-text is connected
test("voice worker (Pipecat, #0177): ready waits for the speech-to-text's connection, not only for the pipeline", { skip, timeout: 90_000 }, async () => {
  const quick = call({ stt: [], aai: "ok" });
  const slow = call({ stt: [], aai: "ok", aaiConnectMs: 2_500 });
  try {
    const [q, s] = [(await quick.w.ready).load_ms, (await slow.w.ready).load_ms];
    assert.ok(s >= 2_500, `ready came after ${s} ms, the connection takes 2500`);
    assert.ok(q < s, `without the delay ready is earlier (${q} < ${s})`);
  } finally { await quick.stop(); await slow.stop(); }
});

// #0099 step 6 (rowan 11-22: 「先说一句，顿一会儿，说一句」): a turn's pieces go into one voice context, so the voice works on
// the next while the last plays. The fake voice is Pipecat's own TTSService with Fish's switches (one context at a time,
// a context ends after stopMs without audio), so a context per piece would leave a gap of the wait plus first audio.
test("voice worker (Pipecat, step 6): a turn of three pieces comes out without gaps between them, in order, and ends with tts_done for the last", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [], msPerChar: 260, ttfbMs: 400, stopMs: 1_000 });   // 260 ms 一个字：Fish 量的 3.8 字/秒
  try {
    await c.w.ready;
    for (const [n, t] of [[1, "哈，听得到你吗？"], [2, "刚才那句没太听清，"], [3, "你再说一遍。"]] as const) c.w.send({ op: "say", chunk: n, text: t });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done" && (e as { chunk: number }).chunk === 3), 15_000), JSON.stringify(c.events.map((e) => e.ev)));
    const gaps = c.audio.slice(1).map((a, i) => a.at - c.audio[i]!.at);
    assert.ok(Math.max(...gaps) < 200, `longest gap between audio frames: ${Math.max(...gaps)} ms`);
    const order = c.audio.map((a) => a.chunk).filter((x, i, xs) => x !== xs[i - 1]);
    assert.deepEqual(order, [1, 2, 3], "pieces in order");
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, step 6): AssemblyAI is asked to keep to the voice near the phone (voice_focus=near-field), as speech.voice says", { skip, timeout: 60_000 }, () => {
  const code = "import sys, json; sys.path.insert(0, sys.argv[1]); import voice_worker as vw; " +
    "s = vw.assemblyai_37('k', json.loads(sys.argv[2])); s._settings.model = s._settings.model; print(s._build_ws_url())";
  const run = (cfg: Record<string, unknown>) => spawnSync(PY, ["-c", code, join(import.meta.dirname, "../src/voice"), JSON.stringify(cfg)], { encoding: "utf8", timeout: 30_000 });
  const on = run({ asrVoiceFocus: "near-field" });
  assert.equal(on.status, 0, on.stderr.slice(-800));
  assert.match(on.stdout, /voice_focus=near-field/);
  const off = run({ asrVoiceFocus: "" });
  assert.doesNotMatch(off.stdout, /voice_focus/, "an empty setting sends none");
});

// #0099 step 6 lab (11-22): with voice_focus AssemblyAI gives no words for a stretch that is only the TV in the room, and
// Pipecat passes its empty final on as nothing. That stretch must stay unheard: no local whisper taking it.
test("voice worker (Pipecat, step 6): a stretch AssemblyAI gives no words for (a TV voice_focus held back) is not heard — no whisper", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ final: "" }], aai: "ok", whisperText: "电视里的话" });
  try {
    await c.w.ready; await sleep(500);
    c.speak(join(FIX, "one-zh.wav"));
    await sleep(pcmOf(join(FIX, "one-zh.wav")).length / 32 + 3_500);
    assert.deepEqual(c.events.filter((e) => e.ev === "stt").map((e) => (e as { text: string }).text), []);
  } finally { await c.stop(); }
});

// #0099 step 6 lab (11-22, TV at -6 dB with voice_focus): a stretch whose half-words cut in on her but whose final is empty
// (the TV, held back) ended an empty turn; Pipecat answers such a turn by default, so his previous line went out again
test("voice worker (Pipecat, step 6): an empty turn that cut in on her does not send his previous line again", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ final: "第一句" }, { interim: "等一下", final: "" }], ttsMs: 6_000 });
  try {
    await c.w.ready; await sleep(500);
    c.speak(join(FIX, "one-zh.wav"));
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "stt"), 15_000));
    c.w.send({ op: "say", chunk: 1, text: "从前有座山，山里有座庙" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.audio.length > 0, 10_000), "she speaks");
    await sleep(500);
    c.speak(join(FIX, "one-zh.wav"));   // half-words 「等一下」 cut in; its final is empty
    await sleep(pcmOf(join(FIX, "one-zh.wav")).length / 32 + 3_000);
    assert.deepEqual(c.events.filter((e) => e.ev === "stt").map((e) => (e as { text: string }).text), ["第一句"]);
  } finally { await c.stop(); }
});

// review0099a r33: AssemblyAI's words can come late; each line still goes to hhd once
const said = (c: ReturnType<typeof call>) => c.events.filter((e) => e.ev === "stt").map((e) => (e as { text: string }).text);
const ONE = join(FIX, "one-zh.wav");

test("voice worker (Pipecat, r33 L6): three lines 0.8 s apart, each one's words 1.6 s late — all three are his, once each", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ final: "第一句" }, { final: "第二句" }, { final: "第三句" }], finalDelayMs: 1_600 });
  try {
    await c.w.ready; await sleep(500);
    for (let i = 0; i < 3; i++) { c.speak(ONE); await sleep(pcmOf(ONE).length / 32 + 800); }
    await c.until(() => said(c).length >= 3, 8_000); await sleep(1_000);
    assert.deepEqual(said(c), ["第一句", "第二句", "第三句"]);
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, r33 F0): which piece is playing is right to within a piece — 「好的，」 then 0.3 s later 「我去看看那边。」", { skip, timeout: 60_000 }, async () => {
  const c = call({ stt: [], msPerChar: 260, ttfbMs: 400, stopMs: 1_000 });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "好的，" });
    await sleep(300);
    c.w.send({ op: "say", chunk: 2, text: "我去看看那边。" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 10_000));
    const first = c.audio[0]!.at, two = c.audio.find((a) => a.chunk === 2);
    assert.ok(two, "piece 2 is tagged");
    const switchMs = two.at - first;   // the voice of piece 1 is 3 × 260 = 780 ms, piece 2 is 1820 ms
    assert.ok(switchMs > 0 && switchMs < 780 + 1_820, `switch at ${switchMs} ms`);
    assert.ok(Math.abs(switchMs - 780) < 1_820, `off by less than a piece: ${switchMs - 780} ms`);
  } finally { await c.stop(); }
});

// #0099 step 7 (rowan 11-22 23:44「为什么不是连着的」, Fish's docs: many text events on one connection, flush optional):
// pipecat's Fish service sends text and a flush for every piece, so Fish read every piece as a sentence of its own.
// Ours sends only text; pipecat flushes once when the turn ends (on_turn_context_completed → flush_audio).
test("voice worker (Pipecat, step 7): Fish gets each piece as text only — flushed after the first piece (to start at once) and at the turn's end", { skip, timeout: 60_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-fish-")), key = join(dir, "fish.json");
  writeFileSync(key, JSON.stringify({ api_key: "test-key" }));
  const code = `import sys, json, asyncio, ormsgpack
sys.path.insert(0, sys.argv[1]); import voice_worker as vw
from websockets.protocol import State
svc = vw.real_tts(json.loads(sys.argv[2]))
class WS:
    state = State.OPEN
    def __init__(self): self.sent = []
    async def send(self, b): self.sent.append(ormsgpack.unpackb(b))
ws = WS(); svc._websocket = ws
async def main():
    for t in ["陈世明我不认识啊，", "你是不是听错了，", "或者电视里在放"]:
        async for _ in svc.run_tts(t, "c1"): pass
    await svc.flush_audio("c1")
asyncio.run(main())
print(json.dumps([m.get("event") for m in ws.sent]))`;
  const r = spawnSync(PY, ["-c", code, join(import.meta.dirname, "../src/voice"), JSON.stringify({ fishKeyFile: key, fishVoice: "v" })], { encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr.slice(-800));
  assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").at(-1)!), ["text", "flush", "text", "text", "flush"]);
});

test("voice worker (Pipecat, step 7): AssemblyAI's connection is described for the log — model and voice_focus, never the key", { skip, timeout: 60_000 }, () => {
  const code = "import sys, json; sys.path.insert(0, sys.argv[1]); import voice_worker as vw; print(vw.assemblyai_37('secret-key-123', json.loads(sys.argv[2])).hh_describe())";
  const r = spawnSync(PY, ["-c", code, join(import.meta.dirname, "../src/voice"), JSON.stringify({ asrVoiceFocus: "near-field" })], { encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr.slice(-800));
  const line = r.stdout.trim().split("\n").at(-1)!;
  assert.match(line, /voice_focus=near-field/);
  assert.match(line, /speech_model=/);
  assert.doesNotMatch(line, /secret-key-123|token/);
});

test("voice worker (Pipecat, step 7): each stretch he speaks is logged with how long and how loud it was (for the next call's diagnosis)", { skip, timeout: 60_000 }, async () => {
  const c = call({ stt: [{ final: "一句" }] });
  try {
    await c.w.ready; await sleep(500);
    c.speak(join(FIX, "one-zh.wav"));
    assert.ok(await c.until(() => c.logs.some((l) => /segment: ms=\d+ p90_db=[\d.]+ bot=(yes|no)/.test(l)), 15_000), c.logs.filter((l) => /segment/.test(l)).join("\n"));
  } finally { await c.stop(); }
});

// 11-22 23:44: Fish voiced 「嗯 听到了」 for about 10 s (in the lab, 2 of 24 short lines came out 8–18 s). A turn whose
// audio is more than 4 times what its words take is logged and kept (the last 20) so it can be heard and transcribed.
test("voice worker (Pipecat, step 7): a turn with far more audio than its words is logged and its audio kept — only the last 20", { skip, timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-diag-"));
  for (let i = 0; i < 20; i++) { writeFileSync(join(dir, `long-2026010${i % 10}-00000${i}.wav`), "x"); writeFileSync(join(dir, `long-2026010${i % 10}-00000${i}.json`), "{}"); }
  const c = call({ stt: [], msPerChar: 2_000, ttfbMs: 100, stopMs: 500 }, { diagDir: dir });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "听到" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 15_000));
    assert.ok(await c.until(() => c.logs.some((l) => /tts: long audio/.test(l)), 3_000), "logged");
    const wavs = readdirSync(dir).filter((f) => f.endsWith(".wav")), jsons = readdirSync(dir).filter((f) => f.endsWith(".json"));
    assert.equal(wavs.length, 20, "only the last 20 are kept");
    assert.equal(jsons.length, 20);
    const mine = jsons.map((f) => readFileSync(join(dir, f), "utf8")).find((t) => t.includes("听到"));
    assert.ok(mine, "the new one is kept, with its words");
    assert.ok(JSON.parse(mine!).audioSec >= 3.5);
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, step 7): a turn whose audio fits its words keeps nothing", { skip, timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-diag-"));
  const c = call({ stt: [], msPerChar: 260, ttfbMs: 100, stopMs: 500 }, { diagDir: dir });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "嗯，听到了。" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 15_000));
    await sleep(500);
    assert.deepEqual(readdirSync(dir), []);
  } finally { await c.stop(); }
});

test("voice worker (step 7): hhd keeps the overlong-audio copies under its state dir, in voice-diag", async () => {
  const { voiceDiagDir } = await import("../src/voice/server.ts");
  assert.equal(voiceDiagDir("/x/.hh"), "/x/.hh/voice-diag");
});

// lab 11-23 (real Fish, the 23:44 call's pieces): Haiku pauses with spaces and hhd cuts there, so pieces come without
// their pause. Given back as 「，」 Fish paused 400–700 ms at nearly every one (2 a turn); given back as a space it read
// on (0–1 a turn, the longest 400 ms). So a piece that does not end in punctuation goes to the voice with a space after it.
test("voice worker (Pipecat, step 7): a piece without punctuation at its end goes to the voice with a space after it; one with punctuation as it is", { skip, timeout: 60_000 }, async () => {
  const c = call({ stt: [], msPerChar: 50, ttfbMs: 50, stopMs: 300 });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "陈世明我不认识啊" });
    c.w.send({ op: "say", chunk: 2, text: "我看一下，" });
    c.w.send({ op: "say", chunk: 3, text: "你是不是听错了" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 10_000));
    const got = c.logs.flatMap((l) => l.split("\n")).map((l) => /fake tts: \[(.*)\]$/.exec(l)?.[1]).filter((t) => t !== undefined);
    assert.deepEqual(got, ["陈世明我不认识啊 ", "我看一下，", "你是不是听错了 "]);
  } finally { await c.stop(); }
});

// review0099a r36: Fish keeps short text until it is flushed, and the flush came only from pipecat's turn end, which
// needs the turn's audio context still open — but the context is closed after 1 s with no audio. Real Fish (lab
// 11-23): one piece with say_end 1.5 s later gave no sound at all (3 of 3); pieces at 0 / 1.2 / 1.5 s gave the first
// sound at 2.0 s, marked as the second piece. The fake voice here keeps text until a flush, as Fish does.
const BUFFERED = { stt: [], fishBuffer: true, msPerChar: 200, ttfbMs: 450, stopMs: 1_000 };
test("voice worker (Pipecat, r36 P1): one piece, say_end 1.5 s later — that turn is heard on its own, before the next one", { skip, timeout: 60_000 }, async () => {
  const c = call(BUFFERED);
  try {
    await c.w.ready; const t0 = Date.now();
    c.w.send({ op: "say", chunk: 1, text: "嗯，听到了。" });
    await sleep(1_500); c.w.send({ op: "say_end" });
    await sleep(2_500);
    const nextAt = Date.now();
    c.w.send({ op: "say", chunk: 2, text: "下一轮的话。" }); c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done" && (e as { chunk: number }).chunk === 2), 10_000));
    const one = c.audio.filter((a) => a.chunk === 1);
    assert.ok(one.length > 0, "the first turn is heard");
    assert.ok(one[0]!.at - t0 < 2_200, `soon: ${one[0]!.at - t0} ms`);
    assert.ok(one.at(-1)!.at < nextAt, "and over before the next turn is given");
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, r36 P2): pieces at 0 / 1.2 / 1.5 s, say_end at 1.6 s — the first sound is the first piece's, and early", { skip, timeout: 60_000 }, async () => {
  const c = call(BUFFERED);
  try {
    await c.w.ready; const t0 = Date.now();
    c.w.send({ op: "say", chunk: 1, text: "好的，" }); await sleep(1_200);
    c.w.send({ op: "say", chunk: 2, text: "我去问问他，" }); await sleep(300);
    c.w.send({ op: "say", chunk: 3, text: "问完告诉你。" }); await sleep(100);
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 10_000));
    assert.equal(c.audio[0]!.chunk, 1, "marked as the first piece");
    assert.ok(c.audio[0]!.at - t0 < 1_800, `first sound at ${c.audio[0]!.at - t0} ms`);
    assert.deepEqual([...new Set(c.audio.map((a) => a.chunk))], [1, 2, 3]);
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, r36): the turn's end really flushes — once — and the turn is heard (fishFlushAt=end)", { skip, timeout: 60_000 }, async () => {
  const c = call(BUFFERED, { fishFlushAt: "end" });
  try {
    await c.w.ready;
    for (const [n, t] of [[1, "陈世明我不认识啊"], [2, "你是不是听错了"], [3, "或者电视里在放"]] as const) c.w.send({ op: "say", chunk: n, text: t });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 10_000));
    const flushes = c.logs.flatMap((l) => l.split("\n")).filter((l) => /fish: flush/.test(l));
    assert.equal(flushes.length, 1, flushes.join("\n"));
    assert.deepEqual([...new Set(c.audio.map((a) => a.chunk))], [1, 2, 3]);
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, r36): with fishFlushAt=sentence a piece ending 。！？ is flushed when it is sent; one ending in a comma is not", { skip, timeout: 60_000 }, async () => {
  const c = call(BUFFERED, { fishFlushAt: "sentence" });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "好的，" });
    c.w.send({ op: "say", chunk: 2, text: "我去问问。" });
    await sleep(300);
    const early = c.logs.flatMap((l) => l.split("\n")).filter((l) => /fish: flush/.test(l));
    assert.deepEqual(early.map((l) => /\((.*)\)/.exec(l)?.[1]), ["sentence"]);
    c.w.send({ op: "say", chunk: 3, text: "等我" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 10_000));
  } finally { await c.stop(); }
});

// 岚 11-23: a second of silence on the phone sounds like the line dropped. By default the turn's first piece is flushed
// as soon as it is sent (the first sound comes as early as it did with a flush per piece), then the rest is kept and
// flushed at a sentence's end 。！？, after 1 s of quiet, or at the turn's end.
test("voice worker (Pipecat, step 7): by default the first piece of a turn is flushed at once, the rest at a sentence's end or the turn's end", { skip, timeout: 60_000 }, async () => {
  const c = call(BUFFERED);
  try {
    await c.w.ready; const t0 = Date.now();
    c.w.send({ op: "say", chunk: 1, text: "陈世明我不认识啊" });
    await sleep(300);
    c.w.send({ op: "say", chunk: 2, text: "你是不是听错了" });
    c.w.send({ op: "say", chunk: 3, text: "我看一下。" });
    c.w.send({ op: "say", chunk: 4, text: "等我" });
    await sleep(600);
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 10_000));
    const why = c.logs.flatMap((l) => l.split("\n")).filter((l) => /fish: flush/.test(l)).map((l) => /\((.*)\)/.exec(l)?.[1]);
    assert.deepEqual(why.slice(0, 2), ["first", "sentence"]);
    assert.equal(why.length, 3, JSON.stringify(why));
    assert.ok(["say_end", "turn end"].includes(why[2]!), "the turn's end flushes what is left (pipecat's own, or ours on say_end)");
    assert.ok(c.audio[0]!.at - t0 < 700, `first sound at ${c.audio[0]!.at - t0} ms`);
    assert.equal(c.audio[0]!.chunk, 1);
    // the next turn starts over: its first piece is flushed at once again
    c.w.send({ op: "say", chunk: 5, text: "下一轮" });
    await sleep(200);
    assert.equal(c.logs.flatMap((l) => l.split("\n")).filter((l) => /fish: flush \(first\)/.test(l)).length, 2);
    c.w.send({ op: "say_end" });
  } finally { await c.stop(); }
});

// review0099a r37: the two paths r36 added had no test of their own. Each test below is red with its path taken out.
test("voice worker (Pipecat, r37 A): only the turn's end flushes (fishFlushAt=end), say_end 2.5 s late — after 1 s of quiet the text is flushed and heard before say_end", { skip, timeout: 60_000 }, async () => {
  const c = call(BUFFERED, { fishFlushAt: "end" });
  try {
    await c.w.ready; const t0 = Date.now();
    c.w.send({ op: "say", chunk: 1, text: "嗯，听到了。" });
    await sleep(2_500);
    const endAt = Date.now();
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 10_000));
    assert.ok(c.audio.length > 0 && c.audio[0]!.at < endAt, `heard before say_end: ${c.audio[0] ? c.audio[0].at - t0 : "never"} ms`);
  } finally { await c.stop(); }
});

// review0099a r38: when the connection is down, what Fish was keeping for it is gone with it — holding the turn open
// saved nothing and held the next turn about 5 s, its sound marked as the old turn's first piece. The turn whose text
// was lost is let go (logged, with how much); the next turn must come on time and be marked as its own.
for (const [name, downMs, endAt, nextAt] of [["B", 1_500, 2_000, 2_500], ["C", 6_000, 6_500, 7_000]] as const)
  test(`voice worker (Pipecat, r38 ${name}): the connection is down ${downMs / 1000} s and the turn's text is lost with it — that is logged, and the next turn (given at ${nextAt / 1000} s) is heard on time, as its own`, { skip, timeout: 60_000 }, async () => {
    const c = call({ ...BUFFERED, fishDownMs: downMs }, { fishFlushAt: "end" });
    try {
      await c.w.ready; const t0 = Date.now();
      c.w.send({ op: "say", chunk: 1, text: "嗯，听到了。" });
      await sleep(endAt); c.w.send({ op: "say_end" });
      { const d = t0 + nextAt - Date.now(); if (d > 0) await sleep(d); }
      c.w.send({ op: "say", chunk: 2, text: "下一轮的话。" }); c.w.send({ op: "say_end" });
      assert.ok(await c.until(() => c.audio.length > 0, 6_000), "the next turn is heard");
      assert.equal(c.audio[0]!.chunk, 2, "marked as the next turn's piece");
      assert.ok(c.audio[0]!.at - t0 < nextAt + 1_200, `on time: ${c.audio[0]!.at - t0} ms`);
      assert.ok(c.logs.some((l) => /fish: lost \d+ chars/.test(l)), "the lost turn is logged");
    } finally { await c.stop(); }
  });

// #0099 step 12 (11-23 23:11): Fish voiced 「嗯，听到了，你说。」 for 12.3 s — 「我们这边是做城市民宿的……有没有……房屋出租呢？」 in
// between; 11-22 23:44 the same with 「嗯 听到了」. A turn's audio is held to what its words can take — 0.4 s a character
// plus 3 s (real calls: about 0.23 s a character, 0.28 for long replies) — and what goes over is not passed on, logged;
// the overlong copy is still kept whole.
test("voice worker (Pipecat, step 12): Fish voices far more than the words — what goes over 0.4 s a character + 3 s is not passed on, logged, and the copy is kept whole", { skip, timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-diag-"));
  const c = call({ stt: [], fishBuffer: true, msPerChar: 50, ttfbMs: 100, stopMs: 500, fishPadMs: 10_000 }, { diagDir: dir });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "嗯，听到了，你说。" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 30_000));
    const sent = c.audio.reduce((n, a) => n + a.bytes, 0) / 48;   // ms
    assert.ok(sent <= 9 * 400 + 3_000 + 100, `passed on ${Math.round(sent)} ms`);
    assert.ok(sent >= 9 * 400 + 3_000 - 200, "up to the limit, not less");
    assert.ok(c.logs.some((l) => /tts: audio over the words/.test(l)), "logged");
    const kept = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
    assert.ok(kept.length === 1 && kept[0].audioSec >= 10, "the copy is the whole of it");
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, step 12): a turn whose audio fits its words is passed on whole", { skip, timeout: 60_000 }, async () => {
  const c = call({ stt: [], fishBuffer: true, msPerChar: 200, ttfbMs: 100, stopMs: 500 });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "嗯，听到了，你说。" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 30_000));
    const sent = c.audio.reduce((n, a) => n + a.bytes, 0) / 48;
    assert.ok(Math.abs(sent - 9 * 200) <= 100, `passed on ${Math.round(sent)} ms`);
    assert.ok(!c.logs.some((l) => /tts: audio over the words/.test(l)));
  } finally { await c.stop(); }
});

// #0110: step 12's cap only shortened it — 9 characters may run 6.6 s, and the made-up pitch began at 2.3 s. Fish's audio
// comes 5–10 times faster than it plays (11-22/23 logs), so the worker judges what has come, not what has played: over
// the cap, it is making things up, and the turn is cut at the first pause after the words could have been said
// (src/voice/overrun.py). The audio is the two kept recordings of it (the call at 23:11, the lab at 00:18).
const OVERRUN_CALL = join(FIX, "overrun-call-1123.wav"), OVERRUN_LAB = join(FIX, "overrun-lab-1124.wav");
const sentMs = (c: { audio: Array<{ chunk: number; bytes: number }> }, chunk: number) => c.audio.filter((a) => a.chunk === chunk).reduce((n, a) => n + a.bytes, 0) / 48;

test("voice worker (Pipecat, #0110): the 23:11 call's made-up pitch — not one word of it is passed on; the turn ends as usual and the next is counted afresh", { skip, timeout: 60_000 }, async () => {
  const c = call({ stt: [], fishBuffer: true, msPerChar: 200, ttfbMs: 100, stopMs: 500, fishRate: 7, fishAudio: { "嗯，听到了，你说。": [OVERRUN_CALL] } });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "嗯，听到了，你说。" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done" && e.chunk === 1), 30_000), "the turn ends");
    const sent = sentMs(c, 1);
    assert.ok(sent <= 2_280, `passed on ${Math.round(sent)} ms; the pitch starts at 2280`);
    assert.ok(sent >= 1_500, `the words before it are passed on (${Math.round(sent)} ms)`);
    assert.ok(c.logs.some((l) => /tts: overrun, cut at [\d.]+ s \(pause at [\d.]+ s\), proven at [\d.]+ s played/.test(l)), c.logs.filter((l) => /tts:/.test(l)).join("\n"));
    // the next turn is longer than where the first was cut (3.6 s against 1.92): passed on whole only if the cut was let go
    const LONG = "好，那我先去看一下日志，看完再告诉你。";
    c.w.send({ op: "say", chunk: 2, text: LONG });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done" && e.chunk === 2), 30_000), "the next turn ends");
    assert.ok(Math.abs(sentMs(c, 2) - LONG.length * 200) <= 100, `the next turn is passed on whole (${Math.round(sentMs(c, 2))} ms of ${LONG.length * 200})`);
    assert.equal(c.logs.filter((l) => /tts: overrun/.test(l)).length, 1, "the next turn is not judged as made up");
    // and a third that makes it up again is judged again from nothing: the meter started afresh
    c.w.send({ op: "say", chunk: 3, text: "嗯，听到了，你说。" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done" && e.chunk === 3), 30_000), "the third turn ends");
    assert.ok(sentMs(c, 3) <= 2_280 && sentMs(c, 3) >= 1_500, `the third: passed on ${Math.round(sentMs(c, 3))} ms`);
    assert.equal(c.logs.filter((l) => /tts: overrun, cut at 1\.9\d s/.test(l)).length, 2, c.logs.filter((l) => /tts: overrun/.test(l)).join("\n"));
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, #0110): the lab's made-up pitch, with Fish only 3 times faster than it plays — not one word of it is passed on", { skip, timeout: 60_000 }, async () => {
  const c = call({ stt: [], fishBuffer: true, msPerChar: 200, ttfbMs: 100, stopMs: 500, fishRate: 3, fishAudio: { "嗯，听到了": [OVERRUN_LAB] } });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "嗯，听到了" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 30_000));
    const sent = sentMs(c, 1);
    assert.ok(sent <= 2_340 && sent >= 1_500, `passed on ${Math.round(sent)} ms; the pitch starts at 2340`);
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, #0110): a reply in her real voice, pauses and all, that fits its words is passed on whole and not judged", { skip, timeout: 60_000 }, async () => {
  const c = call({ stt: [], fishBuffer: true, msPerChar: 200, ttfbMs: 100, stopMs: 500, fishRate: 7, fishAudio: { "嗯，听到了，你说。": [OVERRUN_CALL, 1.9] } });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "嗯，听到了，你说。" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 30_000));
    assert.ok(Math.abs(sentMs(c, 1) - 1_900) <= 60, `passed on ${Math.round(sentMs(c, 1))} ms of 1900`);
    assert.ok(!c.logs.some((l) => /tts: overrun|tts: audio over/.test(l)));
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, #0110): fishOverrun=judge only logs where it would cut; step 12's cap still holds", { skip, timeout: 60_000 }, async () => {
  const c = call({ stt: [], fishBuffer: true, msPerChar: 200, ttfbMs: 100, stopMs: 500, fishRate: 7, fishAudio: { "嗯，听到了，你说。": [OVERRUN_CALL] } }, { fishOverrun: "judge" });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "嗯，听到了，你说。" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 30_000));
    assert.ok(c.logs.some((l) => /tts: overrun \(judge only\), would cut at [\d.]+ s/.test(l)), "logged");
    const sent = sentMs(c, 1);
    assert.ok(Math.abs(sent - (9 * 400 + 3_000)) <= 100, `passed on ${Math.round(sent)} ms, up to step 12's cap`);
  } finally { await c.stop(); }
});

// #0135 (11-28 19:40, gavin on speakerphone): her voice came back from his speaker into his microphone. While she said
// 「清楚 你说话我都听得到…」 that echo was transcribed (two characters are two "words" to MinWords), cut her off, and what
// was left of it — 「听不懂你」 — was answered as his line. On a phone call (echoGuard) what he says while her audio goes out,
// or starting no later than 0.3 s after it, has to be five characters or more, mostly not her own words, and Chinese;
// anything else is dropped as her echo: no barge, no line. A call on the page (no echoGuard) is as before.
const PHONE = { echoGuard: true };
const kinds = (c: ReturnType<typeof call>) => JSON.stringify(c.events.map((e) => [e.ev, (e as { state?: string }).state ?? (e as { why?: string }).why ?? "", e.at - c.events[0]!.at]));

test("voice worker (Pipecat, #0135): on a phone call, her own words coming back while she speaks do not stop her and are not his line", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ interim: "你说话我都听得到", final: "你说话我都听得到" }], ttsMs: 8_000, interruptMs: 700 }, PHONE);
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "清楚，你说话我都听得到，这次没有乱码" });
    assert.ok(await c.until(() => c.audio.length > 0, 10_000), "it speaks");
    await sleep(500);
    c.speak(join(FIX, "cut-in-zh.wav"));
    await sleep(3_500);
    assert.ok(!c.events.some((e) => e.ev === "barge"), `no barge: ${kinds(c)}`);
    assert.ok(!c.events.some((e) => e.ev === "stt"), `not his line: ${kinds(c)}`);
    assert.ok(c.audio.at(-1)!.at > Date.now() - 300, "still speaking");
    const echo = c.events.filter((e) => e.ev === "echo") as Array<{ why: string; chars: number; overlap: number; final: boolean }>;
    assert.ok(echo.some((e) => e.final && e.why === "overlap" && e.chars === 8 && e.overlap >= 0.6), `the drop is reported: ${JSON.stringify(echo)}`);
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, #0135): on a phone call, a garbled short echo that began while she spoke is dropped, its late final too", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ interim: "听不懂", final: "听不懂你" }], ttsMs: 1_500, interruptMs: 700 }, PHONE);
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "清楚，你说话我都听得到" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.audio.length > 0, 10_000), "it speaks");
    await sleep(600);
    c.speak(join(FIX, "hello-zh.wav"));   // begins about 0.6 s into her 1.5 s, goes on after she is done
    await sleep(3_500);
    assert.ok(!c.events.some((e) => e.ev === "barge"), `no barge: ${kinds(c)}`);
    assert.ok(!c.events.some((e) => e.ev === "stt"), `not his line: ${kinds(c)}`);
    assert.ok(c.events.some((e) => e.ev === "echo" && (e as { final?: boolean }).final), kinds(c));
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, #0135): on a phone call, a real cut-in (five characters and more, not her words) still stops her and is his line", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ interim: "等一下我有个问题想问", final: "等一下我有个问题想问你" }], ttsMs: 8_000, interruptMs: 700 }, PHONE);
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "从前有座山，山里有座庙，庙里有个老和尚" });
    assert.ok(await c.until(() => c.audio.length > 0, 10_000), "it speaks");
    await sleep(500);
    c.speak(join(FIX, "cut-in-zh.wav"));
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "barge"), 5_000), kinds(c));
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "stt"), 5_000), kinds(c));
    assert.equal((c.events.find((e) => e.ev === "stt") as { text: string }).text, "等一下我有个问题想问你");
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, #0135): on the page (no echoGuard) her own words while she speaks stop her as before", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ interim: "你说话我都听得到", final: "你说话我都听得到" }], ttsMs: 8_000, interruptMs: 700 });
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "清楚，你说话我都听得到，这次没有乱码" });
    assert.ok(await c.until(() => c.audio.length > 0, 10_000), "it speaks");
    await sleep(500);
    c.speak(join(FIX, "cut-in-zh.wav"));
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "barge"), 5_000), kinds(c));
    assert.ok(!c.events.some((e) => e.ev === "echo"), kinds(c));
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, #0135): on a phone call, a quick short answer that begins after she is done is his line", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ interim: "听到了", final: "听到了" }], ttsMs: 1_000 }, PHONE);
  try {
    await c.w.ready;
    c.w.send({ op: "say", chunk: 1, text: "你听得到吗" });
    c.w.send({ op: "say_end" });
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "tts_done"), 10_000), kinds(c));
    await sleep(700);
    c.speak(join(FIX, "hello-zh.wav"));
    assert.ok(await c.until(() => c.events.some((e) => e.ev === "stt"), 8_000), kinds(c));
    assert.equal((c.events.find((e) => e.ev === "stt") as { text: string }).text, "听到了");
  } finally { await c.stop(); }
});

test("voice worker (Pipecat, #0135): on a phone call, the echo of audio hhd played itself (the kept opener, echo_ref on the microphone's clock) is dropped", { skip, timeout: 90_000 }, async () => {
  const c = call({ stt: [{ interim: "喂是我喂是我", final: "喂是我喂是我" }] }, PHONE);
  try {
    await c.w.ready;
    c.w.send({ op: "echo_ref", text: "喂 是我", atMs: c.micMs(), ms: 1_500 });
    c.speak(join(FIX, "hello-zh.wav"));
    await sleep(3_500);
    assert.ok(!c.events.some((e) => e.ev === "stt"), `not his line: ${kinds(c)}`);
    assert.ok(c.events.some((e) => e.ev === "echo"), kinds(c));
  } finally { await c.stop(); }
});

test("voice worker (#0135): how long and how loud each stretch was is in hhd's log even with speech.logWords off (no words in it)", { skip, timeout: 60_000 }, async () => {
  const lines: Array<{ msg: string; f: Record<string, unknown> }> = [];
  const log = { info: (msg: string, f?: Record<string, unknown>) => { lines.push({ msg, f: f ?? {} }); }, warn: () => {} };
  const w = spawnWorker({ python: PY, config: { ...workerConfig(speechCfg({} as never).voice), fake: { stt: [{ final: "喂" }] }, echoGuard: true }, log, readyMs: 60_000, logWords: false });
  try {
    await w.ready;
    const p = pcmOf(join(FIX, "hello-zh.wav"));
    const frames = [...Array(25).fill(Buffer.alloc(F)), ...Array.from({ length: Math.floor(p.length / F) }, (_, i) => p.subarray(i * F, (i + 1) * F)), ...Array(60).fill(Buffer.alloc(F))];
    for (const f of frames) { w.audio(f); await sleep(20); }
    for (let i = 0; i < 100 && !lines.some((l) => l.msg === "voice segment"); i++) await sleep(50);
    const seg = lines.find((l) => l.msg === "voice segment");
    assert.ok(seg, JSON.stringify(lines.map((l) => l.msg)));
    assert.ok(typeof seg.f.ms === "number" && (seg.f.ms as number) > 0, JSON.stringify(seg.f));
    assert.ok(typeof seg.f.p90Db === "number", JSON.stringify(seg.f));
    assert.ok(seg.f.bot === "no", JSON.stringify(seg.f));
  } finally { await w.close(); }
});

// #0143 (gavin 11-29「能不能搞一个noice canel」): RNNoise on the call's input, a switch in config (speech.voice.denoise, on by default).
// Either way the pipeline starts and a line he says still comes through; the worker says which one it is.
for (const denoise of [true, false]) {
  test(`voice worker (#0143): denoise ${denoise ? "on" : "off"}: the pipeline starts and a line still comes back as vad start, vad end and the transcript`, { skip, timeout: 90_000 }, async () => {
    const c = call({ stt: [{ final: "喂你在干嘛呢" }] }, { denoise });
    try {
      await c.w.ready;
      await sleep(500);
      c.speak(join(FIX, "hello-zh.wav"));
      assert.ok(await c.until(() => c.events.some((e) => e.ev === "stt"), 15_000), JSON.stringify(c.events));
      const kinds = c.events.filter((e) => e.ev === "vad" || e.ev === "stt").map((e) => (e.ev === "vad" ? `vad:${e.state}` : "stt"));
      assert.deepEqual(kinds, ["vad:start", "vad:end", "stt"]);
      assert.ok(c.logs.some((l) => l.includes(denoise ? "denoise: rnnoise on" : "denoise: off")), c.logs.join("\n"));
      assert.ok(!c.logs.some((l) => l.includes(denoise ? "denoise: off" : "denoise: rnnoise on")));
    } finally { await c.stop(); }
  });
}
